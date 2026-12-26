import {
  linkOriginIsFenced,
  ManagedServiceError,
  type ManagedServiceDecision,
  type ManagedServiceSnapshot,
  type ManagedServiceStartInput,
  type ManagedServiceStartResult,
  type ManagedServiceTarget,
  type ThreadId,
} from "@t3tools/contracts";
import { projectScriptRuntimeEnv, resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedProcess from "./ManagedProcess.ts";
import * as ServiceWorkspaceGuard from "./ServiceWorkspaceGuard.ts";

const APPROVAL_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 64;
const unavailable = new ManagedServiceError({ reason: "unavailable" });
const notFound = new ManagedServiceError({ reason: "not-found" });
const scriptDenied = new ManagedServiceError({ reason: "script-denied" });

interface Approval {
  readonly kind: "approval";
  readonly threadId: ThreadId;
  readonly cwd: string;
  readonly workspace: string;
  readonly projectId: string;
  readonly command: string;
  readonly expiresAtMs: number;
  readonly decided: Deferred.Deferred<void>;
}
interface Owned {
  readonly kind: "owned";
  readonly threadId: ThreadId;
  readonly name: string;
  readonly stop: Deferred.Deferred<void>;
  readonly done: Deferred.Deferred<void>;
  readonly status: "starting" | "running";
}
type Entry = Approval | Owned;

export function matchingEntry<
  A extends { readonly kind: string; readonly threadId: string },
  K extends A["kind"],
>(
  entries: ReadonlyMap<string, A>,
  target: { readonly threadId: string; readonly id: string },
  kind: K,
): Extract<A, { readonly kind: K }> | undefined {
  const entry = entries.get(target.id);
  return entry?.kind === kind && entry.threadId === target.threadId
    ? (entry as Extract<A, { readonly kind: K }>)
    : undefined;
}

export class ManagedServices extends Context.Service<
  ManagedServices,
  {
    readonly start: (
      input: ManagedServiceStartInput,
    ) => Effect.Effect<ManagedServiceStartResult, ManagedServiceError>;
    readonly decide: (input: ManagedServiceDecision) => Effect.Effect<void, ManagedServiceError>;
    readonly stop: (input: ManagedServiceTarget) => Effect.Effect<void, ManagedServiceError>;
    readonly disposeHiddenThread: (threadId: ThreadId) => Effect.Effect<void>;
    readonly subscribe: (threadId: ThreadId) => Stream.Stream<ManagedServiceSnapshot>;
  }
>()("t3/devServices/ManagedServices") {}

const make = Effect.gen(function* () {
  const serverScope = yield* Scope.Scope;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const process = yield* ManagedProcess.ManagedProcess;
  const workspaceGuard = yield* ServiceWorkspaceGuard.ServiceWorkspaceGuard;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const entries = yield* SubscriptionRef.make(new Map<string, Entry>());
  const forget = (id: string) =>
    SubscriptionRef.update(entries, (current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });

  const visibleThread = Effect.fn("ManagedServices.visibleThread")(function* (threadId: ThreadId) {
    const thread = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => unavailable));
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null)
      return yield* unavailable;
    return thread;
  });

  const workspace = Effect.fn("ManagedServices.workspace")(function* (threadId: ThreadId) {
    const thread = yield* visibleThread(threadId);
    const project = Option.getOrUndefined(
      yield* projects.getShell(thread.projectId).pipe(Effect.mapError(() => unavailable)),
    );
    const root = thread.worktreePath ?? project?.workspaceRoot;
    if (!root || !path.isAbsolute(root)) return yield* unavailable;
    const cwd = yield* fs.realPath(root).pipe(Effect.mapError(() => unavailable));
    return { thread, project, root, cwd };
  });
  type Workspace = Effect.Success<ReturnType<typeof workspace>>;

  const enter = Effect.fn("ManagedServices.enter")(function* (id: string, entry: Entry) {
    const inserted = yield* SubscriptionRef.modify(entries, (current) => {
      if (
        current.size >= MAX_ENTRIES ||
        (entry.kind === "approval" &&
          [...current.values()].some(
            (row) => row.kind === "approval" && row.threadId === entry.threadId,
          ))
      )
        return [false, current];
      return [true, new Map(current).set(id, entry)];
    });
    if (!inserted) return yield* new ManagedServiceError({ reason: "limit" });
  });

  const launch = Effect.fn("ManagedServices.launch")(function* (input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly target: Workspace;
    readonly source: { readonly scriptId: string } | { readonly approvedCommand: string };
  }) {
    const { id, threadId, target, source } = input;
    const ready = yield* Deferred.make<void, ManagedServiceError>();
    const stop = yield* Deferred.make<void>();
    const done = yield* Deferred.make<void>();
    const starting: Owned = {
      kind: "owned",
      threadId,
      name: "ad-hoc",
      status: "starting",
      stop,
      done,
    };
    const own = Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Scope.Scope;
        if (
          !(yield* workspaceGuard.reserve(scope, "service", [
            path.resolve(target.root),
            target.cwd,
          ]))
        ) {
          return yield* new ManagedServiceError({ reason: "cleanup" });
        }
        const fresh = yield* workspace(threadId);
        if (
          fresh.root !== target.root ||
          fresh.cwd !== target.cwd ||
          fresh.thread.projectId !== target.thread.projectId
        ) {
          return yield* unavailable;
        }
        let command: string;
        let name: string;
        if ("scriptId" in source) {
          if (
            fresh.project === undefined ||
            fresh.thread.activeRunId === null ||
            fresh.thread.runtimeMode !== "full-access" ||
            fresh.thread.interactionMode !== "default" ||
            (settings.managedPolicy?.limits?.maxRuntimeMode ?? "full-access") !== "full-access" ||
            (fresh.thread.linkOrigin !== undefined && linkOriginIsFenced(fresh.thread.linkOrigin))
          )
            return yield* scriptDenied;
          const script = resolveProjectScripts(
            yield* settings.getSettings.pipe(Effect.mapError(() => unavailable)),
            fresh.project,
          ).find((candidate) => candidate.id === source.scriptId);
          if (script === undefined) return yield* scriptDenied;
          command = script.command;
          name = script.name;
        } else {
          command = source.approvedCommand;
          name = "Ad hoc service";
        }
        const service = yield* process
          .start({
            cwd: fresh.cwd,
            command,
            env:
              !("scriptId" in source) || fresh.project === undefined
                ? {}
                : projectScriptRuntimeEnv({
                    project: { cwd: fresh.project.workspaceRoot },
                    worktreePath: fresh.thread.worktreePath,
                  }),
          })
          .pipe(
            Effect.mapError((cause) => new ManagedServiceError({ reason: "start-failed", cause })),
          );
        yield* SubscriptionRef.update(entries, (current) =>
          new Map(current).set(id, {
            ...starting,
            status: "running",
            name,
          }),
        );
        yield* Deferred.succeed(ready, undefined);
        yield* service.exited;
      }).pipe(Effect.raceFirst(Deferred.await(stop))),
    );
    yield* Effect.uninterruptibleMask((restore) =>
      enter(id, starting).pipe(
        Effect.andThen(
          own.pipe(
            Effect.tapError((error) => Deferred.fail(ready, error)),
            Effect.ignore,
            Effect.ensuring(
              forget(id).pipe(
                Effect.andThen(
                  Deferred.fail(ready, new ManagedServiceError({ reason: "start-failed" })),
                ),
                Effect.andThen(Deferred.succeed(done, undefined)),
              ),
            ),
            Effect.interruptible,
            Effect.forkIn(serverScope),
          ),
        ),
        Effect.andThen(restore(Deferred.await(ready))),
      ),
    );
  });

  const start = Effect.fn("ManagedServices.start")(function* (input: ManagedServiceStartInput) {
    const { threadId, launch: selection } = input;
    const target = yield* workspace(threadId);
    const id = yield* random.uuidV4();
    if (selection.kind === "script") {
      yield* launch({ id, threadId, target, source: { scriptId: selection.scriptId } });
      return { id, status: "running" as const };
    }
    const now = yield* Clock.currentTimeMillis;
    const decided = yield* Deferred.make<void>();
    const forgetApproval = SubscriptionRef.update(entries, (current) => {
      if (current.get(id)?.kind !== "approval") return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
    yield* Effect.uninterruptibleMask((restore) =>
      enter(id, {
        kind: "approval",
        threadId,
        cwd: target.cwd,
        workspace: target.root,
        projectId: target.thread.projectId,
        command: selection.command,
        expiresAtMs: now + APPROVAL_TTL_MS,
        decided,
      }).pipe(
        // 登録前に削除通知が届いていても、非表示スレッドに要求を残さない。
        Effect.andThen(restore(visibleThread(threadId)).pipe(Effect.onError(() => forgetApproval))),
        Effect.andThen(
          Deferred.await(decided).pipe(
            Effect.timeoutOrElse({ duration: APPROVAL_TTL_MS, orElse: () => Effect.void }),
            Effect.andThen(forgetApproval),
            Effect.interruptible,
            Effect.forkIn(serverScope),
          ),
        ),
      ),
    );
    return { id, status: "approval-required" as const };
  });

  const decide = Effect.fn("ManagedServices.decide")(function* (input: ManagedServiceDecision) {
    const now = yield* Clock.currentTimeMillis;
    const approval = yield* SubscriptionRef.modify(entries, (current) => {
      const pending = matchingEntry(current, input, "approval");
      if (pending === undefined) return [undefined, current];
      const next = new Map(current);
      next.delete(input.id);
      return [pending, next];
    });
    if (approval === undefined) return yield* notFound;
    yield* Deferred.succeed(approval.decided, undefined);
    if (now >= approval.expiresAtMs) return yield* notFound;
    if (!input.approved) return;
    const target = yield* workspace(input.threadId);
    if (
      target.root !== approval.workspace ||
      target.cwd !== approval.cwd ||
      target.thread.projectId !== approval.projectId
    ) {
      return yield* unavailable;
    }
    yield* launch({
      id: input.id,
      threadId: input.threadId,
      target,
      source: { approvedCommand: approval.command },
    });
  });

  const stop = Effect.fn("ManagedServices.stop")(function* (input: ManagedServiceTarget) {
    const entry = matchingEntry(yield* SubscriptionRef.get(entries), input, "owned");
    if (entry === undefined) return yield* notFound;
    yield* Deferred.succeed(entry.stop, undefined);
    yield* Deferred.await(entry.done);
  });

  const disposeHiddenThread = Effect.fn("ManagedServices.disposeHiddenThread")(function* (
    threadId: ThreadId,
  ) {
    const candidates = [...(yield* SubscriptionRef.get(entries))].filter(
      ([, entry]) => entry.threadId === threadId,
    );
    if (candidates.length === 0) return;
    // 遅れて届いた archive が再表示後のサービスまで止めないようにする。
    if (yield* visibleThread(threadId).pipe(Effect.isSuccess)) return;
    const approvals = new Map(candidates.filter(([, entry]) => entry.kind === "approval"));
    yield* SubscriptionRef.update(entries, (current) => {
      const next = new Map(current);
      for (const [id, approval] of approvals) if (current.get(id) === approval) next.delete(id);
      return next;
    });
    yield* Effect.forEach(
      candidates,
      ([, entry]) =>
        Deferred.succeed(entry.kind === "approval" ? entry.decided : entry.stop, undefined),
      { discard: true },
    );
  });

  const subscribe = (threadId: ThreadId) =>
    SubscriptionRef.changes(entries).pipe(
      Stream.map((map) => {
        const approvals: Array<ManagedServiceSnapshot["approvals"][number]> = [];
        const services: Array<ManagedServiceSnapshot["services"][number]> = [];
        for (const [id, entry] of map) {
          if (entry.threadId !== threadId) continue;
          if (entry.kind === "approval")
            approvals.push({ id, cwd: entry.cwd, command: entry.command });
          else services.push({ id, name: entry.name, status: entry.status });
        }
        return { approvals, services };
      }),
      Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    );
  return ManagedServices.of({ start, decide, stop, disposeHiddenThread, subscribe });
});

export const layer = Layer.effect(ManagedServices, make);
