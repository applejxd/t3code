// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the filesystem boundary.
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import { descriptorOf, servePeer } from "../peer/PeerLinks.testkit.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);

/** The batch reports printed so far; the logger writes to the same console. */
const reports = TestConsole.logLines.pipe(
  Effect.map((lines) =>
    lines.filter((line): line is string => typeof line === "string" && line.includes(" linked.")),
  ),
);

/** A machine of the fleet, on a socket of its own. */
const serveMachine = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      servePeer(descriptor, Layer.empty).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("links a file of environments, reports each line, and fails when one did not link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-environment-cli-" });
      const { settingsPath } = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      yield* fs.makeDirectory(NodePath.dirname(settingsPath), { recursive: true });
      yield* fs.writeFileString(settingsPath, JSON.stringify({ linkedEnvironmentsEnabled: true }));

      const one = yield* serveMachine(descriptorOf("environment-vm-1", "VM 1"));
      const two = yield* serveMachine(descriptorOf("environment-vm-2", "VM 2"));
      const three = yield* serveMachine(descriptorOf("environment-vm-3", "VM 3"));
      const codeFor = (machine: typeof one) =>
        machine.auth
          .issuePairingCredential({ access: "auto", purpose: "peer-link" })
          .pipe(Effect.map((pairing) => pairing.credential));
      const firstCode = yield* codeFor(one);
      const thirdCode = yield* codeFor(three);

      const file = NodePath.join(baseDir, "fleet.txt");
      yield* fs.writeFileString(
        file,
        `# fleet\n${one.url} ${firstCode}\n\n${two.url} not-a-code\n${three.url} ${thirdCode}\n`,
      );
      const link = (from: string) =>
        runCli(["environment", "link", "--from", from, "--access", "auto", "--base-dir", baseDir]);

      const conflict = yield* runCli([
        "environment",
        "link",
        "--from",
        file,
        "--url",
        "http://ignored.invalid",
        "--access",
        "auto",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      expect(conflict).toMatchObject({
        _tag: "EnvironmentLinkUsageError",
        detail: "--from takes its addresses and pairing codes from the file.",
      });

      const failed = yield* link(file).pipe(Effect.flip);
      expect(failed).toMatchObject({ _tag: "EnvironmentLinkBatchError", failed: 1, total: 3 });
      const report = (yield* reports).at(-1) ?? "";
      expect(report).toContain(`${one.url}: linked VM 1 (environment-vm-1) with auto access`);
      expect(report).toContain(`${two.url}: code refused: `);
      expect(report).toContain(`${three.url}: linked VM 3 (environment-vm-3) with auto access`);
      expect(report).toContain("2 of 3 linked.");
      // A pairing code is never printed, whether it worked or not.
      expect(report).not.toContain(firstCode);
      expect(report).not.toContain("not-a-code");
      expect((yield* one.linkedSessions).length).toBe(1);
      expect(yield* two.linkedSessions).toEqual([]);
      expect((yield* three.linkedSessions).length).toBe(1);

      // Retrying the whole file links the failure and leaves the linked ones alone,
      // their codes unused: the first is spent and the third was never valid.
      const retry = NodePath.join(baseDir, "retry.txt");
      yield* fs.writeFileString(
        retry,
        `${one.url} ${firstCode}\n${two.url} ${yield* codeFor(two)}\n${three.url} never-valid\n`,
      );
      yield* link("~/retry.txt").pipe(Effect.provideService(HostProcess.HomeDirectory, baseDir));
      const retried = (yield* reports).at(-1) ?? "";
      expect(retried).toContain(
        `${one.url}: already linked as VM 1 (environment-vm-1), left as it is`,
      );
      expect(retried).toContain(`${two.url}: linked VM 2 (environment-vm-2) with auto access`);
      expect(retried).toContain(
        `${three.url}: already linked as VM 3 (environment-vm-3), left as it is`,
      );
      expect(retried).toContain("3 of 3 linked.");
      expect((yield* one.linkedSessions).length).toBe(1);
      expect((yield* two.linkedSessions).length).toBe(1);
      expect((yield* three.linkedSessions).length).toBe(1);

      // An address may carry credentials; a result line names only its origin.
      const withSecrets = (url: string) =>
        Object.assign(new URL(url), {
          username: "alice",
          password: "hunter2",
          search: "?token=s3cret",
        }).href;
      const secrets = NodePath.join(baseDir, "secrets.txt");
      yield* fs.writeFileString(
        secrets,
        [
          `${withSecrets(one.url)} ${firstCode}`,
          `${withSecrets("http://192.168.1.20:3773")} some-code`,
          `ftp://alice:hunter2@files.example/?token=s3cret some-code`,
        ].join("\n"),
      );
      yield* link(secrets).pipe(Effect.flip);
      const redacted = (yield* reports).at(-1) ?? "";
      expect(redacted).toContain(`${new URL(one.url).origin}: already linked as VM 1`);
      expect(redacted).toContain("http://192.168.1.20:3773: unreachable: ");
      expect(redacted).toContain("line 3: unreachable: ");
      expect(redacted).not.toMatch(/alice|hunter2|s3cret/);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(layerCliRuntime, TestConsole.layer))),
);

it.effect("recycle-idle fails clearly when no local server is running", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-recycle-no-server-" });
      const error = yield* runCli([
        "environment",
        "recycle-idle",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "EnvironmentServerNotRunningError" });
    }),
  ).pipe(Effect.provide(Layer.mergeAll(layerCliRuntime, TestConsole.layer))),
);

it.effect(
  "recycle-idle --json runs locally, supports --no-refresh-providers, and --all-linked continues past partial failures",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-recycle-cli-" });
        const { settingsPath, serverRuntimeStatePath } = yield* ServerConfig.deriveServerPaths(
          baseDir,
          undefined,
        );
        yield* fs.makeDirectory(NodePath.dirname(settingsPath), { recursive: true });
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({ linkedEnvironmentsEnabled: true }),
        );

        const peerOk = yield* serveMachine(descriptorOf("environment-peer-ok", "Peer OK"));
        const peerFail = yield* serveMachine(descriptorOf("environment-peer-fail", "Peer Fail"));
        const codeFor = (machine: typeof peerOk) =>
          machine.auth
            .issuePairingCredential({ access: "full-access", purpose: "peer-link" })
            .pipe(Effect.map((pairing) => pairing.credential));

        yield* runCli([
          "environment",
          "link",
          peerOk.url,
          "--pairing-code",
          yield* codeFor(peerOk),
          "--access",
          "full-access",
          "--base-dir",
          baseDir,
        ]);
        yield* runCli([
          "environment",
          "link",
          peerFail.url,
          "--pairing-code",
          yield* codeFor(peerFail),
          "--access",
          "full-access",
          "--base-dir",
          baseDir,
        ]);

        yield* persistServerRuntimeState({
          path: serverRuntimeStatePath,
          state: yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: 3_773,
          }),
        });

        const calls: Array<Record<string, unknown>> = [];
        using _authLayer = vi.spyOn(EnvironmentAuth, "layerRuntime", "get").mockReturnValue(
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            issueMcpClientSession: () =>
              Effect.map(DateTime.now, (expiresAt) => ({
                sessionId: AuthSessionId.make("recycle-test-session"),
                token: "synthetic-token",
                expiresAt,
              })),
            revokeSession: () => Effect.succeed(true),
          }) as typeof EnvironmentAuth.layerRuntime,
        );
        using _mcp = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
          Effect.succeed({
            call: (tool, args) => {
              expect(tool).toBe("t3_environment_recycle_idle_sessions");
              calls.push(args);
              const envId = args.environmentId as string | undefined;
              const refreshProviders = args.refreshProviders !== false;
              if (envId === "environment-peer-fail") {
                return Effect.succeed({
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        _tag: "OrchestratorMcpFailure",
                        code: "capability_denied",
                        message: "Link is not authorized for full-access.",
                      }),
                    },
                  ],
                });
              }
              return Effect.succeed({
                structuredContent: {
                  environmentId: envId ?? "environment-local",
                  label: envId === "environment-peer-ok" ? "Peer OK" : "Local",
                  recycledSessionCount: envId === undefined ? 2 : 1,
                  unloadedThreadCount: 0,
                  skippedBusyCount: envId === undefined ? 1 : 0,
                  skippedPendingRequestCount: 0,
                  skippedBackgroundWorkCount: 0,
                  skippedNonResumableCount: 0,
                  refreshedProviders: refreshProviders,
                },
              });
            },
          }),
        );

        // 1) Local only with --no-refresh-providers --json
        yield* runCli([
          "environment",
          "recycle-idle",
          "--no-refresh-providers",
          "--json",
          "--base-dir",
          baseDir,
        ]);
        const localLines = yield* TestConsole.logLines;
        const localJson = JSON.parse(String(localLines.at(-1)));
        expect(localJson).toEqual({
          results: [
            {
              environmentId: "environment-local",
              label: "Local",
              ok: true,
              recycledSessionCount: 2,
              unloadedThreadCount: 0,
              skippedBusyCount: 1,
              skippedPendingRequestCount: 0,
              skippedBackgroundWorkCount: 0,
              skippedNonResumableCount: 0,
              refreshedProviders: false,
              error: null,
            },
          ],
        });

        // 2) --all-linked --json completes all reachable targets even when one fails, and exits non-zero
        const batchError = yield* runCli([
          "environment",
          "recycle-idle",
          "--all-linked",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(Effect.flip);
        expect(batchError).toMatchObject({
          _tag: "EnvironmentRecycleIdleError",
          failed: 1,
          total: 3,
        });
        const allLines = yield* TestConsole.logLines;
        const allJson = JSON.parse(String(allLines.at(-1))) as {
          readonly results: ReadonlyArray<Record<string, unknown>>;
        };
        expect(allJson.results).toHaveLength(3);
        expect(allJson.results.find((r) => r.environmentId === "environment-local")).toMatchObject({
          ok: true,
          recycledSessionCount: 2,
          refreshedProviders: true,
          error: null,
        });
        expect(
          allJson.results.find((r) => r.environmentId === "environment-peer-ok"),
        ).toMatchObject({
          label: "Peer OK",
          ok: true,
          recycledSessionCount: 1,
          refreshedProviders: true,
          error: null,
        });
        expect(
          allJson.results.find((r) => r.environmentId === "environment-peer-fail"),
        ).toMatchObject({
          label: "Peer Fail",
          ok: false,
          recycledSessionCount: 0,
          refreshedProviders: false,
          error: "Link is not authorized for full-access.",
        });
      }),
    ).pipe(Effect.provide(Layer.mergeAll(layerCliRuntime, TestConsole.layer))),
);
