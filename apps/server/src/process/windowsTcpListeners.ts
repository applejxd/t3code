import { LSOF_LOCAL_HOST_TOKENS } from "@t3tools/shared/preview";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProcessRunner from "../processRunner.ts";
import { resolveWin32NativeApi, type Win32TcpListenerRow } from "./win32Native.ts";

const NETSTAT_TIMEOUT = Duration.seconds(5);
/** `netstat -ano` lists every connection, not just listeners; ~80 bytes per row, sized for ~200k rows. */
const NETSTAT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const NETSTAT_CACHE_TTL_MS = 1_500;

export interface WindowsTcpListener {
  readonly port: number;
  readonly pid: number | null;
}

const isLocalListenerHost = (host: string): boolean =>
  LSOF_LOCAL_HOST_TOKENS.has(host) || LSOF_LOCAL_HOST_TOKENS.has(`[${host}]`) || host === "::";

const filterLocalWindowsTcpListeners = (
  rows: ReadonlyArray<Win32TcpListenerRow>,
): ReadonlyArray<WindowsTcpListener> =>
  rows.flatMap((row) =>
    isLocalListenerHost(row.host) && Number.isInteger(row.port) && row.port > 0 && row.port < 65_536
      ? [{ port: row.port, pid: row.pid !== null && row.pid > 0 ? row.pid : null }]
      : [],
  );

const parseWindowsTcpListenerLine = (line: string): WindowsTcpListener | null => {
  // Foreign port `:0` identifies a listening TCP socket regardless of Windows locale.
  const fields = line.trim().split(/\s+/);
  if (fields.length < 4 || fields[0]?.toUpperCase() !== "TCP") return null;
  const localEndpoint = fields[1] ?? "";
  const foreignEndpoint = fields[2] ?? "";
  if (!foreignEndpoint.endsWith(":0")) return null;
  const lastColon = localEndpoint.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const host = localEndpoint.slice(0, lastColon);
  if (!isLocalListenerHost(host)) return null;
  const port = Number(localEndpoint.slice(lastColon + 1));
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null;
  const pid = Number(fields.at(-1));
  return { port, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
};

const parseWindowsTcpListeners = (raw: string): ReadonlyArray<WindowsTcpListener> =>
  raw.split(/\r?\n/g).flatMap((line) => {
    const listener = parseWindowsTcpListenerLine(line);
    return listener === null ? [] : [listener];
  });

const exitedWithError = (result: ProcessRunner.ProcessRunOutput): boolean =>
  result.code !== null && result.code !== 0;

interface NetstatRunnerState {
  inFlight?: Deferred.Deferred<
    ReadonlyArray<WindowsTcpListener> | null,
    ProcessRunner.ProcessRunError
  >;
  cached?: {
    readonly listeners: ReadonlyArray<WindowsTcpListener>;
    readonly expiresAtMillis: number;
  };
}

const netstatStateByRunner = new WeakMap<
  ProcessRunner.ProcessRunner["Service"],
  Map<string, NetstatRunnerState>
>();

const getNetstatState = (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  netstatCommand: string,
): NetstatRunnerState => {
  let byCommand = netstatStateByRunner.get(processRunner);
  if (byCommand === undefined) {
    byCommand = new Map();
    netstatStateByRunner.set(processRunner, byCommand);
  }
  let state = byCommand.get(netstatCommand);
  if (state === undefined) {
    state = {};
    byCommand.set(netstatCommand, state);
  }
  return state;
};

const runNetstatUncached = Effect.fn("windowsTcpListeners.netstat")(function* (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  netstatCommand: string,
) {
  const runNetstat = (protocol: "tcp" | "tcpv6") =>
    processRunner.run({
      command: netstatCommand,
      args: ["-ano", "-p", protocol],
      timeout: NETSTAT_TIMEOUT,
      maxOutputBytes: NETSTAT_MAX_OUTPUT_BYTES,
    });
  // Run sequentially (concurrency: 1) when falling back to netstat.exe so Windows endpoint file
  // hooks do not stall two parallel netstat processes at once.
  const [tcp4, tcp6] = yield* Effect.all([runNetstat("tcp"), runNetstat("tcpv6")], {
    concurrency: 1,
  });
  // One failed query leaves a partial snapshot that could hide another process sharing a
  // port across IPv4/IPv6.
  if (exitedWithError(tcp4) || exitedWithError(tcp6)) return null;
  return parseWindowsTcpListeners(`${tcp4.stdout}\n${tcp6.stdout}`);
});

/** Resolves to `null` when either query exits nonzero. */
export const queryWindowsTcpListeners = Effect.fn("windowsTcpListeners.query")(function* (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  netstatCommand: string,
) {
  const nativeApi = yield* resolveWin32NativeApi;
  if (Option.isSome(nativeApi)) {
    const nativeRows = nativeApi.value.readTcpListeners();
    if (nativeRows !== null) {
      return filterLocalWindowsTcpListeners(nativeRows);
    }
  }

  const state = getNetstatState(processRunner, netstatCommand);
  const nowMillis = yield* Clock.currentTimeMillis;
  if (state.cached !== undefined && state.cached.expiresAtMillis > nowMillis) {
    return state.cached.listeners;
  }

  const completion = yield* Effect.uninterruptible(
    Effect.gen(function* () {
      if (state.inFlight !== undefined) return state.inFlight;
      const created = yield* Deferred.make<
        ReadonlyArray<WindowsTcpListener> | null,
        ProcessRunner.ProcessRunError
      >();
      state.inFlight = created;
      // Uninterruptible owner fiber so a cancelled caller does not kill a shared netstat query
      // while other callers are waiting on `created`.
      yield* Effect.uninterruptible(
        runNetstatUncached(processRunner, netstatCommand).pipe(
          Effect.tap((listeners) =>
            listeners === null
              ? Effect.void
              : Clock.currentTimeMillis.pipe(
                  Effect.tap((completedAt) =>
                    Effect.sync(() => {
                      state.cached = {
                        listeners,
                        expiresAtMillis: completedAt + NETSTAT_CACHE_TTL_MS,
                      };
                    }),
                  ),
                ),
          ),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (state.inFlight === created) {
                delete state.inFlight;
              }
            }).pipe(Effect.andThen(Deferred.done(created, exit))),
          ),
        ),
      ).pipe(Effect.forkDetach);
      return created;
    }),
  );

  return yield* Deferred.await(completion);
});
