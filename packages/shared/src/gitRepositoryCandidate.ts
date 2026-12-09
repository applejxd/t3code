import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as HostProcess from "./HostProcess.ts";

const repositoryOverrides = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
]);
const bareRepositoryMarkers = ["objects", "refs", "reftable", "commondir", "config"];

// Symlinks can put cwd outside root; then inspect cwd alone.
export function foldersBelowRoot(path: Path.Path, cwd: string, rootPath: string): string[] {
  const relative = path.relative(path.resolve(rootPath), path.resolve(cwd));
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return [cwd];
  }
  return Array.from({ length: relative.split(path.sep).length }, (_, levelsUp) =>
    path.resolve(cwd, ...Array<string>(levelsUp).fill("..")),
  );
}

/** False は FS で不在を確認できた場合だけ。Git 自身による信頼・構成検証の代わりではない。 */
export const hasGitRepositoryCandidate = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Effect.fn.Return<boolean> {
  const hostPlatform = yield* HostProcess.Platform;
  if (
    env !== undefined &&
    Object.entries(env).some(
      ([key, value]) =>
        value !== undefined &&
        value !== "" &&
        repositoryOverrides.has(hostPlatform === "win32" ? key.toUpperCase() : key),
    )
  )
    return true;

  const isMissing = (cause: Cause.Cause<PlatformError.PlatformError>) => {
    const failure = Cause.squash(cause);
    return PlatformError.isPlatformError(failure) && failure.reason._tag === "NotFound";
  };
  const entryPresentOrUnreadable = (target: string) =>
    fileSystem.lstat(target).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause).pipe(Effect.orDie)
          : Effect.succeed(!isMissing(cause)),
      ),
    );

  const present = yield* fileSystem.stat(cwd).pipe(
    Effect.map((info) => (info.type === "Directory" ? ("directory" as const) : ("other" as const))),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause).pipe(Effect.orDie)
        : Effect.succeed(isMissing(cause) ? ("missing" as const) : ("other" as const)),
    ),
  );
  if (present === "missing") return false;
  if (present !== "directory") return true;

  const resolvedCwd = path.resolve(cwd);
  const physicalCwd = yield* fileSystem
    .realPath(resolvedCwd)
    .pipe(Effect.orElseSucceed(() => resolvedCwd));
  const rootsToWalk = physicalCwd === resolvedCwd ? [physicalCwd] : [physicalCwd, resolvedCwd];
  const checked = new Set<string>();
  for (const startDir of rootsToWalk) {
    let current = startDir;
    while (!checked.has(current)) {
      checked.add(current);
      if (yield* entryPresentOrUnreadable(path.join(current, ".git"))) return true;
      if (yield* entryPresentOrUnreadable(path.join(current, "HEAD"))) {
        for (const marker of bareRepositoryMarkers) {
          if (yield* entryPresentOrUnreadable(path.join(current, marker))) return true;
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return false;
});
