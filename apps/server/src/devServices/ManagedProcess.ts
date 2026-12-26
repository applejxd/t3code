// oxlint-disable effecttsgo/node-builtin-import -- 制御パイプと Windows Job を子プロセスの生存期間に結び付ける。
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { containWaitingWindowsProcess } from "../process/windowsJob.ts";

export class ManagedProcessStartError extends Schema.TaggedError<ManagedProcessStartError>()(
  "ManagedProcessStartError",
  {},
) {}

export class ManagedProcess extends Context.Service<
  ManagedProcess,
  {
    readonly start: (input: {
      readonly cwd: string;
      readonly command: string;
      readonly env: Readonly<Record<string, string>>;
    }) => Effect.Effect<
      { readonly exited: Effect.Effect<void> },
      ManagedProcessStartError,
      Scope.Scope
    >;
  }
>()("t3/devServices/ManagedProcess") {}

export const shellInvocation = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  command: string,
) =>
  platform === "win32"
    ? [
        windowsPowerShellPath(env),
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(command, "utf16le").toString("base64"),
      ]
    : ["/bin/sh", "-c", command];

// Windows では Job への所属が確認されるまで、監督子はコマンドを受け取らない。
export function releaseLaunchGate(
  isWindows: boolean,
  pid: number,
  contain: typeof containWaitingWindowsProcess,
  send: () => void,
) {
  const closeJob = isWindows ? contain(pid) : () => {};
  if (closeJob === undefined) return undefined;
  try {
    send();
    return closeJob;
  } catch (error) {
    closeJob();
    throw error;
  }
}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const entry = (yield* HostProcess.Arguments)[1];
  const start: ManagedProcess["Service"]["start"] = Effect.fn("ManagedProcess.start")(
    function* (input) {
      const hostEnv = yield* HostProcess.Environment;
      const environment = Object.fromEntries(
        Object.entries(hostEnv).filter(
          ([key]) =>
            ![
              "NODE_OPTIONS",
              "ELECTRON_RUN_AS_NODE",
              "T3CODE_THREAD_ID",
              "T3CODE_MCP_SERVER",
              "WATCH_REPORT_DEPENDENCIES",
            ].includes(key.toUpperCase()),
        ),
      );
      const process = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            if (!isExecutable && entry === undefined) throw new Error("No server entrypoint");
            const child = NodeChildProcess.spawn(
              executable,
              isExecutable ? ["__managed-service"] : [entry!, "__managed-service"],
              {
                cwd: input.cwd,
                env: { ...environment, ...input.env, ELECTRON_RUN_AS_NODE: "1" },
                detached: platform !== "win32",
                windowsHide: true,
                stdio: ["pipe", "pipe", "ignore"],
              },
            );
            let finishStart: (spawned: boolean) => void = () => {};
            const ready = new Promise<boolean>((resolve) => {
              finishStart = resolve;
            });
            let closeJob: (() => void) | undefined;
            const stop = () => {
              child.stdin.destroy();
              const close = closeJob;
              closeJob = undefined;
              close?.();
            };
            const exited = new Promise<void>((resolve) => {
              const end = () => {
                finishStart(false);
                stop();
                resolve();
              };
              child.once("exit", end).once("error", end);
            });
            child.stdin.on("error", () => finishStart(false));
            child.stdout.once("data", () => finishStart(true));
            child.once("spawn", () => {
              if (child.stdin.destroyed || child.pid === undefined) return;
              try {
                closeJob = releaseLaunchGate(
                  platform === "win32",
                  child.pid,
                  containWaitingWindowsProcess,
                  () => {
                    child.stdin.write(
                      `${JSON.stringify(shellInvocation(platform, hostEnv, input.command))}\n`,
                    );
                  },
                );
                if (closeJob === undefined) finishStart(false);
              } catch {
                finishStart(false);
              }
            });
            return { ready, exited, stop };
          },
          catch: () => new ManagedProcessStartError(),
        }),
        (child) => Effect.sync(child.stop).pipe(Effect.andThen(Effect.promise(() => child.exited))),
      );
      const started = yield* Effect.promise(() => process.ready).pipe(
        Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(false) }),
      );
      if (!started) return yield* new ManagedProcessStartError();
      const exited = Effect.promise(() => process.exited);
      // 生存の確認であり、HTTP の準備完了や検出ポートの占有を表すものではない。
      if (
        yield* Effect.as(exited, true).pipe(
          Effect.timeoutOrElse({
            duration: "750 millis",
            orElse: () => Effect.succeed(false),
          }),
        )
      ) {
        return yield* new ManagedProcessStartError();
      }
      return { exited };
    },
  );
  return ManagedProcess.of({ start });
});

export const layer = Layer.effect(ManagedProcess, make);
