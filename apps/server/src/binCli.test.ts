import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_MANAGED_POLICY } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsShellEnvironment } from "@t3tools/shared/shell";
import * as ConfigProvider from "effect/ConfigProvider";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import type * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";

import { makeCli, runCliWith } from "./binCli.ts";
import { PosixShellProbe } from "./os-jank.ts";

const CliTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

it.live.each([
  { platform: "win32", mode: "desktop" },
  { platform: "linux", mode: "desktop" },
  { platform: "win32", mode: "web" },
  { platform: "linux", mode: "web" },
] as const)(
  "fails closed when policy refuses startup on $platform in $mode mode",
  ({ platform, mode }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const policyPath = path.join(home, "policy.json");
      yield* fs.writeFileString(
        policyPath,
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example",
          limits: { clients: ["local-browser"] },
        }),
      );
      const net = yield* NetService.NetService;
      const refused = yield* runCliWith(
        ["serve", "--mode", mode, "--host", "127.0.0.1", "--port", "3773", "--base-dir", home],
        { version: "0.0.0" },
      ).pipe(
        Effect.provideService(NetService.NetService, {
          ...net,
          canListenOnHost: () => Effect.succeed(false),
        }),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Environment, { HOME: home }),
        Effect.provideService(PosixShellProbe, () => Effect.succeed("")),
        Effect.provideService(WindowsShellEnvironment, () => Effect.succeed({})),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
          ),
        ),
        Effect.flip,
      );
      assert.include(
        refused.message,
        mode === "desktop"
          ? "Example's policy does not allow the desktop app"
          : "if another app holds that port, the server would take over its Tailscale Serve routes",
      );
      assert.strictEqual(
        Runtime.getErrorExitCode(refused),
        platform === "win32" ? SERVER_EXIT_CODE_MANAGED_POLICY : 1,
      );
    }).pipe(Effect.provide(CliTestLayer), Effect.scoped),
);

it.effect("root help stubs describe each subcommand like the subcommand itself", () =>
  Effect.gen(function* () {
    const describe = (cli: Command.Command.Any) =>
      cli.subcommands
        .flatMap((group) => group.commands)
        .map(({ name, description, shortDescription }) => ({
          name,
          description,
          shortDescription,
        }));
    const stubs = describe(yield* makeCli({ args: [], cloudEnabled: true }));
    const loaded = describe(yield* makeCli({ cloudEnabled: true }));
    assert.deepStrictEqual(stubs, loaded);
  }),
);

it.effect("makeCli eagerly loads real subcommands for --wizard=true", () =>
  Effect.gen(function* () {
    const cli = yield* makeCli({ args: ["--wizard=true"] });
    const serviceSubcommand = cli.subcommands
      .flatMap((group) => group.commands)
      .find((command) => command.name === "service");
    assert.isDefined(serviceSubcommand);
    const nestedNames = serviceSubcommand.subcommands.flatMap((group) =>
      group.commands.map((command) => command.name),
    );
    assert.include(nestedNames, "status");
    assert.include(nestedNames, "install");
  }),
);

it.effect("runCliWith renders full subcommand help for `t3 --help true service`", () =>
  Effect.gen(function* () {
    yield* runCliWith(["--help", "true", "service"], { version: "0.0.0" });
    const output = (yield* TestConsole.logLines).map(String).join("\n");

    assert.include(output, "t3 service");
    assert.include(output, "install");
    assert.include(output, "status");
  }).pipe(Effect.provide(Layer.merge(CliTestLayer, Layer.fresh(TestConsole.layer)))),
);
