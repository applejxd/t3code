export type SpawnClass = "short-fg" | "short-bg" | "long-write" | "live-session" | "reaper";
export type SpawnPhase =
  | "queued"
  | "spawning"
  | "running"
  | "reaping"
  | "quarantine"
  | "checkout-fence";

interface Request {
  readonly id: number;
  readonly kind: SpawnClass;
  readonly checkout?: string;
  readonly phase: SpawnPhase;
}

interface Limits {
  readonly maxTotal: number;
  readonly maxShort: number;
  readonly reapReserve: number;
}

export type AdmissionEvent =
  | ({ readonly type: "enqueue" } & Omit<Request, "phase">)
  | {
      readonly type:
        | "dispatch"
        | "ack"
        | "release-ticket"
        | "cancel"
        | "reap"
        | "stopped"
        | "reclaim-slot"
        | "unknown";
      readonly id: number;
    };

export interface AdmissionState {
  readonly requests: ReadonlyArray<Request>;
  readonly ticket: number | null;
}

export const emptyAdmission: AdmissionState = { requests: [], ticket: null };

export function checkoutQuarantined(state: AdmissionState, checkout: string): boolean {
  return state.requests.some(
    (request) =>
      request.checkout === checkout &&
      (request.phase === "quarantine" || request.phase === "checkout-fence"),
  );
}

export const usesAdmissionLane = (request: Request) =>
  request.phase === "spawning" || request.phase === "running" || request.phase === "reaping";

const isShort = (kind: SpawnClass) => kind === "short-bg" || kind === "short-fg";
const priority: Readonly<Record<SpawnClass, number>> = {
  reaper: 0,
  "short-fg": 1,
  "long-write": 2,
  "live-session": 2,
  "short-bg": 3,
};

export function nextAdmission(state: AdmissionState, limits: Limits): number | undefined {
  if (state.ticket !== null) return;
  const active = state.requests.filter((request) => request.phase !== "queued");
  const charged = active.filter((request) => request.phase !== "checkout-fence").length;
  if (limits.reapReserve === 0 && charged >= limits.maxTotal) return;
  const lanes = active.filter(usesAdmissionLane);
  const reaperRunning = lanes.some((entry) => entry.kind === "reaper");
  // Quarantines charge the ordinary budget, even for a lost reaper. The emergency
  // lane stays available when that budget is full or already exceeded by a loss.
  const ordinary = charged - (reaperRunning ? 1 : 0);
  const short = lanes.filter((request) => isShort(request.kind)).length;
  const background = lanes.some((request) => request.kind === "short-bg");
  let best: Request | undefined;
  for (const request of state.requests) {
    if (request.phase !== "queued") continue;
    if (best !== undefined && priority[best.kind] <= priority[request.kind]) continue;
    if (request.kind === "reaper") {
      if (reaperRunning) continue;
    } else if (ordinary >= limits.maxTotal - limits.reapReserve) continue;
    if (isShort(request.kind) && short >= limits.maxShort) continue;
    // With a one-slot test budget, priority replaces the static foreground reservation.
    if (
      request.kind === "short-bg" &&
      (background || (limits.maxShort > 1 && short >= limits.maxShort - 1))
    )
      continue;
    if (
      request.checkout !== undefined &&
      active.some((entry) => entry.checkout === request.checkout)
    )
      continue;
    best = request;
  }
  return best?.id;
}

export function transitionAdmission(
  state: AdmissionState,
  event: AdmissionEvent,
  limits: Limits,
): AdmissionState {
  const request = state.requests.find(({ id }) => id === event.id);
  if (event.type === "enqueue") {
    if (request !== undefined) return state;
    const { type: _type, ...entry } = event;
    return { ...state, requests: [...state.requests, { ...entry, phase: "queued" }] };
  }
  if (request === undefined) return state;
  const setPhase = (phase: SpawnPhase, ticket = state.ticket): AdmissionState => ({
    requests: state.requests.map((entry) => (entry === request ? { ...request, phase } : entry)),
    ticket,
  });
  const remove = (): AdmissionState => ({
    requests: state.requests.filter((entry) => entry !== request),
    ticket: state.ticket === request.id ? null : state.ticket,
  });
  switch (event.type) {
    case "dispatch":
      return nextAdmission(state, limits) === request.id ? setPhase("spawning", request.id) : state;
    case "ack":
      if (state.ticket !== request.id) return state;
      return setPhase(request.phase === "spawning" ? "running" : request.phase, null);
    case "release-ticket":
      return state.ticket === request.id && request.phase === "quarantine"
        ? { ...state, ticket: null }
        : state;
    case "cancel":
      if (request.phase === "queued") return remove();
      return request.phase === "spawning" || request.phase === "running"
        ? setPhase("reaping")
        : state;
    case "reap":
      return request.phase === "running" ? setPhase("reaping") : state;
    case "stopped":
      return request.phase !== "queued" ? remove() : state;
    case "reclaim-slot":
      if (request.phase !== "quarantine" || state.ticket === request.id) return state;
      return request.checkout === undefined ? remove() : setPhase("checkout-fence");
    case "unknown":
      // ACK 喪失時はチケットも保留する。CreateProcess がまだ戻っていない可能性がある。
      return usesAdmissionLane(request) ? setPhase("quarantine") : state;
  }
}
