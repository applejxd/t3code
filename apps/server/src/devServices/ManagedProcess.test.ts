import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, vi } from "vite-plus/test";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as ManagedProcess from "./ManagedProcess.ts";

it("delivers the Windows launch only inside an owned job and uses PowerShell's native encoding", () => {
  const calls: string[] = [];
  const close = () => {
    calls.push("close");
  };
  const send = vi.fn(() => {
    calls.push("send");
  });
  expect(ManagedProcess.releaseLaunchGate(true, 8, () => undefined, send)).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
  const stop = ManagedProcess.releaseLaunchGate(
    true,
    8,
    (pid) => {
      calls.push(`assign:${pid}`);
      return close;
    },
    send,
  );
  stop?.();
  expect(calls).toEqual(["assign:8", "send", "close"]);
  expect(() =>
    ManagedProcess.releaseLaunchGate(
      true,
      8,
      () => close,
      () => {
        throw new Error("pipe closed");
      },
    ),
  ).toThrow("pipe closed");
  expect(calls.at(-1)).toBe("close");
  const command = 'Write-Output "日本語"; npm.cmd run dev';
  const [executable, ...args] = ManagedProcess.shellInvocation(
    "win32",
    { SystemRoot: "C:\\Windows" },
    command,
  );
  expect(executable).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
  expect(Buffer.from(args[3]!, "base64").toString("utf16le")).toBe(command);
});

it.live(
  "starts a native service, joins it on scope close, and rejects a command that already exited",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      yield* Effect.gen(function* () {
        const backend = yield* ManagedProcess.ManagedProcess;
        const platform = yield* HostProcess.Platform;
        const executable = yield* HostProcess.ExecutablePath;
        const script =
          "if (process.env.ELECTRON_RUN_AS_NODE) process.exit(7); setInterval(() => {}, 60_000)";
        const command =
          platform === "win32"
            ? `& '${executable.replaceAll("'", "''")}' -e '${script}'`
            : `'${executable.replaceAll("'", "'\\''")}' -e '${script}'`;
        const scope = yield* Scope.fork(yield* Scope.Scope);
        const service = yield* backend
          .start({ cwd: import.meta.dirname, command, env: {} })
          .pipe(Scope.provide(scope));
        yield* Scope.close(scope, Exit.void);
        yield* service.exited;
        const failed = yield* backend
          .start({ cwd: import.meta.dirname, command: "exit 7", env: {} })
          .pipe(Effect.scoped, Effect.flip);
        expect(failed._tag).toBe("ManagedProcessStartError");
      }).pipe(
        Effect.scoped,
        Effect.provide(ManagedProcess.layer),
        Effect.provideService(HostProcess.Arguments, [
          "node",
          path.resolve(import.meta.dirname, "../bin.ts"),
        ]),
        Effect.provideService(HostProcess.IsExecutable, false),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
