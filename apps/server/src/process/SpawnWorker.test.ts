// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env-in-effect -- fixtures need real paths, the process resource list and the live environment.
import * as NodeEvents from "node:events";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsSpawnHint } from "@t3tools/shared/processAdmission";

import * as SpawnWorker from "./SpawnWorker.ts";

const once = NodeEvents.EventEmitter.once;
const layer = SpawnWorker.layer.pipe(Layer.provide(NodeServices.layer));
const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);
const node = (script: string, args: ReadonlyArray<string> = [], options = {}) =>
  ChildProcess.make(process.execPath, ["-e", script, ...args], options);

type WorkerReply = { readonly type: string; readonly id: number };

function stubTaskkill() {
  const prototype = NodeWorkerThreads.Worker.prototype;
  const post = prototype.postMessage;
  return vi.spyOn(prototype, "postMessage").mockImplementation(function (
    this: NodeWorkerThreads.Worker,
    message: WorkerReply & { readonly command?: string; readonly args?: ReadonlyArray<string> },
    transfer,
  ) {
    if (message.type === "spawn" && /(?:^|[\\/])taskkill(?:\.exe)?$/i.test(message.command ?? "")) {
      post.call(
        this,
        {
          ...message,
          command: process.execPath,
          args: ["-e", message.args?.[0] === "exit" ? "" : "process.stdin.resume()"],
        },
        transfer,
      );
    } else post.call(this, message, transfer);
  });
}

const shortBackground = Effect.provideService(WindowsSpawnHint, { kind: "short-bg" });
const spawnShortBackground = (script: string, checkout?: string) =>
  Effect.sync(() => SpawnWorker.spawnPiped(process.execPath, ["-e", script], {})).pipe(
    Effect.provideService(WindowsSpawnHint, {
      kind: "short-bg",
      ...(checkout === undefined ? {} : { checkout }),
    }),
  );

describe("SpawnWorker", () => {
  it.live(
    "keeps the emergency reaper available at full Windows admission and reclaims a dead PID",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const quarantinedPid = 123456789;
        let alive = true;
        const kill = process.kill.bind(process);
        using probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
          if (pid !== quarantinedPid || signal !== 0) return kill(pid, signal);
          if (alive) return true;
          throw Object.assign(new Error("Process not found"), { code: "ESRCH" });
        });
        const prototype = NodeWorkerThreads.Worker.prototype;
        const post = prototype.postMessage;
        using _stub = vi.spyOn(prototype, "postMessage").mockImplementation(function (
          this: NodeWorkerThreads.Worker,
          message: WorkerReply & { readonly args?: ReadonlyArray<string> },
          transfer,
        ) {
          if (message.type === "spawn") {
            const pid = message.args?.[0] === "quarantine" ? quarantinedPid : 100_000 + message.id;
            queueMicrotask(() => this.emit("message", { type: "spawn", id: message.id, pid }));
          } else if (message.type !== "kill") post.call(this, message, transfer);
        });
        type Child = ReturnType<typeof SpawnWorker.spawnPiped>;
        const finish = (child: Child) => {
          child.worker?.worker.emit("message", {
            type: "exit",
            id: child.id,
            code: 0,
            signal: null,
          });
          child.worker?.worker.emit("message", { type: "close", id: child.id });
        };
        const normals: Child[] = [];
        const spawnNormal = () => {
          const child = SpawnWorker.spawnPiped(process.execPath, [], {});
          normals.push(child);
          return child;
        };
        const quarantined = SpawnWorker.spawnPiped("taskkill.exe", ["quarantine"], {});
        let replacement: Child | undefined;
        try {
          yield* Effect.promise(() => once(quarantined, "spawn"));
          for (let index = 0; index < 31; index++) {
            const child = spawnNormal();
            yield* Effect.promise(() => once(child, "spawn"));
          }
          const lost = once(quarantined, "lost");
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(6_000));
          expect(yield* Effect.promise(() => lost)).toEqual([expect.any(Error)]);
          replacement = SpawnWorker.spawnPiped("taskkill.exe", [], {});
          yield* Effect.promise(() => once(replacement!, "spawn"));
          expect(probe).toHaveBeenCalledWith(quarantinedPid, 0);
          finish(normals[0]!);
          const waiting = spawnNormal();
          expect(waiting.worker).toBeUndefined();
          alive = false;
          const spawned = once(waiting, "spawn");
          const next = spawnNormal();
          expect(next.worker).toBeUndefined();
          yield* Effect.promise(() => spawned);
          const nextSpawned = once(next, "spawn");
          finish(normals[1]!);
          yield* Effect.promise(() => nextSpawned);
        } finally {
          for (const child of normals) {
            child.on("error", () => {});
            if (child.cancelQueued !== undefined) child.kill();
            else finish(child);
          }
          if (replacement !== undefined) finish(replacement);
          finish(quarantined);
          vi.useRealTimers();
        }
      }),
  );

  it.live.each(["termination", "worker unlock"])(
    "keeps the Windows launch ticket until the lock is released by %s",
    (release) =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const allowTermination = Promise.withResolvers<void>();
        try {
          using _post = stubTaskkill();
          const checkout = `C:\\workspace\\ACK-timeout-${release}`;
          const timedOut = yield* spawnShortBackground("process.exit(0)", checkout);
          const error = once(timedOut, "error");
          const worker = timedOut.worker!;
          const launcher = worker.worker;
          const lock = worker.lock!;
          const dispatch = launcher.listeners("message")[0]!;
          launcher.removeAllListeners("message");
          const ack = Promise.withResolvers<WorkerReply>();
          launcher.on("message", (message: WorkerReply) => {
            if (message.type === "spawn") ack.resolve(message);
          });
          const late = yield* Effect.promise(() => ack.promise);
          Atomics.store(lock, 0, worker.threadId);
          const terminated = Promise.withResolvers<void>();
          const terminate = launcher.terminate.bind(launcher);
          using termination = vi.spyOn(launcher, "terminate").mockImplementation(async () => {
            const code = await terminate();
            terminated.resolve();
            await allowTermination.promise;
            return code;
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
          expect(yield* Effect.promise(() => error)).toEqual([
            expect.objectContaining({ code: "ETIMEDOUT" }),
          ]);
          expect(termination).toHaveBeenCalledOnce();
          yield* Effect.promise(() => terminated.promise);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000));
          const other = yield* spawnShortBackground("process.exit(23)");
          const closed = once(other, "close");
          expect(other.worker).toBeUndefined();
          expect(Atomics.load(lock, 0)).toBe(worker.threadId);
          if (release === "worker unlock") {
            Atomics.store(lock, 0, 0);
            Atomics.notify(lock, 0);
          } else allowTermination.resolve();
          expect(yield* Effect.promise(() => closed)).toEqual([23, null]);
          expect(other.worker?.worker).not.toBe(launcher);
          expect(other.worker?.lock).toBe(lock);
          Reflect.apply(dispatch, launcher, [late]);
          expect(timedOut.spawned).toBe(false);
          const fenced = yield* spawnShortBackground("process.exit(0)", checkout);
          expect(yield* Effect.promise(() => once(fenced, "error"))).toEqual([
            expect.objectContaining({ code: "EBUSY" }),
          ]);
        } finally {
          allowTermination.resolve();
          vi.useRealTimers();
        }
      }),
  );

  it.live("does not return the launch ticket before an unstarted worker terminates", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const allowTermination = Promise.withResolvers<void>();
      try {
        const prototype = NodeWorkerThreads.Worker.prototype;
        const post = prototype.postMessage;
        let skippedLaunch = false;
        using _post = vi.spyOn(prototype, "postMessage").mockImplementation(function (
          this: NodeWorkerThreads.Worker,
          message: WorkerReply,
          transfer,
        ) {
          if (message.type === "spawn" && !skippedLaunch) skippedLaunch = true;
          else post.call(this, message, transfer);
        });
        const first = yield* spawnShortBackground("process.exit(22)");
        const firstError = once(first, "error");
        const launcher = first.worker!;
        const terminate = launcher.worker.terminate.bind(launcher.worker);
        using terminateSpy = vi.spyOn(launcher.worker, "terminate").mockImplementation(async () => {
          await allowTermination.promise;
          return terminate();
        });
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
        expect(yield* Effect.promise(() => firstError)).toEqual([
          expect.objectContaining({ code: "ETIMEDOUT" }),
        ]);
        expect(terminateSpy).toHaveBeenCalledOnce();
        expect(Atomics.load(launcher.lock!, 0)).toBe(0);
        const other = yield* spawnShortBackground("process.exit(23)");
        const closed = once(other, "close");
        expect(other.worker).toBeUndefined();
        allowTermination.resolve();
        expect(yield* Effect.promise(() => closed)).toEqual([23, null]);
        expect(other.worker?.lock).toBe(launcher.lock);
      } finally {
        allowTermination.resolve();
        vi.useRealTimers();
      }
    }),
  );

  it.live(
    "ends a scoped Windows reaper through its original handle without requesting another",
    () =>
      Effect.gen(function* () {
        using post = stubTaskkill();
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const ready = yield* Deferred.make<void>();
        const taskkill = ChildProcess.make("taskkill.exe", [], {
          detached: true,
          forceKillAfter: "1 second",
          stdin: { stream: Stream.never },
        });
        const scope = yield* spawner
          .spawn(taskkill)
          .pipe(
            Effect.andThen(Deferred.succeed(ready, undefined)),
            Effect.andThen(Effect.never),
            Effect.scoped,
            Effect.forkChild,
          );
        yield* Deferred.await(ready);
        yield* Fiber.interrupt(scope);
        expect(
          post.mock.calls.some(
            ([message]) => message.type === "kill" && message.signal === "SIGKILL",
          ),
        ).toBe(true);
        expect(post.mock.calls.filter(([message]) => message.type === "spawn")).toHaveLength(1);
        const next = yield* spawner.spawn(ChildProcess.make("taskkill.exe", ["exit"]));
        expect(yield* next.exitCode).toBe(0);
      }).pipe(
        Effect.scoped,
        Effect.provide(layer),
        Effect.provideService(HostProcess.Platform, "win32"),
      ),
  );

  it("reports loss of an acknowledged reaper and admits its replacement", async () => {
    using _post = stubTaskkill();
    const reaper = SpawnWorker.spawnPiped("taskkill.exe", ["exit"], {});
    const launcher = reaper.worker!.worker;
    const dispatch = launcher.listeners("message")[0]!;
    launcher.removeAllListeners("message");
    const nativeClose = Promise.withResolvers<void>();
    const lost = once(reaper, "lost");
    const error = vi.fn();
    const exit = vi.fn();
    const close = vi.fn();
    reaper.on("error", error).on("exit", exit).on("close", close);
    launcher.on("message", (message: WorkerReply) => {
      if (message.type === "close" && message.id === reaper.id) nativeClose.resolve();
      else if (message.type !== "exit" || message.id !== reaper.id)
        Reflect.apply(dispatch, launcher, [message]);
    });
    await nativeClose.promise;
    expect(reaper.spawned).toBe(true);
    await launcher.terminate();
    expect(await lost).toEqual([expect.any(Error)]);
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
    expect(exit).toHaveBeenCalledExactlyOnceWith(null, "SIGKILL");
    expect(close).toHaveBeenCalledExactlyOnceWith(null, "SIGKILL");
    const next = SpawnWorker.spawnPiped("taskkill.exe", ["exit"], {});
    expect(await once(next, "close")).toEqual([0, null]);
  });

  it.live(
    "cancels an unsent reaper when its target closes and returns the checkout and short lane",
    () =>
      Effect.gen(function* () {
        using post = stubTaskkill();
        const holder = SpawnWorker.spawnPiped("taskkill.exe", [], {});
        try {
          yield* Effect.promise(() => once(holder, "spawn"));
          const checkout = "C:\\workspace\\repo";
          const child = yield* spawnShortBackground(
            "process.stdin.on('end', () => process.exit(0)).resume()",
            checkout,
          );
          yield* Effect.promise(() => once(child, "spawn"));
          const closed = once(child, "close");
          child.kill();
          child.stdin.end();
          expect(yield* Effect.promise(() => closed)).toEqual([0, null]);
          expect(child.lost).toBe(false);
          const next = yield* spawnShortBackground("process.exit(0)", checkout);
          expect(yield* Effect.promise(() => once(next, "close"))).toEqual([0, null]);
          expect(post.mock.calls.filter(([message]) => message.type === "spawn")).toHaveLength(3);
        } finally {
          const closed = once(holder, "close");
          holder.kill();
          yield* Effect.promise(() => closed);
        }
      }),
  );
  it.live("preserves stdin, large output, env, cwd, literal args and additional descriptors", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const literal = "quote' \" $HOME; * & %PATH%";
      const cwd = NodeOS.tmpdir();
      const script = `
        const fs = require('node:fs');
        const input = fs.readFileSync(0, 'utf8');
        fs.writeSync(1, JSON.stringify([input, process.cwd(), process.env.SPAWN_WORKER_TEST, process.argv[1]]) + '\\n');
        fs.writeSync(1, 'a'.repeat(1024 * 1024));
        fs.writeSync(2, 'b'.repeat(1024 * 1024));
      `;
      for (let i = 0; i < 3; i++) {
        const child = yield* spawner.spawn(
          node(script, [literal], {
            cwd,
            env: { SPAWN_WORKER_TEST: "inherited value" },
            extendEnv: true,
            stdin: Stream.encodeText(Stream.make("stdin value")),
          }),
        );
        const [stdout, stderr, code] = yield* Effect.all(
          [text(child.stdout), text(child.stderr), child.exitCode],
          { concurrency: "unbounded" },
        );
        expect(stdout).toBe(
          JSON.stringify(["stdin value", NodePath.resolve(cwd), "inherited value", literal]) +
            "\n" +
            "a".repeat(1024 * 1024),
        );
        expect(stderr).toBe("b".repeat(1024 * 1024));
        expect(code).toBe(0);
      }
      // The launcher threads already exist, so this needs the server's environment at launch time.
      process.env.SPAWN_WORKER_LATE = "set after start";
      yield* Effect.gen(function* () {
        const late = yield* spawner.spawn(
          node("process.stdout.write(process.env.SPAWN_WORKER_LATE)"),
        );
        expect(yield* text(late.stdout)).toBe("set after start");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            delete process.env.SPAWN_WORKER_LATE;
          }),
        ),
      );
      const extra = yield* spawner.spawn(
        node("require('node:fs').writeSync(3, 'fd3 value')", [], {
          additionalFds: { fd3: { type: "output" } },
        }),
      );
      const [fd3, extraCode] = yield* Effect.all([text(extra.getOutputFd(3)), extra.exitCode], {
        concurrency: "unbounded",
      });
      expect(fd3).toBe("fd3 value");
      expect(extraCode).toBe(0);
      const reader = yield* spawner.spawn(
        node("process.stdin.on('end', () => process.stdout.write('eof')).resume()"),
      );
      yield* Stream.fail("abandoned input").pipe(Stream.run(reader.stdin), Effect.ignore);
      expect(yield* text(reader.stdout)).toBe("eof");
      const pipeline = node("process.stdout.write('piped')").pipe(
        ChildProcess.pipeTo(
          node("process.stdin.on('data', (d) => process.stdout.write(String(d).toUpperCase()))"),
        ),
      );
      const piped = yield* spawner.spawn(pipeline);
      expect(yield* text(piped.stdout)).toBe("PIPED");
      expect(yield* piped.exitCode).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("delivers EOF when a Windows fd 3 input pipe is destroyed", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        node(
          "const input = require('node:fs').readFileSync(3); process.exit(input.length ? 1 : 23)",
          [],
          {
            additionalFds: { fd3: { type: "input" } },
          },
        ),
      );
      yield* Stream.fail("abandoned input").pipe(Stream.run(child.getInputFd(3)), Effect.ignore);
      expect(yield* child.exitCode).toBe(23);
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
  );

  it.live("reports launch errors and exit codes, and keeps launching after either", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const missing = yield* spawner
        .spawn(ChildProcess.make("t3-missing-command-25245"))
        .pipe(Effect.result);
      expect(Result.isFailure(missing)).toBe(true);
      if (Result.isFailure(missing)) expect(missing.failure.reason._tag).toBe("NotFound");
      const failed = yield* spawner.spawn(node("process.exit(23)"));
      expect(yield* failed.exitCode).toBe(23);
      const healthy = yield* spawner.spawn(node("process.stdout.write('ok')"));
      expect(yield* text(healthy.stdout)).toBe("ok");
      expect(yield* healthy.exitCode).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("a short child's output ends while a sibling launched beside it still runs", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const untilStdin =
        "process.stdout.write('ready');process.stdin.once('data',()=>process.exit(0))";
      // Workers that own a child stay alive, as beside a running agent, so each round's two
      // launches land on two warm workers at once.
      yield* Effect.all(
        Array.from({ length: 4 }, () =>
          Effect.gen(function* () {
            const holder = yield* spawner.spawn(node(untilStdin));
            expect(yield* holder.stdout.pipe(Stream.take(1), text)).toBe("ready");
          }),
        ),
        { concurrency: "unbounded" },
      );
      for (let round = 0; round < 20; round++) {
        const [sibling, output] = yield* Effect.all(
          [
            spawner.spawn(node(untilStdin, [], { stdin: { stream: Stream.never } })),
            spawner
              .spawn(node("process.stdout.write('ok')"))
              .pipe(Effect.flatMap((child) => text(child.stdout))),
          ],
          { concurrency: "unbounded" },
        );
        expect(output).toBe("ok");
        expect(yield* sibling.isRunning).toBe(true);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("cancels a queued Windows launch without posting it to the worker", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const eof = yield* Deferred.make<Uint8Array>();
      const holder = yield* spawner
        .spawn(
          node("process.stdin.resume()", [], {
            stdin: Stream.fromEffect(Deferred.await(eof)),
          }),
        )
        .pipe(shortBackground);
      let dispatched = false;
      const waiting = yield* spawner.spawn(node("process.exit(1)")).pipe(
        Effect.provideService(WindowsSpawnHint, {
          kind: "short-bg",
          onDispatch: () => {
            dispatched = true;
          },
        }),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Fiber.interrupt(waiting);
      yield* Deferred.succeed(eof, new Uint8Array());
      expect(yield* holder.exitCode).toBe(0);
      const next = yield* spawner.spawn(node("process.exit(0)")).pipe(shortBackground);
      expect(yield* next.exitCode).toBe(0);
      expect(dispatched).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(HostProcess.Platform, "win32"),
    ),
  );

  it.live("kills running commands, detached or not, and on scope interruption", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      for (const detached of [true, false]) {
        const child = yield* spawner.spawn(
          node("process.stdout.write(String(process.pid));process.stdin.resume()", [], {
            detached,
          }),
        );
        const pid = yield* child.stdout.pipe(Stream.take(1), text);
        expect(Number(pid)).toBe(child.pid);
        yield* child.kill();
        expect(yield* child.isRunning).toBe(false);
      }
      const started = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
      const running = yield* Effect.gen(function* () {
        const scoped = yield* spawner.spawn(node("process.stdin.resume()"));
        yield* Deferred.succeed(started, scoped);
        return yield* Effect.never;
      }).pipe(Effect.scoped, Effect.forkChild);
      const scoped = yield* Deferred.await(started);
      yield* Fiber.interrupt(running);
      expect(yield* scoped.isRunning).toBe(false);
      // Direct callers such as the Claude adapter pass an AbortSignal, which cannot cross to a worker.
      const direct = SpawnWorker.spawnPiped(process.execPath, ["-e", "process.stdin.resume()"], {
        signal: AbortSignal.abort(),
      });
      const canceled = new Promise((resolve) => direct.once("error", resolve));
      expect(yield* Effect.promise(() => canceled)).toMatchObject({ code: "ABORT_ERR" });
      expect(direct.spawned).toBe(false);
      // Windows has no process groups. Node ends a non-detached grandchild with its parent, but a
      // detached one, like a CLI's background shell, outlives it unless the kill ends the tree.
      if (HostProcess.Platform.defaultValue() === "win32") {
        const cli = SpawnWorker.spawnPiped(
          process.execPath,
          [
            "-e",
            "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{detached:true,stdio:'ignore'});process.stdout.write(String(c.pid));process.stdin.resume()",
          ],
          {},
        );
        const grandchild = yield* Effect.promise(
          () =>
            new Promise<number>((resolve) =>
              cli.stdout.once("data", (pid) => resolve(Number(String(pid)))),
            ),
        );
        const cliExited = new Promise((resolve) => cli.once("exit", resolve));
        cli.kill();
        yield* Effect.promise(() => cliExited);
        const survived = (() => {
          try {
            return process.kill(grandchild, 0);
          } catch {
            return false;
          }
        })();
        if (survived) process.kill(grandchild);
        expect(survived).toBe(false);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("does not leak Windows admission across 32 exit, destroy, EOF and close sequences", () =>
    Effect.gen(function* () {
      using _post = vi
        .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
        .mockImplementation(function (this: NodeWorkerThreads.Worker, message: WorkerReply) {
          if (message.type === "spawn") {
            queueMicrotask(() =>
              this.emit("message", { type: "spawn", id: message.id, pid: 100_000 + message.id }),
            );
          }
        });
      for (let round = 0; round < 33; round++) {
        const child = yield* spawnShortBackground("", "C:\\workspace\\closed-scope");
        yield* Effect.promise(() => once(child, "spawn"));
        const launcher = child.worker!.worker;
        const closed = once(child, "close");
        launcher.emit("message", { type: "exit", id: child.id, code: 0, signal: null });
        expect(child.stdout.readableEnded).toBe(false);
        child.stdout.destroy();
        child.stderr.destroy();
        launcher.emit("message", { type: "eof", id: child.id, fd: 1 });
        launcher.emit("message", { type: "eof", id: child.id, fd: 2 });
        launcher.emit("message", { type: "close", id: child.id });
        expect(yield* Effect.promise(() => closed)).toEqual([0, null]);
      }
    }),
  );

  it.live(
    "releases the Windows short lane after the drain grace but keeps the checkout until native close",
    () =>
      Effect.gen(function* () {
        let grandchildPid = 0;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (grandchildPid > 0) {
              try {
                process.kill(grandchildPid, "SIGKILL");
              } catch {}
            }
          }),
        );
        const checkout = "C:\\workspace\\orphan-drain";
        const child = yield* spawnShortBackground(
          "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{detached:true,stdio:['ignore',1,2]});c.unref();process.stdout.write(String(c.pid)+'\\n');process.exit(0);",
          checkout,
        );
        grandchildPid = yield* Effect.promise(
          () =>
            new Promise<number>((resolve) =>
              child.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
            ),
        );
        yield* Effect.promise(() =>
          child.exited
            ? Promise.resolve()
            : new Promise<void>((resolve) => child.once("exit", () => resolve())),
        );
        expect(child.exited).toBe(true);
        expect(child.closed).toBe(false);

        const closed = once(child, "close");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          child.stdout.destroy();
          child.stderr.destroy();
          const next = yield* spawnShortBackground("process.exit(23)");
          expect(next.worker).toBeUndefined();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(200));
          expect(yield* Effect.promise(() => once(next, "close"))).toEqual([23, null]);
          expect(child.closed).toBe(false);
          const fenced = yield* spawnShortBackground("process.exit(0)", checkout);
          expect(yield* Effect.promise(() => once(fenced, "error"))).toEqual([
            expect.objectContaining({ code: "EBUSY" }),
          ]);
          process.kill(grandchildPid, "SIGKILL");
          grandchildPid = 0;
          expect(yield* Effect.promise(() => closed)).toEqual([0, null]);
          const afterClose = yield* spawnShortBackground("process.exit(0)", checkout);
          expect(yield* Effect.promise(() => once(afterClose, "close"))).toEqual([0, null]);
        } finally {
          vi.useRealTimers();
        }
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
