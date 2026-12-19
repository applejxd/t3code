import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as FfiRs from "ffi-rs";

import * as ProcessRunner from "../processRunner.ts";
import { NativeBinding, queryWindowsTcpListeners } from "./windowsTcpListeners.ts";

const makeNetstatOutput = (
  stdout: string,
  code: number | null = 0,
): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: code === null ? null : ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

describe("queryWindowsTcpListeners", () => {
  it.effect("uses both native address families without launching netstat", () =>
    Effect.gen(function* () {
      function load<
        T extends FfiRs.FieldType,
        E = undefined,
        R extends boolean | undefined = undefined,
      >(call: FfiRs.FFIParams<T, E, R>): ReturnType<typeof FfiRs.load<T, E, R>>;
      function load(call: FfiRs.FFIParams<FfiRs.FieldType, unknown, boolean | undefined>) {
        const [buffer, , , family] = call.paramsValue;
        if (!Buffer.isBuffer(buffer)) return 1;
        buffer.fill(0);
        buffer.writeUInt32LE(1, 0);
        if (family === 2) {
          buffer[8] = 127;
          buffer[11] = 1;
          buffer.writeUInt16BE(5173, 12);
          buffer.writeUInt32LE(1001, 24);
        } else {
          buffer[19] = 1;
          buffer.writeUInt16BE(3000, 24);
          buffer.writeUInt32LE(2002, 56);
        }
        return 0;
      }
      const result = yield* queryWindowsTcpListeners(
        { run: () => Effect.die("native listeners must not spawn netstat") },
        "netstat.exe",
      ).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(NativeBinding, { ...FfiRs, load }),
      );
      expect(result).toEqual([
        { port: 5173, pid: 1001 },
        { port: 3000, pid: 2002 },
      ]);
    }),
  );
  it.effect(
    "coalesces concurrent netstat fallbacks (single-flight), runs IPv4/IPv6 sequentially, and caches briefly",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        let activeSpawns = 0;
        let peakConcurrentSpawns = 0;
        let totalSpawns = 0;

        const runner: ProcessRunner.ProcessRunner["Service"] = {
          run: (input) =>
            Effect.gen(function* () {
              totalSpawns += 1;
              activeSpawns += 1;
              peakConcurrentSpawns = Math.max(peakConcurrentSpawns, activeSpawns);
              return yield* Deferred.await(gate).pipe(
                Effect.as(
                  makeNetstatOutput(
                    input.args.includes("tcpv6")
                      ? "  TCP    [::1]:3000    [::]:0    LISTENING    2002\r\n"
                      : "  TCP    127.0.0.1:5173    0.0.0.0:0    LISTENING    1001\r\n",
                  ),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    activeSpawns -= 1;
                  }),
                ),
              );
            }),
        };

        const runQuery = queryWindowsTcpListeners(runner, "netstat.exe").pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(NativeBinding, null),
        );

        const cancelledCaller = yield* Effect.forkChild(runQuery, { startImmediately: true });
        const joinedCallers = yield* Effect.forkChild(
          Effect.all([runQuery, runQuery, runQuery], { concurrency: "unbounded" }),
          { startImmediately: true },
        );

        // Interrupting one caller must not abort the shared netstat owner fiber.
        yield* Fiber.interrupt(cancelledCaller);
        yield* Deferred.succeed(gate, undefined);

        const results = yield* Fiber.join(joinedCallers);
        expect(results).toHaveLength(3);
        expect(results[0]).toEqual([
          { port: 5173, pid: 1001 },
          { port: 3000, pid: 2002 },
        ]);
        expect(peakConcurrentSpawns).toBe(1);
        expect(totalSpawns).toBe(2);

        // Cached within TTL
        const cached = yield* runQuery;
        expect(cached).toEqual(results[0]);
        expect(totalSpawns).toBe(2);

        // Re-runs after TTL expiry
        yield* TestClock.adjust("2 seconds");
        yield* runQuery;
        expect(totalSpawns).toBe(4);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "enforces ProcessRunner's 5s timeout inside the uninterruptible single-flight owner when netstat hangs",
    () =>
      Effect.gen(function* () {
        let finalized = 0;
        const hungSpawner = ChildProcessSpawner.make(() =>
          Effect.acquireRelease(
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(4444),
                stdout: Stream.never,
                stderr: Stream.empty,
                all: Stream.never,
                exitCode: Effect.never,
                exitStatus: Effect.never,
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
            () =>
              Effect.sync(() => {
                finalized += 1;
              }),
          ),
        );
        const runner = yield* ProcessRunner.ProcessRunner.pipe(
          Effect.provide(
            ProcessRunner.layer.pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, hungSpawner)),
              Layer.provide(Layer.succeed(SpawnExecutableResolution, (cmd) => cmd)),
            ),
          ),
        );

        const fiber = yield* Effect.forkChild(
          queryWindowsTcpListeners(runner, "netstat.exe").pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(NativeBinding, null),
            Effect.flip,
          ),
          { startImmediately: true },
        );

        yield* TestClock.adjust("6 seconds");
        const error = yield* Fiber.join(fiber);
        expect(error._tag).toBe("ProcessTimeoutError");
        expect(finalized).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
