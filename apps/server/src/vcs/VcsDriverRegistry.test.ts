import { assert, it, describe } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import {
  VcsProcessExitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as VcsProcess from "./VcsProcess.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const normalizeGitArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args[0] === "-C" && args.length >= 2 ? args.slice(2) : args;

const DETECT_COMMAND = "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir";

describe("VcsDriverRegistry", () => {
  const makeDiskBackedLayer = (
    rootDir: string,
    calls: string[],
    onProbe?: () => VcsProcessTimeoutError | VcsProcessExitError | VcsProcessSpawnError | undefined,
  ) =>
    VcsDriverRegistry.layer.pipe(
      Layer.provide(
        Layer.effect(
          VcsProcess.VcsProcess,
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            return VcsProcess.VcsProcess.of({
              run: (input) =>
                Effect.gen(function* () {
                  const command = normalizeGitArgs(input.args).join(" ");
                  calls.push(command);
                  let repoDir: string | null = input.cwd;
                  while (repoDir !== null && !(yield* fs.exists(path.join(repoDir, ".git")))) {
                    repoDir = repoDir === rootDir ? null : path.dirname(repoDir);
                  }
                  if (repoDir === null) {
                    return {
                      ...processOutput(""),
                      exitCode: ChildProcessSpawner.ExitCode(128),
                      stderr: "fatal: not a git repository",
                    };
                  }
                  if (command === DETECT_COMMAND) {
                    const failed = onProbe?.();
                    if (failed) return yield* failed;
                    return processOutput(
                      `true\n${repoDir}\n${path.relative(input.cwd, path.join(repoDir, ".git"))}\n`,
                    );
                  }
                  return processOutput("");
                }).pipe(Effect.catchTags({ PlatformError: Effect.die })),
            });
          }),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

  it.effect("shares a timed-out probe without reporting a checkpoint as non-Git", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-backoff-" });
      yield* fs.makeDirectory(path.join(cwd, ".git"));
      const calls: string[] = [];
      const timeout = new VcsProcessTimeoutError({
        operation: "GitVcsDriver.detectRepository",
        command: "git",
        cwd,
        timeoutMs: 5_000,
      });
      let failing = true;
      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const [display, checkpoint] = yield* Effect.all(
          [
            registry.detect({ cwd }).pipe(Effect.result),
            registry.detectVerified({ cwd, requestedKind: "git" }).pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        assert.deepEqual(display, Result.fail(timeout));
        assert.deepEqual(checkpoint, Result.fail(timeout));
        assert.equal(calls.length, 1);
        failing = false;
        yield* TestClock.adjust("4 seconds");
        assert.equal((yield* registry.detectVerified({ cwd }))?.repository.rootPath, cwd);
        assert.equal(calls.length, 2);
      }).pipe(
        Effect.provide(makeDiskBackedLayer(cwd, calls, () => (failing ? timeout : undefined))),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each(["linux", "win32"] as const)(
    "treats missing Git as absence only on POSIX: %s",
    (platform) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const missing = new VcsProcessSpawnError({
          operation: "GitVcsDriver.detectRepository",
          command: "git",
          cwd,
          cause: PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
          }),
        });
        const calls: string[] = [];
        let available = false;
        yield* Effect.gen(function* () {
          const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
          assert.isNull(yield* registry.detectVerified({ cwd }));
          assert.lengthOf(calls, 0);
          yield* fs.makeDirectory(path.join(cwd, ".git"));
          const expected = platform === "win32" ? Result.fail(missing) : Result.succeed(null);
          const driver = yield* registry.get("git");
          assert.deepEqual(yield* driver.detectRepository(cwd).pipe(Effect.result), expected);
          assert.deepEqual(yield* registry.detectVerified({ cwd }).pipe(Effect.result), expected);
          assert.deepEqual(yield* registry.detect({ cwd }).pipe(Effect.result), expected);
          available = true;
          if (platform === "win32") {
            assert.deepEqual(
              yield* registry.detect({ cwd }).pipe(Effect.result),
              Result.fail(missing),
            );
            yield* TestClock.adjust("4 seconds");
          }
          assert.equal((yield* registry.detect({ cwd }))?.repository.rootPath, cwd);
        }).pipe(
          Effect.provide(makeDiskBackedLayer(cwd, calls, () => (available ? undefined : missing))),
          Effect.provideService(HostProcess.Platform, platform),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rechecks Git trust after a successful display lookup without a layout change", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-trust-" });
      yield* fs.makeDirectory(path.join(cwd, ".git"));
      const calls: string[] = [];
      let trustFailure: VcsProcessExitError | undefined;
      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        assert.equal((yield* registry.detect({ cwd }))?.repository.rootPath, cwd);
        assert.equal((yield* registry.detectVerified({ cwd }))?.repository.rootPath, cwd);
        trustFailure = new VcsProcessExitError({
          operation: "GitVcsDriver.probeWorkTree",
          command: "git rev-parse",
          cwd,
          exitCode: 128,
          detail: "fatal: detected dubious ownership",
        });
        assert.equal((yield* registry.detect({ cwd }))?.repository.rootPath, cwd);
        assert.deepEqual(
          yield* registry.detectVerified({ cwd }).pipe(Effect.result),
          Result.fail(trustFailure),
        );
        assert.deepEqual(
          yield* registry.resolve({ cwd }).pipe(Effect.result),
          Result.fail(trustFailure),
        );
        assert.equal(calls.length, 4);
      }).pipe(Effect.provide(makeDiskBackedLayer(cwd, calls, () => trustFailure)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("detects a repository created after a negative lookup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
      const calls: string[] = [];

      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        assert.equal(yield* registry.detect({ cwd: repoDir }), null);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 0);

        yield* fs.makeDirectory(path.join(repoDir, ".git"));

        const [preparation, foreground] = yield* Effect.all(
          [
            registry
              .detect({ cwd: repoDir })
              .pipe(Effect.provideService(VcsProcess.CheckpointPreparation, true)),
            registry.detect({ cwd: repoDir, requestedKind: "git" }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(preparation?.repository.rootPath, repoDir);
        assert.equal(foreground?.repository.rootPath, repoDir);
        assert.equal((yield* registry.resolve({ cwd: repoDir })).repository.rootPath, repoDir);
        assert.equal(calls.filter((call) => call === DETECT_COMMAND).length, 3);
      }).pipe(Effect.provide(makeDiskBackedLayer(repoDir, calls)));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
