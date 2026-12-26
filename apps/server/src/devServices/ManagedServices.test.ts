import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import { ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Path from "effect/Path";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import { v2PullRequestThread } from "../../testkit/PullRequestFixtures.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedProcess from "./ManagedProcess.ts";
import * as ManagedServices from "./ManagedServices.ts";
import * as ServiceWorkspaceGuard from "./ServiceWorkspaceGuard.ts";

const threadId = ThreadId.make("service-thread");
const otherThread = ThreadId.make("other-thread");
const projectId = ProjectId.make("project");
const workspace = "/synthetic-repo/worktrees/service-worktree";
const projectRoot = "/synthetic-repo";
const command = "echo exact command";
const adHoc = { threadId, launch: { kind: "ad-hoc", command } } as const;
const registered = { threadId, launch: { kind: "script", scriptId: "server" } } as const;

const fixture = Effect.fnUntraced(function* (savedScript = false) {
  const calls: string[] = [];
  const started = yield* Deferred.make<void>();
  const canRun = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<void>();
  const threads = new Map([
    [
      threadId,
      {
        ...v2PullRequestThread({
          id: threadId,
          projectId,
          title: "Dev server",
          branch: "feature",
          worktreePath: workspace,
          modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "test" },
          runtimeMode: "full-access",
          interactionMode: "default",
          pullRequests: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          archivedAt: null,
          settledAt: null,
          settledOverride: null,
          latestUserMessageAt: null,
        }),
        activeRunId: RunId.make("run"),
      },
    ],
  ]);
  const context = yield* Layer.build(
    ManagedServices.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ServiceWorkspaceGuard.layer,
          ServerSettings.layerTest({
            defaultProjectScripts: savedScript
              ? [
                  {
                    id: "server",
                    name: "Server",
                    command: "npm run dev",
                    icon: "play",
                    runOnWorktreeCreate: false,
                  },
                ]
              : [],
          }),
          Layer.succeed(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (id: ThreadId) => Effect.succeed(threads.get(id) ?? null),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(ProjectStore.ProjectStoreV2)({
            getShell: () =>
              Effect.succeed(
                savedScript
                  ? Option.some({
                      id: projectId,
                      title: "Project",
                      workspaceRoot: projectRoot,
                      scripts: [],
                      defaultModelSelection: null,
                      createdAt: "2026-01-01T00:00:00Z",
                      updatedAt: "2026-01-01T00:00:00Z",
                    })
                  : Option.none(),
              ),
          } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          Layer.succeed(ManagedProcess.ManagedProcess, {
            start: ({ command }) =>
              Effect.gen(function* () {
                calls.push(command);
                yield* Deferred.succeed(started, undefined);
                const continued = yield* Effect.raceFirst(
                  Effect.as(Deferred.await(canRun), true),
                  Effect.as(Deferred.await(exited), false),
                );
                if (!continued) return yield* new ManagedProcess.ManagedProcessStartError();
                return { exited: Deferred.await(exited) };
              }),
          }),
        ),
      ),
      Layer.provide(FileSystem.layerNoop({ realPath: (path) => Effect.succeed(path) })),
      Layer.provide(Path.layer),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  const services = Context.get(context, ManagedServices.ManagedServices);
  const guard = Context.get(context, ServiceWorkspaceGuard.ServiceWorkspaceGuard);
  return { services, guard, calls, started, canRun, exited, threads };
});

it.effect(
  "does not spawn before a scoped, one-time approval and holds a workspace from startup through stop",
  () =>
    Effect.gen(function* () {
      const { services, guard, calls, started, canRun } = yield* fixture();
      const read = (id = threadId) =>
        services.subscribe(id).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(yield* read()).toEqual({ services: [], approvals: [] });
      const { id, status } = yield* services.start(adHoc);
      const ref = { threadId, id };
      expect(status).toBe("approval-required");
      expect(yield* read()).toEqual({ services: [], approvals: [{ id, cwd: workspace, command }] });
      expect(yield* read(otherThread)).toEqual({ services: [], approvals: [] });
      expect(calls).toEqual([]);
      expect((yield* Effect.flip(services.stop(ref))).reason).toBe("not-found");
      expect(
        (yield* Effect.flip(services.decide({ threadId: otherThread, id, approved: true }))).reason,
      ).toBe("not-found");
      const approved = yield* services.decide({ ...ref, approved: true }).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      expect(yield* guard.hasService([projectRoot])).toBe(true);
      expect(yield* guard.reserve(yield* Scope.Scope, "cleanup", [workspace])).toBe(false);
      expect((yield* Effect.flip(services.decide({ ...ref, approved: true }))).reason).toBe(
        "not-found",
      );
      yield* Deferred.succeed(canRun, undefined);
      yield* Fiber.join(approved);
      expect((yield* Effect.flip(services.stop({ threadId: otherThread, id }))).reason).toBe(
        "not-found",
      );
      expect(yield* read()).toEqual({
        approvals: [],
        services: [{ id, name: "Ad hoc service", status: "running" }],
      });
      yield* services.stop(ref);
      expect(yield* guard.hasService([workspace])).toBe(false);
      expect(yield* read()).toEqual({ approvals: [], services: [] });
      expect(calls).toEqual([command]);
    }),
);

it.effect(
  "releases the worktree after early failure and a running service crash; cleanup excludes startup",
  () =>
    Effect.gen(function* () {
      for (const crashAfterStart of [false, true]) {
        const { services, guard, started, canRun, exited } = yield* fixture();
        const { id } = yield* services.start(adHoc);
        const decide = services.decide({ threadId, id, approved: true });
        const launched = yield* decide.pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        if (crashAfterStart) {
          yield* Deferred.succeed(canRun, undefined);
          yield* Fiber.join(launched);
        }
        yield* Deferred.succeed(exited, undefined);
        if (!crashAfterStart)
          expect((yield* Effect.flip(Fiber.join(launched))).reason).toBe("start-failed");
        yield* services.subscribe(threadId).pipe(
          Stream.filter((state) => state.services.length === 0),
          Stream.runHead,
        );
        expect(yield* guard.hasService([workspace])).toBe(false);
        const cleanup = yield* Scope.fork(yield* Scope.Scope);
        expect(yield* guard.reserve(cleanup, "cleanup", [workspace])).toBe(true);
        const staged = yield* services.start(adHoc);
        expect(
          (yield* Effect.flip(services.decide({ threadId, id: staged.id, approved: true }))).reason,
        ).toBe("cleanup");
        yield* Scope.close(cleanup, Exit.void);
      }
    }),
);

it.effect(
  "resolves only saved script IDs and rechecks the calling thread mode before starting",
  () =>
    Effect.gen(function* () {
      const { services, threads, calls, started, canRun } = yield* fixture(true);
      const thread = threads.get(threadId)!;
      threads.set(threadId, { ...thread, runtimeMode: "approval-required" });
      expect((yield* Effect.flip(services.start(registered))).reason).toBe("script-denied");
      threads.set(threadId, thread);
      expect(
        (yield* Effect.flip(
          services.start({ threadId, launch: { kind: "script", scriptId: "not an ID" } }),
        )).reason,
      ).toBe("script-denied");
      const launched = yield* services.start(registered).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Deferred.succeed(canRun, undefined);
      const result = yield* Fiber.join(launched);
      expect(result.status).toBe("running");
      expect(calls).toEqual(["npm run dev"]);
      yield* services.stop({ threadId, id: result.id });
    }),
);

it.effect.each(["archivedAt", "deletedAt"] as const)(
  "stops a service, releases its worktree and discards approvals when the thread gains %s",
  (field) =>
    Effect.gen(function* () {
      const { services, guard, calls, started, canRun, threads } = yield* fixture();
      const { id } = yield* services.start(adHoc);
      const launched = yield* services
        .decide({ threadId, id, approved: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      if (field === "archivedAt") {
        yield* Deferred.succeed(canRun, undefined);
        yield* Fiber.join(launched);
      }
      const pending = yield* services.start(adHoc);
      // 遅れた通知で再表示済みスレッドのサービスを停止しない。
      yield* services.disposeHiddenThread(threadId);
      expect(yield* guard.hasService([workspace])).toBe(true);
      const thread = threads.get(threadId)!;
      threads.set(threadId, { ...thread, [field]: yield* DateTime.now });
      yield* services.disposeHiddenThread(threadId);
      if (field === "deletedAt") {
        expect((yield* Effect.flip(Fiber.join(launched))).reason).toBe("start-failed");
      }
      yield* services.subscribe(threadId).pipe(
        Stream.filter((state) => state.services.length === 0 && state.approvals.length === 0),
        Stream.runHead,
      );
      expect(yield* guard.hasService([workspace])).toBe(false);
      expect(
        (yield* Effect.flip(services.decide({ threadId, id: pending.id, approved: true }))).reason,
      ).toBe("not-found");
      expect((yield* Effect.flip(services.start(adHoc))).reason).toBe("unavailable");
      expect(calls).toEqual([command]);
    }),
);

it.effect("dismisses declined, expired, and moved-workspace approvals without a spawn", () =>
  Effect.gen(function* () {
    const { services, threads, calls } = yield* fixture();
    const expired = yield* services.start(adHoc);
    yield* TestClock.adjust("10 minutes");
    expect(
      (yield* Effect.flip(services.decide({ threadId, id: expired.id, approved: true }))).reason,
    ).toBe("not-found");
    const denied = yield* services.start(adHoc);
    yield* services.decide({ threadId, id: denied.id, approved: false });
    expect(
      (yield* Effect.flip(services.decide({ threadId, id: denied.id, approved: true }))).reason,
    ).toBe("not-found");
    const moved = yield* services.start(adHoc);
    threads.set(threadId, {
      ...threads.get(threadId)!,
      worktreePath: "/synthetic-repo/worktrees/other-worktree",
    });
    expect(
      (yield* Effect.flip(services.decide({ threadId, id: moved.id, approved: true }))).reason,
    ).toBe("unavailable");
    expect(calls).toEqual([]);
  }),
);
