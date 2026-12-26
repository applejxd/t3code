import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";
import { makeReservations } from "./ServiceWorkspaceGuard.ts";
import { matchingEntry } from "./ManagedServices.ts";

type Phase = "idle" | "pending" | "expired" | "starting" | "running" | "stopping";
type State = {
  readonly phases: readonly [Phase, Phase];
  readonly hidden: readonly [boolean, boolean];
  readonly cleanup: 0 | 1 | 2;
};
type Agent = 0 | 1;
type Event =
  | {
      readonly type:
        | "propose"
        | "expire"
        | "script"
        | "ready"
        | "fail"
        | "crash"
        | "exited"
        | "hide"
        | "reopen";
      readonly slot: Agent;
    }
  | { readonly type: "approve" | "deny" | "stop"; readonly slot: Agent; readonly caller: number }
  | { readonly type: "cleanup-all" | "cleanup-a" | "cleanup-end" };
type Mutation =
  | "release-early"
  | "leak-on-crash"
  | "allow-cross-thread-stop"
  | "skip-approval"
  | "ignore-cleanup-on-start"
  | "forget-hidden-cleanup";

const phases = new Set<Phase>(["starting", "running", "stopping"]);
const locations = ["/repo/worktrees/a", "/repo/worktrees/b"] as const;
const events: readonly Event[] = [
  { type: "cleanup-all" },
  { type: "cleanup-a" },
  { type: "cleanup-end" },
  ...([0, 1] as const).flatMap((slot) => [
    ...(
      ["propose", "expire", "script", "ready", "fail", "crash", "exited", "hide", "reopen"] as const
    ).map((type) => ({ type, slot })),
    ...([0, 1, 2] as const).flatMap((caller) =>
      (["approve", "deny", "stop"] as const).map((type) => ({ type, slot, caller })),
    ),
  ]),
];

function transition(path: Path.Path, state: State, event: Event, mutation?: Mutation): State {
  const guard = makeReservations(path);
  const roots = ["/repo/worktrees", locations[0]] as const;
  if (state.cleanup !== 0) guard.acquire("cleanup", [roots[state.cleanup - 1]!]);
  const entries = new Map<string, { kind: "approval" | "owned"; threadId: string }>();
  state.phases.forEach((phase, slot) => {
    if (phases.has(phase)) {
      entries.set(`service-${slot}`, { kind: "owned", threadId: `thread-${slot}` });
      if (!(mutation === "release-early" && phase === "stopping"))
        guard.acquire("service", [locations[slot]!]);
    } else if (phase === "pending") {
      entries.set(`service-${slot}`, { kind: "approval", threadId: `thread-${slot}` });
    }
  });
  if (event.type === "cleanup-end") return { ...state, cleanup: 0 };
  if (event.type === "cleanup-all" || event.type === "cleanup-a") {
    const cleanup = event.type === "cleanup-all" ? 1 : 2;
    return state.cleanup === 0 && guard.acquire("cleanup", [roots[cleanup - 1]!]) !== null
      ? { ...state, cleanup }
      : state;
  }
  if (!("slot" in event)) return state;
  const { slot } = event;
  const from = state.phases[slot];
  const put = (phase: Phase): State => ({
    ...state,
    phases: slot === 0 ? [phase, state.phases[1]] : [state.phases[0], phase],
  });
  const setHidden = (next: State, hidden: boolean): State => ({
    ...next,
    hidden: slot === 0 ? [hidden, next.hidden[1]] : [next.hidden[0], hidden],
  });
  if (
    state.hidden[slot] &&
    (event.type === "propose" || event.type === "script" || event.type === "approve")
  )
    return state;
  const canHold = () =>
    guard.acquire("service", [locations[slot]]) !== null || mutation === "ignore-cleanup-on-start";
  switch (event.type) {
    case "hide":
      return setHidden(
        mutation === "forget-hidden-cleanup" ? state : put(phases.has(from) ? "stopping" : "idle"),
        true,
      );
    case "reopen":
      return setHidden(state, false);
    case "propose":
      return from === "idle" ? put(mutation === "skip-approval" ? "starting" : "pending") : state;
    case "expire":
      return from === "pending" ? put("expired") : state;
    case "script":
      return from === "idle" && canHold() ? put("starting") : state;
    case "approve":
    case "deny": {
      if (
        matchingEntry(
          entries,
          { id: `service-${slot}`, threadId: `thread-${event.caller}` },
          "approval",
        ) === undefined
      )
        return state;
      return put(event.type === "approve" && canHold() ? "starting" : "idle");
    }
    case "ready":
      return from === "starting" ? put("running") : state;
    case "fail":
      return from === "starting" ? put("idle") : state;
    case "crash":
      return from === "running" && mutation !== "leak-on-crash" ? put("idle") : state;
    case "stop": {
      const caller = mutation === "allow-cross-thread-stop" ? slot : event.caller;
      return matchingEntry(
        entries,
        { id: `service-${slot}`, threadId: `thread-${caller}` },
        "owned",
      ) === undefined
        ? state
        : put("stopping");
    }
    case "exited":
      return from === "stopping" || from === "expired" ? put("idle") : state;
  }
}

function search(path: Path.Path, mutation?: Mutation) {
  const queue: State[] = [{ phases: ["idle", "idle"], hidden: [false, false], cleanup: 0 }];
  const seen = new Set(queue.map((state) => JSON.stringify(state)));
  const witnesses = new Set<string>();
  let transitions = 0;
  for (const state of queue) {
    for (const event of events) {
      const next = transition(path, state, event, mutation);
      transitions++;
      // 座標モデルを仕様に使い、実装の Path.relative や ID 検索はここで再利用しない。
      if (
        (next.cleanup === 1 && next.phases.some((phase) => phases.has(phase))) ||
        (next.cleanup === 2 && phases.has(next.phases[0]))
      )
        throw new Error("cleanup overlaps retained worktree");
      if (
        next.phases.some(
          (phase, slot) => next.hidden[slot] && phase !== "idle" && phase !== "stopping",
        )
      )
        throw new Error("hidden thread leaked a service or approval");
      if ("slot" in event) {
        const from = state.phases[event.slot];
        const to = next.phases[event.slot];
        if (
          to === "starting" &&
          from !== "starting" &&
          !(
            event.type === "script" ||
            (event.type === "approve" && from === "pending" && event.caller === event.slot)
          )
        )
          throw new Error("unapproved launch");
        if (
          event.type === "stop" &&
          from !== to &&
          (event.caller !== event.slot || !phases.has(from))
        )
          throw new Error("unowned stop");
        if (
          ((event.type === "fail" && from === "starting") ||
            (event.type === "crash" && from === "running") ||
            (event.type === "exited" && from === "stopping")) &&
          to !== "idle"
        )
          throw new Error("retention leaked");
        if (from !== to) witnesses.add(`${event.type}:${from}->${to}`);
      }
      const key = JSON.stringify(next);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push(next);
    }
  }
  return { states: seen.size, transitions, witnesses };
}

it.effect(
  "explores all interleavings of two services, one-shot approvals and overlapping cleanup",
  () =>
    Effect.gen(function* () {
      const { states, transitions, witnesses } = search(yield* Path.Path);
      expect(transitions).toBe(states * events.length);
      for (const witness of [
        "approve:pending->starting",
        "fail:starting->idle",
        "stop:starting->stopping",
        "exited:stopping->idle",
        "crash:running->idle",
        "expire:pending->expired",
        "hide:pending->idle",
        "hide:running->stopping",
      ]) {
        expect(witnesses.has(witness)).toBe(true);
      }
      expect(states).toBe(112);
      expect(transitions).toBe(4368);
    }).pipe(Effect.provide(Path.layer)),
);

it.effect.each([
  ["release-early", "cleanup overlaps retained worktree"],
  ["leak-on-crash", "retention leaked"],
  ["allow-cross-thread-stop", "unowned stop"],
  ["skip-approval", "unapproved launch"],
  ["ignore-cleanup-on-start", "cleanup overlaps retained worktree"],
  ["forget-hidden-cleanup", "hidden thread leaked a service or approval"],
] as const)("rejects the %s mutation", ([mutation, reason]) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    expect(() => search(path, mutation)).toThrow(reason);
  }).pipe(Effect.provide(Path.layer)),
);
