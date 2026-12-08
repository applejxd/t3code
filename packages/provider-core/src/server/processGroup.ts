import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

const WINDOWS_TREE_KILL_TIMEOUT = Duration.seconds(5);

/** `kill(0)` signals this server's group; `kill(-1)` signals every process the user owns. */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw Object.assign(new Error(`kill ESRCH: not a spawned process group (${pid})`), {
      code: "ESRCH",
    });
  }
  process.kill(-pid, signal);
}

/**
 * Reaps a live Windows process tree via `taskkill /T /F` with a bounded wait.
 * Skips when `hasExited()` is true: `taskkill /T` cannot walk from an already-exited root PID,
 * and Windows aggressively recycles exited PIDs. Returns true unless `taskkill` timed out or failed to spawn.
 */
export const killWindowsProcessTree = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  pid: number,
  hasExited: () => boolean,
): Effect.fn.Return<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || hasExited()) return true;
  const env = yield* HostProcess.Environment;
  return yield* Effect.gen(function* () {
    const taskkill = yield* spawner.spawn(
      ChildProcess.make(windowsSystem32Path(env, "taskkill.exe"), [
        "/PID",
        String(pid),
        "/T",
        "/F",
      ]),
    );
    yield* taskkill.exitCode;
    return true;
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(WINDOWS_TREE_KILL_TIMEOUT),
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
    Effect.map((outcome) => outcome._tag === "Some"),
    Effect.orElseSucceed(() => false),
  );
});
