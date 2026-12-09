import * as NodeModule from "node:module";

import type { ResourceMonitorProcessTableEntry } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export interface Win32TcpListenerRow {
  /** Local IPv4 (`127.0.0.1`, `0.0.0.0`, `192.168.x.x`) or IPv6 (`::1`, `::`) address string. */
  readonly host: string;
  readonly port: number;
  readonly pid: number | null;
}

export interface Win32FixedDrive {
  /** Drive root with trailing backslash, e.g. `C:\`. */
  readonly mount: string;
  readonly label?: string;
}

export interface Win32NativeApi {
  readonly readTcpListeners: () => ReadonlyArray<Win32TcpListenerRow> | null;
  readonly readProcessTable: () => ReadonlyArray<ResourceMonitorProcessTableEntry> | null;
  readonly readProcessImageName: (pid: number) => string | null;
  readonly readEnvironmentVariables: (
    names: ReadonlyArray<string>,
    processEnv: NodeJS.ProcessEnv,
  ) => Partial<Record<string, string>> | null;
  readonly readFixedDrives: () => ReadonlyArray<Win32FixedDrive> | null;
}

const requireForFfi = NodeModule.createRequire(import.meta.url);

const AF_INET = 2;
const AF_INET6 = 23;
const TCP_TABLE_OWNER_PID_LISTENER = 3;
const ERROR_INSUFFICIENT_BUFFER = 122;
const INITIAL_TCP_BUFFER_BYTES = 8 * 1024;
const MAX_TCP_TABLE_ATTEMPTS = 5;
const MIB_TCPROW_OWNER_PID_BYTES = 24;
const MIB_TCP6ROW_OWNER_PID_BYTES = 56;

const TH32CS_SNAPPROCESS = 0x00000002;
const ERROR_NO_MORE_FILES = 18;
const INVALID_HANDLE_VALUE = -1n;
const PROCESSENTRY32W_64_BYTES = 568;
const PROCESSENTRY32W_64_PPID_OFFSET = 32;
const PROCESSENTRY32W_64_EXE_OFFSET = 44;
const MAX_PATH_UTF16_BYTES = 260 * 2;

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const MAX_IMAGE_CHARS = 32_768;

// (HKEY)(LONG)0x80000002 / 0x80000001, sign-extended to 64 bits.
const HKEY_LOCAL_MACHINE = -0x7ffffffen;
const HKEY_CURRENT_USER = -0x7fffffffn;
const KEY_READ = 0x20019;
const KEY_WOW64_64KEY = 0x100;
const REG_SZ = 1;
const REG_EXPAND_SZ = 2;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_MORE_DATA = 234;
const MACHINE_ENV_SUBKEY = String.raw`SYSTEM\CurrentControlSet\Control\Session Manager\Environment`;
const USER_ENV_SUBKEY = "Environment";

const DRIVE_FIXED = 3;
const MAX_VOLUME_LABEL_CHARS = 261;

function decodeNullTerminatedUtf16(buffer: Buffer): string {
  const decoded = buffer.toString("utf16le");
  const nul = decoded.indexOf("\0");
  return nul === -1 ? decoded : decoded.slice(0, nul);
}

export function formatIpv6ListenerHost(addrBytes: Uint8Array): string | null {
  if (addrBytes.length < 16) return null;

  let allZero = true;
  for (let i = 0; i < 16; i += 1) {
    if (addrBytes[i] !== 0) {
      allZero = false;
      break;
    }
  }
  if (allZero) return "::";

  let prefixZero = true;
  for (let i = 0; i < 15; i += 1) {
    if (addrBytes[i] !== 0) {
      prefixZero = false;
      break;
    }
  }
  if (prefixZero && addrBytes[15] === 1) return "::1";

  // IPv4-mapped IPv6 (`::ffff:a.b.c.d`)
  let v4Mapped = true;
  for (let i = 0; i < 10; i += 1) {
    if (addrBytes[i] !== 0) {
      v4Mapped = false;
      break;
    }
  }
  if (v4Mapped && addrBytes[10] === 0xff && addrBytes[11] === 0xff) {
    return `${addrBytes[12]}.${addrBytes[13]}.${addrBytes[14]}.${addrBytes[15]}`;
  }

  return null;
}

function readProcessEnvValue(env: NodeJS.ProcessEnv, targetName: string): string | undefined {
  const direct = env[targetName];
  if (direct !== undefined && direct.length > 0) return direct;
  const upper = targetName.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

export function expandRegistryEnvironmentValue(
  raw: string,
  lookupVariable: (name: string) => string | undefined,
): string {
  return raw.replace(/%([^%]+)%/g, (fullMatch, variableName: string) => {
    const resolved = lookupVariable(variableName);
    return resolved === undefined ? fullMatch : resolved;
  });
}

export function parseWin32TcpTables(
  tcp4: Buffer,
  tcp6: Buffer,
): ReadonlyArray<Win32TcpListenerRow> | null {
  if (tcp4.length < 4 || tcp6.length < 4) return null;

  const listeners: Array<Win32TcpListenerRow> = [];
  const count4 = tcp4.readUInt32LE(0);
  for (let index = 0; index < count4; index += 1) {
    const offset = 4 + index * MIB_TCPROW_OWNER_PID_BYTES;
    if (offset + MIB_TCPROW_OWNER_PID_BYTES > tcp4.length) break;
    const host = `${tcp4[offset + 4]}.${tcp4[offset + 5]}.${tcp4[offset + 6]}.${tcp4[offset + 7]}`;
    const port = tcp4.readUInt16BE(offset + 8);
    const rawPid = tcp4.readUInt32LE(offset + 20);
    if (port > 0 && port < 65_536) {
      listeners.push({ host, port, pid: rawPid > 0 ? rawPid : null });
    }
  }

  const count6 = tcp6.readUInt32LE(0);
  for (let index = 0; index < count6; index += 1) {
    const offset = 4 + index * MIB_TCP6ROW_OWNER_PID_BYTES;
    if (offset + MIB_TCP6ROW_OWNER_PID_BYTES > tcp6.length) break;
    const scopeId = tcp6.readUInt32LE(offset + 16);
    if (scopeId !== 0) continue;
    const host = formatIpv6ListenerHost(tcp6.subarray(offset, offset + 16));
    if (host === null) continue;
    const port = tcp6.readUInt16BE(offset + 20);
    const rawPid = tcp6.readUInt32LE(offset + 52);
    if (port > 0 && port < 65_536) {
      listeners.push({ host, port, pid: rawPid > 0 ? rawPid : null });
    }
  }
  return listeners;
}

let cachedNativeApi: Win32NativeApi | null | undefined;

function getOrLoadWin32NativeApi(): Win32NativeApi | null {
  const runtimePlatform = HostProcess.Platform.defaultValue();
  const runtimeArch = HostProcess.Architecture.defaultValue();
  if (runtimePlatform !== "win32" || (runtimeArch !== "x64" && runtimeArch !== "arm64")) {
    return null;
  }
  if (cachedNativeApi !== undefined) return cachedNativeApi;

  try {
    const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    const kernel32 = "t3-server-kernel32";
    const advapi32 = "t3-server-advapi32";
    const iphlpapi = "t3-server-iphlpapi";
    open({ library: kernel32, path: "kernel32.dll" });
    open({ library: advapi32, path: "advapi32.dll" });
    open({ library: iphlpapi, path: "iphlpapi.dll" });

    const queryTcpFamily = (family: typeof AF_INET | typeof AF_INET6): Buffer | null => {
      const sizeBuf = Buffer.alloc(4);
      sizeBuf.writeUInt32LE(INITIAL_TCP_BUFFER_BYTES, 0);
      let tableBuf = Buffer.alloc(INITIAL_TCP_BUFFER_BYTES);
      for (let attempt = 0; attempt < MAX_TCP_TABLE_ATTEMPTS; attempt += 1) {
        const rc = load({
          library: iphlpapi,
          funcName: "GetExtendedTcpTable",
          retType: DataType.U32,
          paramsType: [
            DataType.U8Array,
            DataType.U8Array,
            DataType.Boolean,
            DataType.U32,
            DataType.I32,
            DataType.U32,
          ],
          paramsValue: [tableBuf, sizeBuf, false, family, TCP_TABLE_OWNER_PID_LISTENER, 0],
        });
        if (rc === 0) return tableBuf.subarray(0, sizeBuf.readUInt32LE(0));
        if (rc !== ERROR_INSUFFICIENT_BUFFER) return null;
        const nextBytes = Math.max(sizeBuf.readUInt32LE(0) + 4096, tableBuf.length * 2);
        tableBuf = Buffer.alloc(nextBytes);
        sizeBuf.writeUInt32LE(tableBuf.length, 0);
      }
      return null;
    };

    const readTcpListeners = (): ReadonlyArray<Win32TcpListenerRow> | null => {
      try {
        const tcp4 = queryTcpFamily(AF_INET);
        const tcp6 = queryTcpFamily(AF_INET6);
        if (tcp4 === null || tcp6 === null) return null;
        return parseWin32TcpTables(tcp4, tcp6);
      } catch {
        return null;
      }
    };

    const readProcessTable = (): ReadonlyArray<ResourceMonitorProcessTableEntry> | null => {
      try {
        const snapshot = load({
          library: kernel32,
          funcName: "CreateToolhelp32Snapshot",
          retType: DataType.BigInt,
          paramsType: [DataType.U32, DataType.U32],
          paramsValue: [TH32CS_SNAPPROCESS, 0],
        }) as bigint;
        if (snapshot === INVALID_HANDLE_VALUE || snapshot === 0n) return null;

        const entry = Buffer.alloc(PROCESSENTRY32W_64_BYTES);
        entry.writeUInt32LE(PROCESSENTRY32W_64_BYTES, 0);
        const processes: Array<ResourceMonitorProcessTableEntry> = [];
        try {
          let ok = load({
            library: kernel32,
            funcName: "Process32FirstW",
            retType: DataType.Boolean,
            paramsType: [DataType.BigInt, DataType.U8Array],
            paramsValue: [snapshot, entry],
          });
          if (!ok) return null;
          while (ok) {
            const pid = entry.readUInt32LE(8);
            const ppid = entry.readUInt32LE(PROCESSENTRY32W_64_PPID_OFFSET);
            const name = decodeNullTerminatedUtf16(
              entry.subarray(
                PROCESSENTRY32W_64_EXE_OFFSET,
                PROCESSENTRY32W_64_EXE_OFFSET + MAX_PATH_UTF16_BYTES,
              ),
            );
            if (pid > 0) {
              processes.push({ pid, ppid, name });
            }
            entry.writeUInt32LE(PROCESSENTRY32W_64_BYTES, 0);
            ok = load({
              library: kernel32,
              funcName: "Process32NextW",
              retType: DataType.Boolean,
              paramsType: [DataType.BigInt, DataType.U8Array],
              paramsValue: [snapshot, entry],
            });
          }
          const lastError = load({
            library: kernel32,
            funcName: "GetLastError",
            retType: DataType.U32,
            paramsType: [],
            paramsValue: [],
          });
          return lastError === ERROR_NO_MORE_FILES && processes.length > 0 ? processes : null;
        } finally {
          load({
            library: kernel32,
            funcName: "CloseHandle",
            retType: DataType.Boolean,
            paramsType: [DataType.BigInt],
            paramsValue: [snapshot],
          });
        }
      } catch {
        return null;
      }
    };

    const readProcessImageName = (pid: number): string | null => {
      try {
        if (!Number.isInteger(pid) || pid <= 0) return null;
        const handle = load({
          library: kernel32,
          funcName: "OpenProcess",
          retType: DataType.BigInt,
          paramsType: [DataType.U32, DataType.Boolean, DataType.U32],
          paramsValue: [PROCESS_QUERY_LIMITED_INFORMATION, false, pid],
        }) as bigint;
        if (handle === 0n) return null;
        try {
          const buffer = Buffer.alloc(MAX_IMAGE_CHARS * 2);
          const chars = Buffer.alloc(4);
          chars.writeUInt32LE(MAX_IMAGE_CHARS, 0);
          const ok = load({
            library: kernel32,
            funcName: "QueryFullProcessImageNameW",
            retType: DataType.Boolean,
            paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U8Array],
            paramsValue: [handle, 0, buffer, chars],
          });
          if (!ok) return null;
          const fullPath = buffer.subarray(0, chars.readUInt32LE(0) * 2).toString("utf16le");
          const baseName = fullPath.slice(
            Math.max(fullPath.lastIndexOf("\\"), fullPath.lastIndexOf("/")) + 1,
          );
          return baseName.replace(/\.exe$/i, "") || null;
        } finally {
          load({
            library: kernel32,
            funcName: "CloseHandle",
            retType: DataType.Boolean,
            paramsType: [DataType.BigInt],
            paramsValue: [handle],
          });
        }
      } catch {
        return null;
      }
    };

    const readRegistryRawString = (
      rootKey: bigint,
      subkey: string,
      valueName: string,
    ):
      | { readonly kind: "ok"; readonly type: number; readonly value: string }
      | { readonly kind: "missing" }
      | { readonly kind: "error" } => {
      const handle = Buffer.alloc(8);
      const rcOpen = load({
        library: advapi32,
        funcName: "RegOpenKeyExW",
        retType: DataType.I32,
        paramsType: [
          DataType.BigInt,
          DataType.WString,
          DataType.U32,
          DataType.U32,
          DataType.U8Array,
        ],
        paramsValue: [rootKey, subkey, 0, KEY_READ | KEY_WOW64_64KEY, handle],
      });
      if (rcOpen === ERROR_FILE_NOT_FOUND) return { kind: "missing" };
      if (rcOpen !== 0) return { kind: "error" };
      const key = handle.readBigInt64LE(0);
      try {
        const typeBuf = Buffer.alloc(4);
        const sizeBuf = Buffer.alloc(4);
        sizeBuf.writeUInt32LE(64 * 1024, 0);
        let dataBuf = Buffer.alloc(64 * 1024);
        let rc = load({
          library: advapi32,
          funcName: "RegQueryValueExW",
          retType: DataType.I32,
          paramsType: [
            DataType.BigInt,
            DataType.WString,
            DataType.BigInt,
            DataType.U8Array,
            DataType.U8Array,
            DataType.U8Array,
          ],
          paramsValue: [key, valueName, 0n, typeBuf, dataBuf, sizeBuf],
        });
        if (rc === ERROR_MORE_DATA) {
          dataBuf = Buffer.alloc(sizeBuf.readUInt32LE(0));
          sizeBuf.writeUInt32LE(dataBuf.length, 0);
          rc = load({
            library: advapi32,
            funcName: "RegQueryValueExW",
            retType: DataType.I32,
            paramsType: [
              DataType.BigInt,
              DataType.WString,
              DataType.BigInt,
              DataType.U8Array,
              DataType.U8Array,
              DataType.U8Array,
            ],
            paramsValue: [key, valueName, 0n, typeBuf, dataBuf, sizeBuf],
          });
        }
        if (rc === ERROR_FILE_NOT_FOUND) return { kind: "missing" };
        if (rc !== 0) return { kind: "error" };
        const valueType = typeBuf.readUInt32LE(0);
        if (valueType !== REG_SZ && valueType !== REG_EXPAND_SZ) return { kind: "missing" };
        const value = decodeNullTerminatedUtf16(dataBuf.subarray(0, sizeBuf.readUInt32LE(0)));
        return { kind: "ok", type: valueType, value };
      } finally {
        load({
          library: advapi32,
          funcName: "RegCloseKey",
          retType: DataType.I32,
          paramsType: [DataType.BigInt],
          paramsValue: [key],
        });
      }
    };

    const readEnvironmentVariables = (
      names: ReadonlyArray<string>,
      processEnv: NodeJS.ProcessEnv,
    ): Partial<Record<string, string>> | null => {
      if (names.length === 0) return {};
      const registryCache = new Map<string, string | undefined>();
      const readExpandedScope = (
        scope: "machine" | "user",
        variableName: string,
      ): string | undefined => {
        const cacheKey = `${scope}:${variableName.toUpperCase()}`;
        if (registryCache.has(cacheKey)) return registryCache.get(cacheKey);
        // Guard against cyclic `%FOO%` self-references in registry values.
        registryCache.set(cacheKey, undefined);
        const raw =
          scope === "machine"
            ? readRegistryRawString(HKEY_LOCAL_MACHINE, MACHINE_ENV_SUBKEY, variableName)
            : readRegistryRawString(HKEY_CURRENT_USER, USER_ENV_SUBKEY, variableName);
        if (raw.kind === "error") {
          throw new Error(`Registry read failed for ${scope}:${variableName}`);
        }
        if (raw.kind === "missing" || raw.value.length === 0) {
          return undefined;
        }
        const resolved =
          raw.type === REG_EXPAND_SZ
            ? expandRegistryEnvironmentValue(raw.value, (refName) => {
                if (scope === "user") {
                  return (
                    readExpandedScope("user", refName) ??
                    readExpandedScope("machine", refName) ??
                    readProcessEnvValue(processEnv, refName)
                  );
                }
                return (
                  readExpandedScope("machine", refName) ?? readProcessEnvValue(processEnv, refName)
                );
              })
            : raw.value;
        const normalized = resolved.length > 0 ? resolved : undefined;
        registryCache.set(cacheKey, normalized);
        return normalized;
      };

      try {
        const output: Partial<Record<string, string>> = {};
        for (const name of names) {
          if (name.toUpperCase() === "PATH") {
            const parts = [
              readExpandedScope("machine", "Path"),
              readExpandedScope("user", "Path"),
            ].filter((part): part is string => Boolean(part && part.length > 0));
            output[name] = parts.join(";");
          } else {
            const first =
              readProcessEnvValue(processEnv, name) ??
              readExpandedScope("user", name) ??
              readExpandedScope("machine", name);
            if (first !== undefined && first.length > 0) output[name] = first;
          }
        }
        return output;
      } catch {
        return null;
      }
    };

    const readFixedDrives = (): ReadonlyArray<Win32FixedDrive> | null => {
      try {
        const mask = load({
          library: kernel32,
          funcName: "GetLogicalDrives",
          retType: DataType.U32,
          paramsType: [],
          paramsValue: [],
        });
        if (mask === 0) return null;
        const drives: Array<Win32FixedDrive> = [];
        const volumeNameBuffer = Buffer.alloc(MAX_VOLUME_LABEL_CHARS * 2);
        for (let bit = 0; bit < 26; bit += 1) {
          if ((mask & (1 << bit)) === 0) continue;
          const mount = `${String.fromCharCode(65 + bit)}:\\`;
          const driveType = load({
            library: kernel32,
            funcName: "GetDriveTypeW",
            retType: DataType.U32,
            paramsType: [DataType.WString],
            paramsValue: [mount],
          });
          if (driveType !== DRIVE_FIXED) continue;
          volumeNameBuffer.fill(0);
          const ready = load({
            library: kernel32,
            funcName: "GetVolumeInformationW",
            retType: DataType.Boolean,
            paramsType: [
              DataType.WString,
              DataType.U8Array,
              DataType.U32,
              DataType.BigInt,
              DataType.BigInt,
              DataType.BigInt,
              DataType.BigInt,
              DataType.U32,
            ],
            paramsValue: [mount, volumeNameBuffer, MAX_VOLUME_LABEL_CHARS, 0n, 0n, 0n, 0n, 0],
          });
          if (!ready) continue;
          const label = decodeNullTerminatedUtf16(volumeNameBuffer).trim();
          drives.push(label.length > 0 ? { mount, label } : { mount });
        }
        return drives;
      } catch {
        return null;
      }
    };

    cachedNativeApi = {
      readTcpListeners,
      readProcessTable,
      readProcessImageName,
      readEnvironmentVariables,
      readFixedDrives,
    };
    return cachedNativeApi;
  } catch (cause) {
    process.stderr.write(
      `[server] Win32 native FFI unavailable; falling back to subprocess probes: ${cause instanceof Error ? cause.message : String(cause)}\n`,
    );
    cachedNativeApi = null;
    return null;
  }
}

/**
 * Optional override/provider for in-process Win32 queries. Defaults to loading `ffi-rs` only when
 * running on a real Windows host (`HostProcess.Platform.defaultValue() === "win32"`),
 * so simulated Windows unit tests on Linux/macOS continue exercising subprocess fallbacks unless
 * they explicitly provide a mock `Win32NativeApi`.
 */
export const Win32Native = Context.Reference<Option.Option<Win32NativeApi>>(
  "t3/process/Win32Native",
  {
    defaultValue: () => Option.fromNullishOr(getOrLoadWin32NativeApi()),
  },
);

export const resolveWin32NativeApi = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "win32") return Option.none<Win32NativeApi>();
  return yield* Win32Native;
});
