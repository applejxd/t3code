import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { LSOF_LOCAL_HOST_TOKENS } from "@t3tools/shared/preview";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as ProcessRunner from "../processRunner.ts";

const NETSTAT_TIMEOUT = Duration.seconds(5);
/** `netstat -ano` lists every connection, not just listeners; ~80 bytes per row, sized for ~200k rows. */
const NETSTAT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const NETSTAT_CACHE_TTL_MS = 1_500;
const IPHLPAPI = "t3-tcp-iphlpapi";
const AF_INET = 2;
const AF_INET6 = 23;
const TCP_TABLE_OWNER_PID_LISTENER = 3;
const ERROR_INSUFFICIENT_BUFFER = 122;
const MIB_TCPROW_OWNER_PID_BYTES = 24;
const MIB_TCP6ROW_OWNER_PID_BYTES = 56;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface WindowsTcpListener {
  readonly port: number;
  readonly pid: number | null;
}

const isLocalListenerHost = (host: string): boolean =>
  LSOF_LOCAL_HOST_TOKENS.has(host) || LSOF_LOCAL_HOST_TOKENS.has(`[${host}]`) || host === "::";

/** Lazily loads `ffi-rs` and opens iphlpapi.dll on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "t3/process/windowsTcpListeners/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
        loaded.open({ library: IPHLPAPI, path: "iphlpapi.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

const isLocalIpv4 = (buf: Buffer, offset: number): boolean => {
  const a = buf[offset];
  const b = buf[offset + 1];
  const c = buf[offset + 2];
  const d = buf[offset + 3];
  return (a === 0 && b === 0 && c === 0 && d === 0) || (a === 127 && b === 0 && c === 0 && d === 1);
};

const isLocalIpv6 = (buf: Buffer, offset: number): boolean => {
  for (let i = 0; i < 15; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  const last = buf[offset + 15];
  return last === 0 || last === 1;
};

const readNativeWindowsTcpListeners = (
  loaded: typeof import("ffi-rs"),
): ReadonlyArray<WindowsTcpListener> | null => {
  try {
    const { DataType, load } = loaded;
    const sizeBuf = Buffer.alloc(4);
    const queryTable = (addressFamily: number): Buffer | null => {
      let buf = Buffer.allocUnsafe(4096);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        sizeBuf.writeUInt32LE(buf.length, 0);
        const status = load({
          library: IPHLPAPI,
          funcName: "GetExtendedTcpTable",
          retType: DataType.U32,
          paramsType: [
            DataType.U8Array,
            DataType.U8Array,
            DataType.I32,
            DataType.U32,
            DataType.U32,
            DataType.U32,
          ],
          paramsValue: [buf, sizeBuf, 0, addressFamily, TCP_TABLE_OWNER_PID_LISTENER, 0],
        }) as number;
        if (status === 0) return buf;
        if (status !== ERROR_INSUFFICIENT_BUFFER) return null;
        const needed = sizeBuf.readUInt32LE(0);
        if (needed <= 0 || needed > NETSTAT_MAX_OUTPUT_BYTES) return null;
        buf = Buffer.allocUnsafe(needed);
      }
      return null;
    };

    const listeners: Array<WindowsTcpListener> = [];
    const v4 = queryTable(AF_INET);
    if (v4 === null || v4.length < 4) return null;
    const v4Count = v4.readUInt32LE(0);
    if (4 + v4Count * MIB_TCPROW_OWNER_PID_BYTES > v4.length) return null;
    for (let i = 0; i < v4Count; i += 1) {
      const offset = 4 + i * MIB_TCPROW_OWNER_PID_BYTES;
      if (!isLocalIpv4(v4, offset + 4)) continue;
      const port = v4.readUInt16BE(offset + 8);
      if (port <= 0 || port >= 65536) continue;
      const pid = v4.readUInt32LE(offset + 20);
      listeners.push({ port, pid: pid > 0 ? pid : null });
    }

    const v6 = queryTable(AF_INET6);
    if (v6 === null || v6.length < 4) return null;
    const v6Count = v6.readUInt32LE(0);
    if (4 + v6Count * MIB_TCP6ROW_OWNER_PID_BYTES > v6.length) return null;
    for (let i = 0; i < v6Count; i += 1) {
      const offset = 4 + i * MIB_TCP6ROW_OWNER_PID_BYTES;
      if (!isLocalIpv6(v6, offset)) continue;
      const port = v6.readUInt16BE(offset + 20);
      if (port <= 0 || port >= 65536) continue;
      const pid = v6.readUInt32LE(offset + 52);
      listeners.push({ port, pid: pid > 0 ? pid : null });
    }
    return listeners;
  } catch {
    return null;
  }
};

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
  // A decision that closes or keeps a session reads the listeners again instead of a cached copy.
  options?: { readonly fresh?: boolean },
) {
  if ((yield* HostProcess.Platform) === "win32") {
    const binding = yield* NativeBinding;
    if (binding !== null) {
      const native = readNativeWindowsTcpListeners(binding);
      if (native !== null) return native;
    }
  }

  const state = getNetstatState(processRunner, netstatCommand);
  const nowMillis = yield* Clock.currentTimeMillis;
  if (
    options?.fresh !== true &&
    state.cached !== undefined &&
    state.cached.expiresAtMillis > nowMillis
  ) {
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
