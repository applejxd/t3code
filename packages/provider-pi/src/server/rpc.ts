// oxlint-disable effecttsgo/node-builtin-import -- Windows Pi binary resolution stats native paths directly before Effect spawner setup.
// Pi frames are LF-delimited with trailing CR stripped; readline also splits U+2028/U+2029 and corrupts them.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsSpawnHint } from "@t3tools/shared/processAdmission";
import { resolveSpawnCommand, SpawnExecutableResolution } from "@t3tools/shared/shell";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@t3tools/shared/toolOutput";

import {
  killWindowsProcessTree,
  signalProcessGroup,
} from "@t3tools/provider-core/server/processGroup";

export const PiStartupDiagnosisCode = Schema.Literals([
  "mise_untrusted",
  "mise_missing_tool_version",
  "permission_denied",
  "command_not_found",
  "node_exec_failed",
]);
export type PiStartupDiagnosisCode = typeof PiStartupDiagnosisCode.Type;

const PI_STARTUP_DIAGNOSIS_MESSAGES: Record<PiStartupDiagnosisCode, string> = {
  mise_untrusted:
    "Pi could not start because `mise` blocked untrusted configuration in this folder. Review the folder's `mise` config and run `mise trust` if you trust it, or configure T3 Code to use a direct `pi` binary path instead of a `mise` shim.",
  mise_missing_tool_version:
    "Pi could not start because `mise` has no active version configured for this shim in this folder. Set a `mise` version for `pi` or configure T3 Code to use a direct `pi` binary path.",
  permission_denied:
    "Pi could not start because execution or folder access was denied (permission denied). Check executable permissions for `pi` and OS folder access permissions, then retry.",
  command_not_found:
    "Pi could not start because the `pi` executable or its runtime could not be found on PATH. Check your Pi installation and binary path in T3 Code settings.",
  node_exec_failed:
    "Pi could not start because its Node.js runtime or installation appears broken or incompatible. Verify your Node.js version and reinstall Pi, then retry.",
};

export class PiStartupExitError extends Schema.TaggedError<PiStartupExitError>()(
  "PiStartupExitError",
  {
    exitCode: Schema.Int,
    diagnosis: PiStartupDiagnosisCode,
  },
) {
  override get message(): string {
    return PI_STARTUP_DIAGNOSIS_MESSAGES[this.diagnosis];
  }
}

export class PiRpcError extends Schema.TaggedError<PiRpcError>()("PiRpcError", {
  operation: Schema.String,
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Pi RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
  }
}

export class PiRpcTimeoutError extends Schema.TaggedError<PiRpcTimeoutError>()(
  "PiRpcTimeoutError",
  {
    operation: Schema.String,
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
) {
  override get message(): string {
    return `Pi RPC ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export type PiRpcRecord = Record<string, unknown>;

export function piRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function piRecordString(input: unknown, key: string): string | undefined {
  const value = piRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function piRecordNumber(input: unknown, key: string): number | undefined {
  const value = piRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

// Pi provider names and model ids may both contain "/", so a slug only splits
// reliably through the `{provider, id}` pairs `get_available_models` reported.
export function findReportedPiModel(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | undefined {
  if (!Array.isArray(reportedModels)) return undefined;
  for (const model of reportedModels) {
    const provider = piRecordString(model, "provider");
    const modelId = piRecordString(model, "id");
    if (provider !== undefined && modelId !== undefined && `${provider}/${modelId}` === slug)
      return { provider, modelId };
  }
  return undefined;
}

export function resolvePiModelSlug(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | null {
  const reported = findReportedPiModel(slug, reportedModels);
  if (reported !== undefined) return reported;
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return null;
  return { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

export interface PiRpcSpawnOptions {
  readonly probe?: "short-fg" | "short-bg";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  /** Puts the running Pi in its agent scope, where the platform can only do that after spawn. */
  readonly hold?: ((pid: number) => Effect.Effect<void>) | undefined;
}

export interface PiRpcConnection {
  readonly send: (record: PiRpcRecord) => Effect.Effect<void, PiRpcError>;
  readonly request: (
    record: PiRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, PiRpcError | PiRpcTimeoutError>;
  readonly events: Queue.Queue<PiRpcRecord, PiRpcError>;
  readonly exited: Effect.Effect<number, PiRpcError>;
  readonly terminate: Effect.Effect<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);
const POST_EXIT_STDOUT_DRAIN_GRACE = Duration.millis(500);
const WINDOWS_BATCH_SHIM_EXTENSIONS: ReadonlySet<string> = new Set([".cmd", ".bat"]);

const yieldPastIoPoll = Effect.callback<void>((resume) => {
  const handle = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(handle));
});

export type PiExecutableFileCheck = (filePath: string) => boolean | Promise<boolean>;

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    return (await NodeFS.promises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export const PiExecutableFileCheck = Context.Reference<PiExecutableFileCheck>(
  "@t3tools/provider-pi/server/PiExecutableFileCheck",
  { defaultValue: () => isExistingFile },
);

function readEnvLocalAppData(env: NodeJS.ProcessEnv): string | undefined {
  const direct = env.LOCALAPPDATA?.trim();
  if (direct) return direct;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === "LOCALAPPDATA" && value?.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * For default `"pi"` settings on Windows, prefer `%LOCALAPPDATA%\Programs\pi\current\pi.exe`
 * when PATH only resolves a `.cmd`/`.bat` shim (or nothing), avoiding `cmd.exe` wrapper chains.
 */
export const resolvePiExecutableCommand = Effect.fnUntraced(function* (
  binaryPath: string | undefined,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string> {
  const configured = binaryPath?.trim() || "pi";
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32" || configured.toLowerCase() !== "pi") {
    return configured;
  }
  const hostEnv = yield* HostProcess.Environment;
  const effectiveEnv = environment ?? hostEnv;
  const localAppData = readEnvLocalAppData(effectiveEnv) ?? readEnvLocalAppData(hostEnv);
  if (!localAppData) return configured;

  const nativeCandidate = NodePath.win32.join(localAppData, "Programs", "pi", "current", "pi.exe");
  const isFile = yield* PiExecutableFileCheck;
  if (!(yield* Effect.promise(async () => isFile(nativeCandidate)))) return configured;

  const resolveExecutable = yield* SpawnExecutableResolution;
  const pathResolved = yield* Effect.promise(async () =>
    resolveExecutable(configured, platform, effectiveEnv),
  );
  if (
    pathResolved !== undefined &&
    !WINDOWS_BATCH_SHIM_EXTENSIONS.has(NodePath.win32.extname(pathResolved).toLowerCase())
  ) {
    return pathResolved;
  }
  return nativeCandidate;
});

interface PendingPiRequest {
  readonly operation: string;
  readonly deferred: Deferred.Deferred<unknown, PiRpcError>;
}

// MCP duplicates images in model content and CallToolResult; budget both plus bounded overhead.
const MAX_PI_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

const DROPPED_RECORD_HEAD_CHARS = 256;

interface DroppedPiRecord {
  readonly length: number;
  readonly head: string;
}

function makeJsonlFramer() {
  let buffer = "";
  let dropping = false;
  return (chunk: string) => {
    const lines: string[] = [];
    const dropped: DroppedPiRecord[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > MAX_PI_RECORD_CHARS) {
          const head =
            buffer.slice(0, DROPPED_RECORD_HEAD_CHARS) +
            chunk.slice(start, start + Math.max(0, DROPPED_RECORD_HEAD_CHARS - buffer.length));
          dropped.push({ length: buffer.length + end - start, head });
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return { lines, dropped };
  };
}

// Pi serializes responses as `{ id, type: "response", ... }`, so the id survives in a dropped record's head.
const DROPPED_RESPONSE_ID = /^\{"id":"([^"\\]*)","type":"response"/;

function droppedResponseId(record: DroppedPiRecord): string | undefined {
  return DROPPED_RESPONSE_ID.exec(record.head)?.[1];
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

const PI_ERROR_DETAIL_MAX_CHARS = 200;

function summarizePiError(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (text === undefined) return "unknown error";
  return text.length > PI_ERROR_DETAIL_MAX_CHARS
    ? `${text.slice(0, PI_ERROR_DETAIL_MAX_CHARS)}…`
    : text;
}

export const MAX_PI_STARTUP_STDERR_CHARS = 4 * 1024;

// Strip ANSI escape sequences and control characters before matching static startup patterns.
const ANSI_ESCAPE_PATTERN =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/gu;

function sanitizeStartupStderr(raw: string): string {
  const stripped = raw.replace(ANSI_ESCAPE_PATTERN, "").replace(/\r\n?/gu, "\n");
  let result = "";
  for (let index = 0; index < stripped.length; index++) {
    const code = stripped.charCodeAt(index);
    if (
      code === 0x09 ||
      code === 0x0a ||
      (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))
    ) {
      result += stripped[index];
    } else {
      result += " ";
    }
  }
  return result;
}

const PI_STARTUP_STDERR_PATTERNS: ReadonlyArray<{
  readonly code: PiStartupDiagnosisCode;
  readonly pattern: RegExp;
}> = [
  {
    code: "mise_untrusted",
    pattern: /\bmise\b[^\n]*\bconfig files?\s+in\b[^\n]*\b(?:is|are)\s+not\s+trusted\b/iu,
  },
  {
    code: "mise_missing_tool_version",
    pattern: /\bmise\b[^\n]*\bno version is set for shim\b/iu,
  },
  {
    code: "permission_denied",
    pattern: /\b(?:EACCES|EPERM)\b|\bpermission denied\b|\boperation not permitted\b/iu,
  },
  {
    code: "node_exec_failed",
    pattern:
      /\bbad interpreter\b|\b(?:Cannot find module|ERR_MODULE_NOT_FOUND)\b|\bExec format error\b/iu,
  },
  {
    code: "command_not_found",
    pattern:
      /\bcommand not found\b|:\s*not found\s*$|\bis not recognized as an internal or external command\b|(?:^|\n)\s*(?:\/[^\s:]*\/)?env:\s*['"`]?[^:\n]+['"`]?:\s*No such file or directory\b|\bspawn\b[^\n]*\bENOENT\b/imu,
  },
];

export function diagnosePiStartupStderr(
  rawStderr: string,
  exitCode: number | undefined,
): PiStartupExitError | undefined {
  if (exitCode === undefined || !Number.isSafeInteger(exitCode) || exitCode === 0) {
    return undefined;
  }
  const bounded =
    rawStderr.length > MAX_PI_STARTUP_STDERR_CHARS
      ? rawStderr.slice(0, MAX_PI_STARTUP_STDERR_CHARS)
      : rawStderr;
  const sanitized = sanitizeStartupStderr(bounded);
  for (const entry of PI_STARTUP_STDERR_PATTERNS) {
    if (entry.pattern.test(sanitized)) {
      return new PiStartupExitError({ exitCode, diagnosis: entry.code });
    }
  }
  return undefined;
}

// Pi 0.84+ may exit 1 during import without any protocol output.
function describePiStdoutClosure(exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "pi process closed stdout";
  }
  return `pi process exited with code ${exitCode}`;
}

function parsePiRecord(line: string): PiRpcRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `hasExited` is consulted before each signal. Once the original child is
 * gone its pid/pgid can be recycled by the OS, so escalating blindly could
 * deliver SIGKILL to an unrelated process.
 */
const terminatePiProcess = Effect.fn("PiRpc.terminatePiProcess")(function* (
  kill: (signal: NodeJS.Signals) => boolean,
  hasExited: () => boolean,
  groupGone: () => boolean,
) {
  if (hasExited()) return;
  if (!kill("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
  );
  if (hasExited()) return;
  kill("SIGKILL");
});

export const makePiRpcConnection = Effect.fnUntraced(function* (options: PiRpcSpawnOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;

  const resolvedBinary = yield* resolvePiExecutableCommand(options.command, options.env);
  const spawnCommand = yield* resolveSpawnCommand(resolvedBinary, [...options.args], {
    env: options.env,
    bypassNpmShim: true,
  }).pipe(Effect.mapError((cause) => new PiRpcError({ operation: "spawn", cause })));
  let childExited = false;
  let diagnosingStdoutClose = false;
  let windowsTreeTerminated = false;
  let lastStdoutActivityMs = 0;
  let stdoutActivitySeq = 0;
  let spawnedPid = 0;
  const wallClock = Clock.Clock.defaultValue();
  const wallTimeMillis = Clock.currentTimeMillis.pipe(
    Effect.provideService(Clock.Clock, wallClock),
  );

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(spawnedPid, signal);
      } else {
        signalProcessGroup(spawnedPid, signal);
      }
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(spawnedPid, 0);
      else signalProcessGroup(spawnedPid, 0);
      return false;
    } catch {
      return true;
    }
  };

  // EPERM means a group member is still alive, so only ESRCH ends the SIGTERM grace early.
  const processGroupGone = (): boolean => {
    try {
      signalProcessGroup(spawnedPid, 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  // Windows process.kill leaves extension children and pipes alive; taskkill /T reaps the live
  // tree while `hasExited` guards against signalling a recycled PID after exit.
  const terminateWindowsTree = Effect.gen(function* () {
    if (windowsTreeTerminated || spawnedPid <= 0) return;
    windowsTreeTerminated = true;
    const completed = yield* killWindowsProcessTree(spawner, spawnedPid, hasExited);
    if (!completed) {
      windowsTreeTerminated = false;
    }
  });

  const terminateProcess = Effect.suspend(() =>
    spawnedPid <= 0
      ? Effect.void
      : platform === "win32"
        ? terminateWindowsTree
        : terminatePiProcess(killProcessGroup, hasExited, processGroupGone),
  );

  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        windowsHide: true,
        // On stdin EOF Pi quits without its SIGTERM handler, so the later SIGTERM kills it mid-cleanup.
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(
      Effect.provideService(WindowsSpawnHint, { kind: options.probe ?? "live-session" }),
      Effect.mapError((cause) => new PiRpcError({ operation: "spawn", cause })),
      // Register teardown right after spawn so LIFO runs bounded teardown ahead of Effect's kill.
      Effect.tap((handle) =>
        Effect.sync(() => {
          spawnedPid = Number(handle.pid);
        }).pipe(
          Effect.andThen(
            Scope.addFinalizer(scope, terminateProcess.pipe(Effect.ignore, Effect.uninterruptible)),
          ),
        ),
      ),
    );
  if (options.hold !== undefined) yield* options.hold(Number(child.pid));

  const pendingRequests = new Map<string, PendingPiRequest>();
  const events = yield* Queue.unbounded<PiRpcRecord, PiRpcError>();
  const outgoing = yield* Queue.unbounded<Uint8Array, PiRpcError>();
  const transportDown = yield* Deferred.make<never, PiRpcError>();
  const exitDeferred = yield* Deferred.make<number, PiRpcError>();
  const stderrClosed = yield* Deferred.make<void>();
  let nextRequestId = 0;
  let receivedValidRecord = false;
  let startupStderrBuffer: string | null = "";

  const failTransport = Effect.fn("PiRpc.failTransport")(function* (error: PiRpcError) {
    const claimed = yield* Deferred.fail(transportDown, error);
    if (!claimed) return;
    for (const [key, pending] of pendingRequests) {
      pendingRequests.delete(key);
      yield* Deferred.fail(pending.deferred, error);
    }
    yield* Queue.fail(outgoing, error);
    yield* Queue.fail(events, error);
  });

  // Reported before LF arrives so the request fails now instead of waiting out its timeout.
  const routeDroppedRecords = Effect.fnUntraced(function* (
    dropped: ReadonlyArray<DroppedPiRecord>,
  ) {
    for (const record of dropped) {
      yield* Effect.logWarning("Dropping oversized pi stdout record.", {
        recordLength: record.length,
        maxRecordLength: MAX_PI_RECORD_CHARS,
      });
      const id = droppedResponseId(record);
      const pending = id === undefined ? undefined : pendingRequests.get(id);
      if (id === undefined || pending === undefined) continue;
      pendingRequests.delete(id);
      yield* Deferred.fail(
        pending.deferred,
        new PiRpcError({
          operation: pending.operation,
          detail: `response is larger than the ${MAX_PI_RECORD_CHARS}-character limit`,
        }),
      );
    }
  });

  const routeRecord =
    /* Protocol records and writes include streaming deltas; avoid a span per record. */
    Effect.fnUntraced(function* (record: PiRpcRecord) {
      if (record["type"] === "response" && typeof record["id"] === "string") {
        const pending = pendingRequests.get(record["id"]);
        if (pending !== undefined) {
          pendingRequests.delete(record["id"]);
          if (record["success"] === true) {
            yield* Deferred.succeed(pending.deferred, record["data"]);
          } else {
            yield* Deferred.fail(
              pending.deferred,
              new PiRpcError({
                operation: String(record["command"] ?? "request"),
                detail: summarizePiError(record["error"]),
                ...(record["error"] === undefined ? {} : { cause: record["error"] }),
              }),
            );
          }
          return;
        }
      }
      yield* Queue.offer(events, record);
    });

  const reportProcessClosure = Effect.fnUntraced(function* (knownExitCode?: number) {
    if (diagnosingStdoutClose || Deferred.isDoneUnsafe(transportDown)) return;
    // Claim stdout-close diagnosis before waiting so broken stdin cannot replace the exit error.
    diagnosingStdoutClose = true;
    let exitCode: number | undefined;
    if (knownExitCode !== undefined) {
      exitCode = knownExitCode;
    } else {
      const polled = yield* Deferred.poll(exitDeferred);
      const maybeExitCode = Option.isSome(polled)
        ? yield* polled.value.pipe(
            Effect.asSome,
            Effect.orElseSucceed(() => Option.none<number>()),
          )
        : yield* Deferred.await(exitDeferred).pipe(
            Effect.timeoutOption(Duration.millis(250)),
            // Stdout-close waits need wall time; TestClock would strand Stop-with-restart without an exit.
            Effect.provideService(Clock.Clock, wallClock),
            Effect.orElseSucceed(() => Option.none<number>()),
          );
      exitCode = Option.isSome(maybeExitCode) ? maybeExitCode.value : undefined;
    }
    let startupExit: PiStartupExitError | undefined;
    if (
      !receivedValidRecord &&
      exitCode !== undefined &&
      Number.isSafeInteger(exitCode) &&
      exitCode !== 0
    ) {
      yield* Deferred.await(stderrClosed).pipe(
        Effect.timeoutOption(Duration.millis(250)),
        Effect.provideService(Clock.Clock, wallClock),
      );
      const capturedStderr = startupStderrBuffer ?? "";
      startupStderrBuffer = null;
      startupExit = diagnosePiStartupStderr(capturedStderr, exitCode);
      if (startupExit !== undefined) {
        yield* Effect.logWarning("Pi process exited before RPC started.", {
          exitCode,
          diagnosis: startupExit.diagnosis,
        });
      }
    } else {
      startupStderrBuffer = null;
    }
    return yield* failTransport(
      new PiRpcError({
        operation: "read",
        detail:
          startupExit === undefined
            ? describePiStdoutClosure(exitCode)
            : `${describePiStdoutClosure(exitCode)}: ${startupExit.message}`,
        ...(startupExit === undefined ? {} : { cause: startupExit }),
      }),
    );
  });

  // Watch exit before reading stdout so immediate crashes populate exitDeferred for diagnosis.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Deferred.fail(exitDeferred, new PiRpcError({ operation: "exit", cause })),
      // The enclosing connection setup owns the span for this background watcher.
      onSuccess: Effect.fnUntraced(function* (code) {
        const numericCode = Number(code);
        childExited = true;
        yield* Deferred.succeed(exitDeferred, numericCode);
        if (platform !== "win32") return;
        // On Windows, if a wrapper (`cmd.exe`) exits while an orphaned grandchild holds stdout
        // open, wait for quiet drain across I/O poll turns before failing pending RPC requests.
        const exitAt = yield* wallTimeMillis;
        if (exitAt > lastStdoutActivityMs) lastStdoutActivityMs = exitAt;
        const drainGraceMs = Duration.toMillis(POST_EXIT_STDOUT_DRAIN_GRACE);
        const isSettled = () => diagnosingStdoutClose || Deferred.isDoneUnsafe(transportDown);
        while (!isSettled()) {
          const seqBeforeSleep = stdoutActivitySeq;
          const now = yield* wallTimeMillis;
          const elapsed = now - lastStdoutActivityMs;
          if (elapsed < drainGraceMs) {
            yield* Effect.sleep(Duration.millis(drainGraceMs - elapsed)).pipe(
              Effect.provideService(Clock.Clock, wallClock),
            );
            continue;
          }
          yield* yieldPastIoPoll;
          yield* yieldPastIoPoll;
          if (stdoutActivitySeq !== seqBeforeSleep || isSettled()) {
            continue;
          }
          yield* reportProcessClosure(numericCode);
          return;
        }
      }),
    }),
    Effect.forkIn(scope),
  );

  yield* Effect.gen(function* () {
    const frame = makeJsonlFramer();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const now = yield* wallTimeMillis;
          stdoutActivitySeq += 1;
          if (now > lastStdoutActivityMs) lastStdoutActivityMs = now;
          const { lines, dropped } = frame(chunk);
          yield* routeDroppedRecords(dropped);
          for (const line of lines) {
            const record = parsePiRecord(line);
            if (record === undefined) {
              yield* Effect.logDebug("Dropping non-JSON pi stdout line.", {
                lineLength: line.length,
              });
              continue;
            }
            if (!receivedValidRecord) {
              receivedValidRecord = true;
              startupStderrBuffer = null;
            }
            yield* routeRecord(record);
          }
        }),
      ),
    );
    const flushed = frame("\n");
    yield* routeDroppedRecords(flushed.dropped);
    for (const line of flushed.lines) {
      const trailing = parsePiRecord(line);
      if (trailing !== undefined) {
        if (!receivedValidRecord) {
          receivedValidRecord = true;
          startupStderrBuffer = null;
        }
        yield* routeRecord(trailing);
      }
    }
  }).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) =>
        Effect.suspend(() => {
          startupStderrBuffer = null;
          return failTransport(new PiRpcError({ operation: "read", cause }));
        }),
      onSuccess: () => reportProcessClosure(),
    }),
    Effect.forkIn(scope),
  );

  yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.gen(function* () {
        if (
          startupStderrBuffer !== null &&
          startupStderrBuffer.length < MAX_PI_STARTUP_STDERR_CHARS
        ) {
          startupStderrBuffer += chunk.slice(
            0,
            MAX_PI_STARTUP_STDERR_CHARS - startupStderrBuffer.length,
          );
        }
        if (chunk.trim().length > 0) {
          // Log stderr length only; unbounded text may contain credentials or prompts.
          yield* Effect.logDebug("pi stderr", { stderrLength: chunk.length });
        }
      }),
    ),
    Effect.ignore,
    Effect.ensuring(Deferred.succeed(stderrClosed, undefined).pipe(Effect.asVoid)),
    Effect.forkIn(scope),
  );

  // Start the reader first so stdout-close diagnosis can win over broken-pipe stdin.
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : failTransport(new PiRpcError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  const send =
    /* Protocol records and writes include streaming deltas; avoid a span per record. */
    Effect.fnUntraced(function* (record: PiRpcRecord): Effect.fn.Return<void, PiRpcError> {
      const accepted = yield* Queue.offer(
        outgoing,
        new TextEncoder().encode(`${encodeJsonLine(record)}\n`),
      );
      if (!accepted) {
        return yield* Deferred.await(transportDown);
      }
    });

  const request = Effect.fn("PiRpc.request")(function* (
    record: PiRpcRecord,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Effect.fn.Return<unknown, PiRpcError | PiRpcTimeoutError> {
    const id = `t3-${nextRequestId++}`;
    const deferred = yield* Deferred.make<unknown, PiRpcError>();
    const operation = String(record["type"] ?? "request");
    pendingRequests.set(id, { operation, deferred });
    yield* send({ ...record, id }).pipe(
      Effect.tapError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
    return yield* Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(
            new PiRpcTimeoutError({
              operation,
              timeoutMs,
            }),
          ),
      }),
      Effect.onInterrupt(() => Effect.sync(() => pendingRequests.delete(id))),
      Effect.onError(() => Effect.sync(() => pendingRequests.delete(id))),
    );
  });

  return {
    send,
    request,
    events,
    exited: Deferred.await(exitDeferred),
    terminate: failTransport(
      new PiRpcError({ operation: "terminate", detail: "pi process was stopped" }),
    ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible),
  } satisfies PiRpcConnection;
});
