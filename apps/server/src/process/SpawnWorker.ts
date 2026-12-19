// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- worker threads, Node streams, and IPC reap deadlines implement the platform spawner boundary.
import * as NodeEvents from "node:events";
import type * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { supportsEnvChdir } from "@t3tools/shared/envTrampoline";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsSpawnHint } from "@t3tools/shared/processAdmission";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodePath from "node:path";

import {
  checkoutQuarantined,
  emptyAdmission,
  nextAdmission,
  transitionAdmission,
  type AdmissionEvent,
  type SpawnClass,
} from "./WindowsSpawnAdmission.ts";

const AcquisitionSignal = Context.Reference<AbortSignal | undefined>(
  "t3/process/SpawnWorker/AcquisitionSignal",
  { defaultValue: () => undefined },
);

const windowsLimits = { maxTotal: 32, maxShort: 3, reapReserve: 1 };
const WINDOWS_QUEUE_LIMIT = 128;
const windowsQueue = new Map<number, () => void>();
const windowsQuarantinePids = new Map<number, number>();
let windowsAdmission = emptyAdmission;
let nextId = 0;

const updateAdmission = (event: AdmissionEvent) => {
  windowsAdmission = transitionAdmission(windowsAdmission, event, windowsLimits);
  const id = nextAdmission(windowsAdmission, windowsLimits);
  if (id !== undefined) {
    windowsAdmission = transitionAdmission(
      windowsAdmission,
      { type: "dispatch", id },
      windowsLimits,
    );
    const dispatch = windowsQueue.get(id);
    windowsQueue.delete(id);
    dispatch?.();
  }
};

function reclaimWindowsQuarantines(): void {
  for (const [id, pid] of windowsQuarantinePids) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ESRCH") {
        windowsQuarantinePids.delete(id);
        updateAdmission({ type: "reclaim-slot", id });
      }
    }
  }
}

// Windows runs CreateProcess synchronously on the calling thread, and antivirus or a busy disk can
// hold it for seconds; Linux's spawn waits for chdir and the PATH search, which a hung mount
// stalls. Workers own the children, so only the worker waits.
const MAX_WORKERS = 4;
const MAX_IDLE_WORKERS = 1;
const WINDOWS_ACK_TIMEOUT_MS = 10_000;
const WINDOWS_OUTPUT_DRAIN_GRACE_MS = 200;
const WINDOWS_REAP_TIMEOUT_MS = 5_000;
const WINDOWS_REAPER_KILL_TIMEOUT_MS = 1_000;

type ToWorker =
  | {
      readonly type: "spawn";
      readonly id: number;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly options: NodeChildProcess.SpawnOptions;
    }
  | { readonly type: "write"; readonly id: number; readonly fd: number; readonly data: Uint8Array }
  | { readonly type: "end"; readonly id: number; readonly fd: number }
  | { readonly type: "flow"; readonly id: number; readonly fd: number; readonly paused: boolean }
  | { readonly type: "destroy"; readonly id: number; readonly fd: number }
  | { readonly type: "kill"; readonly id: number; readonly signal: NodeJS.Signals | number };

interface SerializedError {
  readonly message: string;
  readonly [key: string]: unknown;
}

type FromWorker =
  | { readonly type: "spawn"; readonly id: number; readonly pid: number | undefined }
  | { readonly type: "error"; readonly id: number; readonly error: SerializedError }
  | { readonly type: "data"; readonly id: number; readonly fd: number; readonly data: Uint8Array }
  | {
      readonly type: "written";
      readonly id: number;
      readonly fd: number;
      readonly error?: SerializedError;
    }
  | { readonly type: "eof"; readonly id: number; readonly fd: number }
  | { readonly type: "finished"; readonly id: number; readonly fd: number }
  | {
      readonly type: "stream-error";
      readonly id: number;
      readonly fd: number;
      readonly error: SerializedError;
    }
  | {
      readonly type: "exit";
      readonly id: number;
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | { readonly type: "close"; readonly id: number };

// Windows makes a child's stdio pipes inheritable for the length of its CreateProcess, so a child
// another worker launches meanwhile inherits them and holds the first child's output open. Every
// pool's workers take this lock around spawn(); it holds the owning worker's threadId.
const windowsSpawnLock = new Int32Array(new SharedArrayBuffer(4));

// Inline source runs from bundles, asar archives and single-executable builds without module files.
const workerSource = `
const { parentPort, threadId, workerData } = require("node:worker_threads");
const { spawn } = require("node:child_process");
const { lock } = workerData;
const locked = (launch) => {
  if (lock === undefined) return launch();
  // Wait on the owner compareExchange saw: an unlock after it changes the value, so no wakeup is lost.
  for (let owner; (owner = Atomics.compareExchange(lock, 0, 0, threadId)) !== 0; ) Atomics.wait(lock, 0, owner);
  try {
    return launch();
  } finally {
    Atomics.store(lock, 0, 0);
    Atomics.notify(lock, 0, 1);
  }
};
const children = new Map();
const post = (message, transfer) => parentPort.postMessage(message, transfer);
const serialize = (error) => {
  const out = { message: String(error && error.message) };
  for (const key of ["code", "errno", "syscall", "path", "spawnargs"]) {
    if (error && error[key] !== undefined) out[key] = error[key];
  }
  return out;
};
parentPort.on("message", (request) => {
  const { id } = request;
  if (request.type === "spawn") {
    let child;
    try {
      child = locked(() => spawn(request.command, request.args, request.options));
    } catch (error) {
      post({ type: "error", id, error: serialize(error) });
      return;
    }
    children.set(id, child);
    child.on("spawn", () => post({ type: "spawn", id, pid: child.pid }));
    child.on("error", (error) => post({ type: "error", id, error: serialize(error) }));
    child.on("exit", (code, signal) => post({ type: "exit", id, code, signal }));
    // Output can still arrive after exit; close follows the last of it.
    child.on("close", () => {
      children.delete(id);
      post({ type: "close", id });
    });
    child.stdio?.forEach((stream, fd) => {
      if (!stream) return;
      stream.on("error", (error) => post({ type: "stream-error", id, fd, error: serialize(error) }));
      if (fd === 0) return;
      // Cloning a Buffer copies its whole backing store; copy the bytes once and transfer them.
      stream.on("data", (chunk) => {
        const data = new Uint8Array(chunk);
        post({ type: "data", id, fd, data }, [data.buffer]);
      });
      stream.on("end", () => post({ type: "eof", id, fd }));
    });
    return;
  }
  const child = children.get(id);
  if (child === undefined) {
    if (request.type === "write") post({ type: "written", id, fd: request.fd, error: { message: "write after exit", code: "EPIPE" } });
    if (request.type === "end") post({ type: "finished", id, fd: request.fd });
    return;
  }
  const stream = child.stdio?.[request.fd];
  switch (request.type) {
    case "write":
      if (!stream || stream.destroyed) {
        post({ type: "written", id, fd: request.fd, error: { message: "write after end", code: "EPIPE" } });
        return;
      }
      try {
        stream.write(request.data, (error) => post({ type: "written", id, fd: request.fd, error: error ? serialize(error) : undefined }));
      } catch (error) {
        post({ type: "written", id, fd: request.fd, error: serialize(error) });
      }
      return;
    case "end":
      if (!stream || stream.destroyed || stream.writableFinished) post({ type: "finished", id, fd: request.fd });
      else stream.end(() => post({ type: "finished", id, fd: request.fd }));
      return;
    case "flow":
      if (request.paused) stream?.pause();
      else stream?.resume();
      return;
    case "destroy":
      if (stream && lock !== undefined && (request.fd === 1 || request.fd === 2)) {
        // Keep reading until native EOF: destroying this pipe locally can forge a child close.
        stream.removeAllListeners("data");
        stream.resume();
      } else stream?.destroy();
      return;
    case "kill":
      try {
        child.kill(request.signal);
      } catch {}
      return;
  }
});
`;

const toError = (serialized: SerializedError) =>
  Object.assign(new Error(serialized.message), serialized);

const toBuffer = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);

class WorkerChild
  extends NodeEvents.EventEmitter
  implements NodeChildProcessSpawner.SpawnedChildProcess
{
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin: NodeStream.Writable | null = null;
  stdout: NodeStream.Readable | null = null;
  stderr: NodeStream.Readable | null = null;
  readonly stdio: Array<NodeStream.Readable | NodeStream.Writable | null | undefined> = [];
  referenced = true;
  killed = false;
  spawned = false;
  exited = false;
  closed = false;
  isReaper = false;
  lost = false;
  cancelQueued: (() => void) | undefined;
  onDispatch: (() => void) | undefined;
  launchAborted = false;
  notifyPipedLoss = false;
  #ackTimer: ReturnType<typeof setTimeout> | undefined;
  #reapTimer: ReturnType<typeof setTimeout> | undefined;
  #drainTimer: ReturnType<typeof setTimeout> | undefined;
  #treeStopped = false;
  #reaper: WorkerChild | undefined;
  readonly #writes = new Map<number, Array<(error?: Error | null) => void>>();
  readonly #finals = new Map<number, (error?: Error | null) => void>();
  readonly #paused = new Set<number>();

  worker: SpawnWorker | undefined;
  readonly pool: SpawnWorkerPool;
  readonly id: number;

  constructor(pool: SpawnWorkerPool, id: number, stdio: ReadonlyArray<unknown>) {
    super();
    this.pool = pool;
    this.id = id;
    stdio.forEach((option, fd) => {
      if (option !== "pipe" && option !== "overlapped") return;
      const stream = this.#relay(fd);
      this.stdio[fd] = stream;
      if (fd === 0) this.stdin = stream as NodeStream.Writable;
      else if (fd === 1) this.stdout = stream as NodeStream.Readable;
      else if (fd === 2) this.stderr = stream as NodeStream.Readable;
    });
  }

  #relay(fd: number): NodeStream.Readable | NodeStream.Writable {
    const read = () => {
      if (this.#paused.delete(fd))
        this.worker?.post({ type: "flow", id: this.id, fd, paused: false });
    };
    const write = (
      chunk: Buffer,
      _encoding: BufferEncoding,
      callback: (error?: Error | null) => void,
    ) => {
      if (this.worker?.closed !== false) {
        callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        return;
      }
      const pending = this.#writes.get(fd) ?? [];
      pending.push(callback);
      this.#writes.set(fd, pending);
      const data = new Uint8Array(chunk);
      this.worker.post({ type: "write", id: this.id, fd, data }, [data.buffer]);
    };
    const final = (callback: (error?: Error | null) => void) => {
      this.#finals.set(fd, callback);
      if (this.worker?.closed !== false) this.onFinished(fd);
      else this.worker.post({ type: "end", id: this.id, fd });
    };
    const destroy = (error: Error | null, callback: (error?: Error | null) => void) => {
      if (!this.closed && !this.lost) {
        if (this.exited) this.#waitForOutputClose();
        this.worker?.post({ type: "destroy", id: this.id, fd });
      }
      callback(error);
    };
    if (fd === 0) return new NodeStream.Writable({ write, final, destroy });
    if (fd <= 2) return new NodeStream.Readable({ read, destroy });
    return new NodeStream.Duplex({ read, write, final, destroy, allowHalfOpen: true });
  }

  onData(fd: number, data: Uint8Array): void {
    if (this.lost) return;
    const stream = this.stdio[fd];
    if (!stream || !("push" in stream) || stream.destroyed) return;
    if (!stream.push(toBuffer(data)) && !this.#paused.has(fd)) {
      this.#paused.add(fd);
      this.worker?.post({ type: "flow", id: this.id, fd, paused: true });
    }
  }

  onEof(fd: number): void {
    const stream = this.stdio[fd];
    if (stream && "push" in stream) stream.push(null);
  }

  onFinished(fd: number): void {
    const callback = this.#finals.get(fd);
    this.#finals.delete(fd);
    callback?.();
  }

  onWritten(fd: number, error: SerializedError | undefined): void {
    const callback = this.#writes.get(fd)?.shift();
    callback?.(error === undefined ? null : toError(error));
  }

  onStreamError(fd: number, error: SerializedError): void {
    this.stdio[fd]?.destroy(toError(error));
  }

  beginLaunch(): void {
    if (this.pool.platform !== "win32") return;
    this.onDispatch?.();
    this.#ackTimer = setTimeout(() => {
      this.failAcknowledgement("ETIMEDOUT");
      this.worker?.fail(new Error("The process launcher failed to acknowledge a launch."));
    }, WINDOWS_ACK_TIMEOUT_MS);
    this.#ackTimer.unref();
  }

  failLaunch(): void {
    clearTimeout(this.#ackTimer);
    this.exited = true;
    if (this.pool.platform === "win32") updateAdmission({ type: "stopped", id: this.id });
  }

  failAcknowledgement(code: string): void {
    if (this.launchAborted || this.spawned) return;
    this.launchAborted = true;
    updateAdmission({ type: "unknown", id: this.id });
    this.queueError(code, "Windows process launch was not acknowledged.");
  }

  queueError(code: string, message: string): void {
    queueMicrotask(() => this.emit("error", Object.assign(new Error(message), { code })));
  }

  acknowledged(pid: number | undefined): void {
    clearTimeout(this.#ackTimer);
    this.spawned = true;
    this.pid = pid;
    if (this.launchAborted) {
      if (pid !== undefined) windowsQuarantinePids.set(this.id, pid);
      this.kill();
    } else {
      if (this.isReaper) {
        this.#reapTimer = setTimeout(() => this.killReaper(), WINDOWS_REAP_TIMEOUT_MS);
        this.#reapTimer.unref();
      }
      this.emit("spawn");
    }
    if (this.pool.platform === "win32") updateAdmission({ type: "ack", id: this.id });
  }

  reapWith(killer: WorkerChild): boolean {
    if (this.#reaper !== undefined || this.lost || this.exited) return false;
    this.#reaper = killer;
    updateAdmission({ type: "reap", id: this.id });
    this.#reapTimer = setTimeout(() => this.loseReap(), WINDOWS_REAP_TIMEOUT_MS);
    this.#reapTimer.unref();
    const finish = (stopped: boolean) => {
      if (this.closed || this.lost) return;
      if (stopped) {
        this.#treeStopped = true;
        if (this.exited) this.confirmStopped();
      } else if (!this.exited) this.loseReap();
    };
    killer.on("error", () => finish(false));
    killer.on("lost", () => finish(false));
    killer.on("exit", (code) => finish(code === 0));
    return true;
  }

  #killReaperSent = false;
  killReaper(): void {
    if (this.#killReaperSent || this.exited || this.lost) return;
    this.#killReaperSent = true;
    this.worker?.post({ type: "kill", id: this.id, signal: "SIGKILL" });
    clearTimeout(this.#reapTimer);
    this.#reapTimer = setTimeout(() => this.loseReap(), WINDOWS_REAPER_KILL_TIMEOUT_MS);
    this.#reapTimer.unref();
  }

  loseReap(): void {
    if (this.closed || this.lost) return;
    this.lose(new Error("Could not confirm Windows process tree termination."));
  }

  #waitForOutputClose(): void {
    if (
      this.pool.platform !== "win32" ||
      this.#treeStopped ||
      this.isReaper ||
      this.#drainTimer !== undefined ||
      !this.stdio.some(
        (stream) => stream?.destroyed && "readableEnded" in stream && !stream.readableEnded,
      )
    )
      return;
    // An exited leader may have left a descendant holding its pipes, or EOF may just be in flight.
    this.#drainTimer = setTimeout(() => {
      updateAdmission({ type: "unknown", id: this.id });
    }, WINDOWS_OUTPUT_DRAIN_GRACE_MS);
    this.#drainTimer.unref();
  }

  lose(error: Error): void {
    if (this.lost) return;
    clearTimeout(this.#ackTimer);
    clearTimeout(this.#reapTimer);
    clearTimeout(this.#drainTimer);
    this.lost = true;
    // An already-exited leader cannot establish whether descendants holding its pipes are gone.
    if (this.pid !== undefined && !this.exited) windowsQuarantinePids.set(this.id, this.pid);
    updateAdmission({ type: "unknown", id: this.id });
    this.#reaper?.cancelQueued?.();
    this.abandon();
    this.emit("lost", error);
    if (this.notifyPipedLoss && this.spawned) {
      // Node-compatible terminal events are for the caller only, never evidence of OS exit.
      if (this.listenerCount("error") > 0) this.emit("error", error);
      if (!this.exited) {
        this.signalCode = "SIGKILL";
        this.emit("exit", null, this.signalCode);
      }
      this.emit("close", this.exitCode, this.signalCode);
    }
  }

  confirmStopped(): void {
    clearTimeout(this.#reapTimer);
    clearTimeout(this.#drainTimer);
    windowsQuarantinePids.delete(this.id);
    updateAdmission({ type: "stopped", id: this.id });
  }

  onClose(): void {
    this.closed = true;
    this.#reaper?.cancelQueued?.();
    if (this.pool.platform === "win32") this.confirmStopped();
    if (!this.lost || !this.notifyPipedLoss) this.emit("close", this.exitCode, this.signalCode);
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.exited || this.lost) return false;
    this.killed = true;
    if (this.cancelQueued !== undefined) this.cancelQueued();
    else if (this.pool.platform === "win32") {
      if (this.pid === undefined) this.failAcknowledgement("ABORT_ERR");
      else if (this.isReaper) this.killReaper();
      else this.pool.launchReaper(this, this.pid);
    } else this.worker?.post({ type: "kill", id: this.id, signal });
    return true;
  }

  ref(): void {
    this.referenced = true;
    this.worker?.syncRef();
  }

  unref(): void {
    this.referenced = false;
    this.worker?.syncRef();
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.signalCode = signal;
    if (this.#treeStopped || this.isReaper) this.confirmStopped();
    else if (!this.lost) this.#waitForOutputClose();
    // Node destroys stdin on exit; the Effect sink may already have removed its error listener.
    this.stdin?.on("error", () => {});
    this.stdin?.destroy();
    if (!this.lost || !this.notifyPipedLoss) this.emit("exit", code, signal);
  }

  /** The worker is gone: end output so readers finish. */
  abandon(): void {
    // Not destroy(error): Effect leaves an unread stderr's pipe without an error listener.
    for (const stream of this.stdio) {
      if (stream && "push" in stream && !stream.readableEnded) stream.push(null);
      else if (stream && !("push" in stream)) stream.destroy();
    }
  }
}

class SpawnWorker {
  readonly worker: NodeWorkerThreads.Worker;
  readonly children = new Map<number, WorkerChild>();
  readonly pool: SpawnWorkerPool;
  readonly lock: Int32Array | undefined;
  /** Node sets `worker.threadId` to -1 once the thread exits, so keep the id the lock holds. */
  readonly threadId: number;
  /** Launches sent but not yet answered; the worker is inside CreateProcess for one of them. */
  launching = 0;
  closed = false;

  constructor(pool: SpawnWorkerPool) {
    this.pool = pool;
    this.lock = pool.platform === "win32" ? windowsSpawnLock : undefined;
    this.worker = new NodeWorkerThreads.Worker(workerSource, {
      eval: true,
      workerData: { lock: this.lock },
    });
    this.threadId = this.worker.threadId;
    this.worker.on("message", (message: FromWorker) => this.onMessage(message));
    this.worker.on("error", (error) => this.fail(error));
    this.worker.on("exit", () => this.fail(new Error("The process launcher thread exited.")));
    this.worker.unref();
  }

  post(message: ToWorker, transfer?: ReadonlyArray<ArrayBuffer>): void {
    if (!this.closed) this.worker.postMessage(message, transfer);
  }

  spawn(
    child: WorkerChild,
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ): void {
    const id = child.id;
    child.worker = this;
    child.beginLaunch();
    this.children.set(id, child);
    this.launching++;
    this.syncRef();
    this.post({
      type: "spawn",
      id,
      command,
      args: [...args],
      // A worker's process.env is a copy from when it started; children get the server's current one.
      options: { ...options, env: options.env ?? { ...process.env } },
    });
  }

  syncRef(): void {
    if (this.closed) return;
    const referenced =
      this.launching > 0 || [...this.children.values()].some((child) => child.referenced);
    if (referenced) this.worker.ref();
    else this.worker.unref();
  }

  onMessage(message: FromWorker): void {
    if (this.closed) return;
    const child = this.children.get(message.id);
    if (child === undefined) return;
    switch (message.type) {
      case "spawn":
        this.launching--;
        child.acknowledged(message.pid);
        break;
      case "error":
        if (!child.spawned) {
          this.launching--;
          child.failLaunch();
          this.release(child);
        }
        if (!child.launchAborted) child.emit("error", toError(message.error));
        break;
      case "data":
        child.onData(message.fd, message.data);
        break;
      case "written":
        child.onWritten(message.fd, message.error);
        break;
      case "eof":
        child.onEof(message.fd);
        break;
      case "finished":
        child.onFinished(message.fd);
        break;
      case "stream-error":
        child.onStreamError(message.fd, message.error);
        break;
      case "exit":
        child.exit(message.code, message.signal);
        break;
      case "close":
        child.onClose();
        this.release(child);
        break;
    }
  }

  release(child: WorkerChild): void {
    this.children.delete(child.id);
    this.syncRef();
    this.pool.release(this);
  }

  fail(error: Error): void {
    if (this.closed) return;
    this.close();
    for (const child of this.children.values()) {
      if (this.pool.platform === "win32") {
        if (!child.spawned) child.failAcknowledgement("EIO");
        child.lose(error);
        continue;
      }
      if (child.exited) {
        child.abandon();
        continue;
      }
      if (!child.spawned) {
        child.exited = true;
        child.emit("error", error);
        continue;
      }
      // The worker owned the only handle, so try to end the whole tree before reporting the exit.
      const finish = () => {
        child.exit(null, "SIGKILL");
        child.abandon();
      };
      if (child.pid !== undefined) {
        try {
          process.kill(child.pid, "SIGKILL");
        } catch {}
      }
      finish();
    }
    this.children.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pool.workers.delete(this);
    const lock = this.lock;
    const ticket = windowsAdmission.ticket;
    const holdsTicket = lock !== undefined && ticket !== null && this.children.has(ticket);
    const releaseTicket = () => {
      if (
        holdsTicket &&
        windowsAdmission.ticket === ticket &&
        Atomics.load(lock, 0) !== this.threadId
      ) {
        updateAdmission({ type: "release-ticket", id: ticket });
      }
    };
    const stopped = () => {
      if (lock === undefined) return;
      Atomics.compareExchange(lock, 0, this.threadId, 0);
      Atomics.notify(lock, 0);
      releaseTicket();
      reclaimWindowsQuarantines();
    };
    if (holdsTicket) {
      // A different owner (including 0) doesn't prove this worker already ran the launch.
      const unlocked = Atomics.waitAsync(lock, 0, this.threadId);
      if (unlocked.async) void unlocked.value.then(releaseTicket);
    }
    void this.worker.terminate().then(stopped, () => this.worker.once("exit", stopped));
  }
}

class SpawnWorkerPool {
  readonly workers = new Set<SpawnWorker>();
  readonly platform: NodeJS.Platform;
  readonly #queued = new Set<WorkerChild>();
  #closed = false;

  constructor(platform: NodeJS.Platform) {
    this.platform = platform;
  }

  readonly spawn = (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
    _halfOpen?: ReadonlyArray<number>,
  ) => {
    const { signal: givenSignal, ...rest } = options;
    const io = options.stdio;
    const stdio =
      typeof io === "string" || io === undefined ? [io ?? "pipe", io ?? "pipe", io ?? "pipe"] : io;
    const child = new WorkerChild(this, ++nextId, stdio);
    const windows = this.platform === "win32";
    const fiber = Fiber.getCurrent();
    const hint = windows ? fiber?.getRef(WindowsSpawnHint) : undefined;
    const reaper = windows && /^taskkill(?:\.exe)?$/i.test(NodePath.win32.basename(command));
    const leader = reaper ? Number(args[1]) : undefined;
    const managed =
      leader === undefined
        ? undefined
        : [...this.workers]
            .flatMap((worker) => [...worker.children.values()])
            .find((candidate) => candidate.pid === leader);
    if (managed !== undefined) {
      if (managed.isReaper || !managed.reapWith(child)) {
        child.queueError("ECANCELED", "The process tree is already being closed.");
        return child;
      }
    }
    this.launch(
      child,
      command,
      args,
      { ...rest, stdio },
      {
        signal: givenSignal ?? (reaper ? undefined : fiber?.getRef(AcquisitionSignal)),
        kind: reaper ? "reaper" : (hint?.kind ?? "live-session"),
        checkout: reaper ? undefined : hint?.checkout,
        onDispatch: reaper ? undefined : hint?.onDispatch,
        mayDispatch: managed === undefined ? undefined : () => !managed.exited && !managed.lost,
      },
    );
    return child;
  };

  launch(
    child: WorkerChild,
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
    metadata: {
      readonly signal?: AbortSignal | undefined;
      readonly kind: SpawnClass;
      readonly checkout?: string | undefined;
      readonly onDispatch?: (() => void) | undefined;
      readonly mayDispatch?: (() => boolean) | undefined;
    },
  ): void {
    const windows = this.platform === "win32";
    child.isReaper = metadata.kind === "reaper";
    const dispatch = () => {
      if (this.#closed || metadata.mayDispatch?.() === false) {
        updateAdmission({ type: "stopped", id: child.id });
        child.queueError("ECANCELED", "The process tree can no longer be located safely.");
        return;
      }
      try {
        const workers = [...this.workers];
        const worker =
          workers.find((candidate) => candidate.launching === 0) ??
          (workers.length < MAX_WORKERS
            ? this.#add()
            : workers.reduce((best, candidate) =>
                candidate.launching < best.launching ? candidate : best,
              ));
        worker.spawn(child, command, args, {
          ...options,
          ...(windows ? { windowsHide: true } : {}),
        });
      } catch (error) {
        child.failLaunch();
        if (child.worker !== undefined) {
          child.worker.launching--;
          child.worker.release(child);
        }
        queueMicrotask(() => child.emit("error", error));
      }
    };
    const signal = metadata.signal;
    if (signal?.aborted) {
      child.queueError("ABORT_ERR", "The process launch was canceled.");
      return;
    }
    if (signal) {
      const abort = () => child.kill();
      const cleanup = () => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      child.once("error", cleanup);
      child.once("close", cleanup);
    }
    if (!windows) return dispatch();
    reclaimWindowsQuarantines();
    const checkout =
      metadata.checkout === undefined
        ? undefined
        : NodePath.win32.resolve(metadata.checkout).toLowerCase();
    if (checkout !== undefined && checkoutQuarantined(windowsAdmission, checkout)) {
      child.queueError(
        "EBUSY",
        "The previous Windows process in this checkout may still be running.",
      );
      return;
    }
    if (metadata.kind !== "reaper" && windowsQueue.size >= WINDOWS_QUEUE_LIMIT) {
      child.queueError("EBUSY", "The Windows process queue is full.");
      return;
    }
    this.#queued.add(child);
    const removeQueued = () => {
      clearTimeout(deadline);
      this.#queued.delete(child);
      child.cancelQueued = undefined;
    };
    const cancel = (code: string) => {
      removeQueued();
      windowsQueue.delete(child.id);
      updateAdmission({ type: "cancel", id: child.id });
      child.queueError(code, "The Windows process was not dispatched.");
    };
    const deadline = setTimeout(
      () => cancel("EBUSY"),
      metadata.kind === "short-bg" ? 1_000 : 2_500,
    );
    deadline.unref();
    child.cancelQueued = () => cancel("ABORT_ERR");
    child.onDispatch = metadata.onDispatch;
    windowsQueue.set(child.id, () => {
      removeQueued();
      dispatch();
    });
    updateAdmission({
      type: "enqueue",
      id: child.id,
      kind: metadata.kind,
      ...(checkout === undefined ? {} : { checkout }),
    });
  }

  launchReaper(target: WorkerChild, pid: number): void {
    const killer = new WorkerChild(this, ++nextId, []);
    if (!target.reapWith(killer)) return;
    this.launch(
      killer,
      windowsSystem32Path(process.env, "taskkill.exe"),
      ["/pid", String(pid), "/T", "/F"],
      { stdio: "ignore" },
      {
        kind: "reaper",
        mayDispatch: () => !target.exited && !target.lost,
      },
    );
  }

  #add(): SpawnWorker {
    const worker = new SpawnWorker(this);
    this.workers.add(worker);
    return worker;
  }

  release(worker: SpawnWorker): void {
    if (worker.children.size > 0 || worker.launching > 0) return;
    const idle = [...this.workers].filter(
      (candidate) => candidate.children.size === 0 && candidate.launching === 0,
    );
    if (idle.length > MAX_IDLE_WORKERS) worker.close();
  }

  close(): void {
    this.#closed = true;
    for (const child of this.#queued) child.cancelQueued?.();
    for (const worker of this.workers) worker.fail(new Error("The process launcher shut down."));
  }
}

let sharedPool: SpawnWorkerPool | undefined;

/** A piped `child_process.spawn` for Windows launches outside Effect's spawner. */
export const spawnPiped = (
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<NodeChildProcess.SpawnOptions, "stdio">,
) => {
  const child = (sharedPool ??= new SpawnWorkerPool("win32")).spawn(command, args, {
    ...options,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.notifyPipedLoss = true;
  return child as WorkerChild & {
    readonly stdin: NodeStream.Writable;
    readonly stdout: NodeStream.Readable;
    readonly stderr: NodeStream.Readable;
  };
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const pool = yield* Effect.acquireRelease(
      Effect.sync(() => new SpawnWorkerPool(platform)),
      (pool) => Effect.sync(() => pool.close()),
    );
    const raw = NodeChildProcessSpawner.layerWithSpawn(pool.spawn);
    if (platform !== "win32") return raw;
    const cancellable = Layer.effect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return ChildProcessSpawner.make((command) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Node の ACK 待ちとは別に割り込みを渡す。
              const controller = new AbortController();
              // Node spawner masks interruption through the ACK. Cancel at the worker boundary instead.
              const launch = yield* spawner
                .spawn(command)
                .pipe(
                  Effect.provideService(AcquisitionSignal, controller.signal),
                  Effect.interruptible,
                  Effect.forkDetach,
                );
              return yield* restore(Fiber.join(launch)).pipe(
                Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
              );
            }),
          ),
        );
      }),
    );
    return cancellable.pipe(Layer.provide(raw));
  }),
);

/** Workers on Windows, and on Linux where `NonBlockingSpawner` has no GNU `env -C` to use. */
export const layerServer = Layer.unwrap(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") return layer;
    if (platform === "linux" && !(yield* Effect.promise(supportsEnvChdir))) return layer;
    return NodeChildProcessSpawner.layer;
  }),
);
