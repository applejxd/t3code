import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CommandAvailability, WindowsShellEnvironment } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Observe the existing synchronous shell probe without launching the user's login shell.
import * as NodeChildProcess from "node:child_process";
import { assert, vi } from "vite-plus/test";

import { fixPath, refreshWindowsPath } from "./os-jank.ts";
import { Win32Native, type Win32NativeApi } from "./process/win32Native.ts";

vi.mock("node:child_process", { spy: true });

effectIt.effect("hydrates PATH when the desktop handoff is absent", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi
        .spyOn(NodeChildProcess, "execFileSync")
        .mockReturnValue("__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n"),
    ),
    (probe) =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provide(NodeServices.layer),
        );

        assert.equal(probe.mock.calls.length, 1);
        assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
      }),
    (probe) => Effect.sync(() => probe.mockRestore()),
  ),
);

// The inherited PATH already holds the absolute fallback dirs, so each case only
// depends on whether the fixture HOME has ~/.local/bin, not on this host.
effectIt.effect("falls back to existing CLI dirs when probes return no PATH", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cases = [
      {
        localBin: true,
        inherited: (home: string) =>
          `${home}/.nvm/bin:/usr/local/bin:/usr/bin:/opt/homebrew/bin:/usr/bin`,
        probe: "",
        expected: (home: string) =>
          `${home}/.nvm/bin:/usr/local/bin:/usr/bin:/opt/homebrew/bin:${home}/.local/bin`,
      },
      {
        localBin: false,
        inherited: () => "/usr/local/bin:/opt/homebrew/bin:/usr/bin",
        probe: "",
        expected: () => "/usr/local/bin:/opt/homebrew/bin:/usr/bin",
      },
      {
        localBin: true,
        inherited: () => "/usr/bin",
        probe: "__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n",
        expected: () => "/opt/tools/bin:/usr/bin",
      },
    ];

    for (const testCase of cases) {
      const home = yield* fileSystem.makeTempDirectoryScoped();
      if (testCase.localBin) {
        yield* fileSystem.makeDirectory(`${home}/.local/bin`, { recursive: true });
      }
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        SHELL: "/bin/zsh",
        PATH: testCase.inherited(home),
      };

      yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          vi.spyOn(NodeChildProcess, "execFileSync").mockReturnValue(testCase.probe),
        ),
        () =>
          fixPath().pipe(
            Effect.provideService(HostProcess.Platform, "darwin"),
            Effect.provideService(HostProcess.Environment, env),
          ),
        (probe) => Effect.sync(() => probe.mockRestore()),
      );

      assert.equal(env.PATH, testCase.expected(home));
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const timedOut = (file: string) =>
  Object.assign(new Error(`spawnSync ${file} ETIMEDOUT`), { code: "ETIMEDOUT" });

effectIt.effect("waits longer for a login shell that times out at startup", () =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi.spyOn(NodeChildProcess, "execFileSync").mockImplementation((file, _args, options) => {
        // This profile takes 8 seconds while the machine is under load.
        if ((options?.timeout ?? 0) < 8_000) throw timedOut(String(file));
        return "__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n";
      }),
    ),
    () =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };

        yield* fixPath().pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provide(NodeServices.layer),
        );

        assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
      }),
    (probe) => Effect.sync(() => probe.mockRestore()),
  ),
);

effectIt.effect("replaces a Path-spelled Windows PATH instead of adding a second key", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () => Effect.succeed({ PATH: "C:\\Tools" })),
      Effect.provideService(CommandAvailability, () => Effect.succeed(true)),
      Effect.provide(NodeServices.layer),
    );

    assert.deepEqual(env, { PATH: "C:\\Tools;C:\\Windows" });
  }),
);

effectIt.effect("adds a directory an installer wrote to the registry after launch", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Tools;C:\\Windows" };
    const installed = "C:\\Users\\me\\AppData\\Local\\cursor-agent";

    yield* refreshWindowsPath().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () =>
        Effect.succeed({ PATH: `C:\\Windows;${installed}` }),
      ),
    );

    assert.deepEqual(env, { PATH: `C:\\Tools;C:\\Windows;${installed}` });
  }),
);

effectIt.effect.each(["unavailable", "failed"] as const)(
  "falls back to no-profile registry PATH when Win32 FFI is %s",
  (failure) =>
    Effect.gen(function* () {
      using exec = vi
        .spyOn(NodeChildProcess, "execFile")
        .mockImplementation((_file, _args, _options, callback) => {
          callback?.(
            null,
            "__T3CODE_ENV_PATH_START__\nC:\\Program Files\\Tailscale\n__T3CODE_ENV_PATH_END__\n",
            "",
          );
          return new NodeChildProcess.ChildProcess();
        });
      const env: NodeJS.ProcessEnv = { PATH: "C:\\Windows" };
      const brokenNative: Win32NativeApi = {
        readTcpListeners: () => null,
        readProcessTable: () => null,
        readProcessImageName: () => null,
        readFixedDrives: () => null,
        readEnvironmentVariables: () => null,
      };
      yield* fixPath({ shellEnvironmentPrepared: true }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(
          Win32Native,
          failure === "failed" ? Option.some(brokenNative) : Option.none(),
        ),
        Effect.provide(NodeServices.layer),
      );
      assert.deepEqual(env.PATH, "C:\\Program Files\\Tailscale;C:\\Windows");
      assert.lengthOf(exec.mock.calls, 1);
      assert.include(exec.mock.calls[0]?.[1] ?? [], "-NoProfile");
      assert.include(exec.mock.calls[0]?.[2], { windowsHide: true, timeout: 5000 });
    }),
);

effectIt.effect(
  "reads Windows PATH from in-process Win32 registry without spawning PowerShell when default reader is active",
  () =>
    Effect.acquireUseRelease(
      Effect.sync(() => vi.spyOn(NodeChildProcess, "execFile")),
      (execSpy) =>
        Effect.gen(function* () {
          const env: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
          const mockNative: Win32NativeApi = {
            readTcpListeners: () => null,
            readProcessTable: () => null,
            readProcessImageName: () => null,
            readFixedDrives: () => null,
            readEnvironmentVariables: (names) =>
              names.includes("PATH")
                ? { PATH: "C:\\Windows\\System32;C:\\Users\\alice\\.local\\bin" }
                : {},
          };

          const refreshed = yield* refreshWindowsPath().pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, env),
            Effect.provideService(Win32Native, Option.some(mockNative)),
          );

          assert.isTrue(refreshed);
          assert.deepEqual(env, {
            PATH: "C:\\Windows\\System32;C:\\Users\\alice\\.local\\bin",
          });
          assert.equal(execSpy.mock.calls.length, 0);
        }),
      (execSpy) => Effect.sync(() => execSpy.mockRestore()),
    ),
);
