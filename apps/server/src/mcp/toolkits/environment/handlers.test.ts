import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ProviderSessionManager from "../../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");

it.effect("refuses a preferences update when the caller's turn ends while it waits", () =>
  Effect.gen(function* () {
    const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
    const updates = yield* Ref.make(0);
    const checked = yield* Deferred.make<void>();
    const layerDependencies = Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:preferences",
        thread: {
          threadId,
          providerSessionId: "provider:preferences",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
      }),
      Layer.mock(Environment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        updateSettings: () =>
          Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
      }),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* executor
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const update = yield* toolkit
        .handle("t3_environment_preferences_update", { newWorktreesStartFromOrigin: true })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(checked);
      yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      const result = yield* Fiber.join(update);
      expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
      expect(yield* Ref.get(updates)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it("keeps agent feedback out of the preferences agents read and write", () => {
  expect(
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      agentFeedback: { mode: "auto" },
    }),
  ).not.toHaveProperty("agentFeedback");
  expect(
    Object.keys(EnvironmentToolkit.tools.t3_environment_preferences_update.parametersSchema.fields),
  ).not.toContain("agentFeedback");
});

it.effect("recycles idle sessions locally and forwards remote environmentId calls", () =>
  Effect.gen(function* () {
    const remoteEnvironmentId = EnvironmentId.make("environment:remote-box");
    const localCalls = yield* Ref.make<ReadonlyArray<{ readonly refreshProviders?: boolean }>>([]);
    const forwardedCalls = yield* Ref.make<
      ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly toolName: string;
        readonly params: unknown;
      }>
    >([]);

    const layerDependencies = Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "client:recycle",
        thread: undefined,
        client: {
          sessionId: "session:local-cli",
          label: "t3 environment cli",
          access: "full-access",
          linked: false,
        },
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({}),
      Layer.mock(Environment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId,
          label: "Local Box",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(Settings.ServerSettingsService)({}),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        recycleIdleSessions: (options) =>
          Ref.update(localCalls, (seen) => [...seen, options ?? {}]).pipe(
            Effect.as({
              recycledSessionCount: 2,
              unloadedThreadCount: 1,
              skippedBusyCount: 1,
              skippedPendingRequestCount: 0,
              skippedBackgroundWorkCount: 0,
              skippedNonResumableCount: 0,
              refreshedProviders: options?.refreshProviders !== false,
            }),
          ),
      }),
      Layer.mock(PeerForwarding.PeerForwarding)({
        call: (_scope, tool, targetEnvId, params) =>
          Ref.update(forwardedCalls, (seen) => [
            ...seen,
            { environmentId: targetEnvId, toolName: tool.name, params },
          ]).pipe(
            Effect.as({
              environmentId: targetEnvId,
              label: "Remote Box",
              recycledSessionCount: 3,
              unloadedThreadCount: 0,
              skippedBusyCount: 0,
              skippedPendingRequestCount: 1,
              skippedBackgroundWorkCount: 0,
              skippedNonResumableCount: 0,
              refreshedProviders: false,
            } as never),
          ),
      }),
    );

    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const localResult = yield* toolkit
        .handle("t3_environment_recycle_idle_sessions", {})
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(localResult.at(-1)?.result).toEqual({
        environmentId,
        label: "Local Box",
        recycledSessionCount: 2,
        unloadedThreadCount: 1,
        skippedBusyCount: 1,
        skippedPendingRequestCount: 0,
        skippedBackgroundWorkCount: 0,
        skippedNonResumableCount: 0,
        refreshedProviders: true,
      });
      expect(yield* Ref.get(localCalls)).toEqual([{}]);

      const remoteResult = yield* toolkit
        .handle("t3_environment_recycle_idle_sessions", {
          environmentId: remoteEnvironmentId,
          refreshProviders: false,
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(remoteResult.at(-1)?.result).toEqual({
        environmentId: remoteEnvironmentId,
        label: "Remote Box",
        recycledSessionCount: 3,
        unloadedThreadCount: 0,
        skippedBusyCount: 0,
        skippedPendingRequestCount: 1,
        skippedBackgroundWorkCount: 0,
        skippedNonResumableCount: 0,
        refreshedProviders: false,
      });
      expect(yield* Ref.get(forwardedCalls)).toEqual([
        {
          environmentId: remoteEnvironmentId,
          toolName: "t3_environment_recycle_idle_sessions",
          params: { environmentId: remoteEnvironmentId, refreshProviders: false },
        },
      ]);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);

it.effect("refuses t3_environment_recycle_idle_sessions from a non-full-access client", () =>
  Effect.gen(function* () {
    const called = yield* Ref.make(0);
    const layerDependencies = Layer.mergeAll(
      ThreadCommandExecutor.layer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "client:auto",
        thread: undefined,
        client: {
          sessionId: "session:auto",
          label: "auto-link",
          access: "auto",
          linked: true,
        },
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({}),
      Layer.mock(Environment.ServerEnvironment)({}),
      Layer.mock(Settings.ServerSettingsService)({}),
      Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        recycleIdleSessions: () =>
          Ref.update(called, (count) => count + 1).pipe(
            Effect.as({
              recycledSessionCount: 0,
              unloadedThreadCount: 0,
              skippedBusyCount: 0,
              skippedPendingRequestCount: 0,
              skippedBackgroundWorkCount: 0,
              skippedNonResumableCount: 0,
              refreshedProviders: false,
            }),
          ),
      }),
    );

    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("t3_environment_recycle_idle_sessions", {})
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(called)).toBe(0);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);
