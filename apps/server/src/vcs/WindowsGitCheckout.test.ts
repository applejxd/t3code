import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { windowsGitCheckout } from "./WindowsGitCheckout.ts";

it.effect.each([false, true])("uses the same checkout before init and add (bare: %s)", (bare) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const cwd = bare ? path.join(parent, "remote.git") : parent;
    if (bare) {
      yield* fs.makeDirectory(path.join(parent, ".git"));
      yield* fs.makeDirectory(cwd);
    }
    const expected = bare ? cwd : path.join(cwd, ".git");
    assert.strictEqual(
      yield* windowsGitCheckout(fs, path, cwd, bare ? ["init", "--bare"] : ["init"], undefined),
      expected,
    );
    assert.strictEqual(
      yield* windowsGitCheckout(
        fs,
        path,
        cwd,
        bare ? ["--bare", "add", "--all"] : ["add", "--all"],
        undefined,
      ),
      expected,
    );
    if (bare) {
      assert.strictEqual(
        yield* windowsGitCheckout(
          fs,
          path,
          parent,
          ["-C", "remote.git", "--bare", "config", "--local", "core.logAllRefUpdates", "true"],
          undefined,
        ),
        expected,
      );
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
