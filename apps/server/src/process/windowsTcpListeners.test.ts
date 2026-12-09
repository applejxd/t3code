import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import {
  expandRegistryEnvironmentValue,
  formatIpv6ListenerHost,
  parseWin32TcpTables,
  Win32Native,
  type Win32NativeApi,
} from "./win32Native.ts";
import { queryWindowsTcpListeners } from "./windowsTcpListeners.ts";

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

describe("win32Native helpers", () => {
  it("formats IPv6 listener addresses and filters non-local scopes", () => {
    expect(formatIpv6ListenerHost(Buffer.alloc(16, 0))).toBe("::");

    const loopback6 = Buffer.alloc(16, 0);
    loopback6[15] = 1;
    expect(formatIpv6ListenerHost(loopback6)).toBe("::1");

    const v4Mapped = Buffer.alloc(16, 0);
    v4Mapped[10] = 0xff;
    v4Mapped[11] = 0xff;
    v4Mapped[12] = 127;
    v4Mapped[13] = 0;
    v4Mapped[14] = 0;
    v4Mapped[15] = 1;
    expect(formatIpv6ListenerHost(v4Mapped)).toBe("127.0.0.1");

    const linkLocal = Buffer.alloc(16, 0);
    linkLocal[0] = 0xfe;
    linkLocal[1] = 0x80;
    linkLocal[15] = 1;
    expect(formatIpv6ListenerHost(linkLocal)).toBeNull();
  });

  it("parses MIB_TCPTABLE_OWNER_PID and MIB_TCP6TABLE_OWNER_PID binary layouts", () => {
    // 1 IPv4 row: state=2, localAddr=127.0.0.1, localPort=5173 (big-endian), remote=0, pid=4242
    const tcp4 = Buffer.alloc(4 + 24);
    tcp4.writeUInt32LE(1, 0);
    tcp4.writeUInt32LE(2, 4);
    tcp4[8] = 127;
    tcp4[9] = 0;
    tcp4[10] = 0;
    tcp4[11] = 1;
    tcp4.writeUInt16BE(5173, 12);
    tcp4.writeUInt32LE(4242, 24);

    // 2 IPv6 rows: [::1]:3000 (scope 0, pid 9001) and link-local [fe80::1%12]:8080 (scope 12, ignored)
    const tcp6 = Buffer.alloc(4 + 56 * 2);
    tcp6.writeUInt32LE(2, 0);
    tcp6[4 + 15] = 1;
    tcp6.writeUInt32LE(0, 4 + 16);
    tcp6.writeUInt16BE(3000, 4 + 20);
    tcp6.writeUInt32LE(2, 4 + 48);
    tcp6.writeUInt32LE(9001, 4 + 52);

    const second = 4 + 56;
    tcp6[second] = 0xfe;
    tcp6[second + 1] = 0x80;
    tcp6[second + 15] = 1;
    tcp6.writeUInt32LE(12, second + 16);
    tcp6.writeUInt16BE(8080, second + 20);
    tcp6.writeUInt32LE(2, second + 48);
    tcp6.writeUInt32LE(9002, second + 52);

    expect(parseWin32TcpTables(tcp4, tcp6)).toEqual([
      { host: "127.0.0.1", port: 5173, pid: 4242 },
      { host: "::1", port: 3000, pid: 9001 },
    ]);
  });

  it("expands %VAR% tokens while preserving unknown placeholders", () => {
    const vars: Record<string, string> = {
      USERPROFILE: "C:\\Users\\alice",
      SystemRoot: "C:\\Windows",
    };
    expect(
      expandRegistryEnvironmentValue(
        "%SystemRoot%\\System32;%USERPROFILE%\\.local\\bin;%UNKNOWN_TOKEN%\\bin",
        (name) => vars[name],
      ),
    ).toBe("C:\\Windows\\System32;C:\\Users\\alice\\.local\\bin;%UNKNOWN_TOKEN%\\bin");
  });
});

describe("queryWindowsTcpListeners", () => {
  it.effect("uses Win32Native without spawning netstat.exe when available", () =>
    Effect.gen(function* () {
      const spawns: Array<ReadonlyArray<string>> = [];
      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: (input) => {
          spawns.push(input.args);
          return Effect.succeed(makeNetstatOutput(""));
        },
      };
      const mockNative: Win32NativeApi = {
        readTcpListeners: () => [
          { host: "127.0.0.1", port: 5173, pid: 1234 },
          { host: "192.168.1.10", port: 8080, pid: 2222 },
          { host: "::", port: 3000, pid: 3456 },
          { host: "::1", port: 4321, pid: 7890 },
        ],
        readProcessTable: () => null,
        readProcessImageName: () => null,
        readEnvironmentVariables: () => null,
        readFixedDrives: () => null,
      };

      const listeners = yield* queryWindowsTcpListeners(runner, "netstat.exe").pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(Win32Native, Option.some(mockNative)),
      );

      expect(listeners).toEqual([
        { port: 5173, pid: 1234 },
        { port: 3000, pid: 3456 },
        { port: 4321, pid: 7890 },
      ]);
      expect(spawns).toEqual([]);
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
          Effect.provideService(Win32Native, Option.none()),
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
            Effect.provideService(Win32Native, Option.none()),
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
