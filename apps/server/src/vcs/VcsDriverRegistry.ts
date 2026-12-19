import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const encodeLayoutToken = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

import type { VcsDriverKind, VcsError, VcsRepositoryIdentity } from "@t3tools/contracts";
import { VcsUnsupportedOperationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isMissingExecutable } from "@t3tools/source-control-core/server/discovery";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  foldersBelowRoot,
  hasGitRepositoryCandidate,
} from "@t3tools/shared/gitRepositoryCandidate";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const DETECTION_CACHE_CAPACITY = 2_048;
// Cached hits still stat disk, so the TTL bounds only undetectable changes.
const DETECTION_CACHE_TTL = Duration.minutes(5);

export interface VcsDriverResolveInput {
  readonly cwd: string;
  readonly requestedKind?: VcsDriverKind | "auto";
}

export interface VcsDriverHandle {
  readonly kind: VcsDriverKind;
  readonly repository: VcsRepositoryIdentity;
  readonly layoutToken: string;
  readonly driver: VcsDriver.VcsDriver["Service"];
}

export class VcsDriverRegistry extends Context.Service<
  VcsDriverRegistry,
  {
    readonly get: (kind: VcsDriverKind) => Effect.Effect<VcsDriver.VcsDriver["Service"], VcsError>;
    readonly detect: (
      input: VcsDriverResolveInput,
    ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
    readonly detectVerified: (
      input: VcsDriverResolveInput,
    ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
    readonly resolve: (input: VcsDriverResolveInput) => Effect.Effect<VcsDriverHandle, VcsError>;
  }
>()("t3/vcs/VcsDriverRegistry") {}

function normalizeDetectionKind(requestedKind: VcsDriverKind | "auto"): VcsDriverKind {
  return requestedKind === "auto" || requestedKind === "unknown" ? "git" : requestedKind;
}

function detectionCacheKey(cwd: string, kind: VcsDriverKind): string {
  return `${kind}\0${cwd}`;
}

function parseDetectionCacheKey(key: string): {
  readonly cwd: string;
  readonly kind: VcsDriverKind;
} {
  const separatorIndex = key.indexOf("\0");
  return {
    kind: key.slice(0, separatorIndex) as VcsDriverKind,
    cwd: key.slice(separatorIndex + 1),
  };
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const projectConfig = yield* VcsProjectConfig.VcsProjectConfig;
  const git = yield* GitVcsDriver.makeVcsDriver;
  const drivers: Partial<Record<VcsDriverKind, VcsDriver.VcsDriver["Service"]>> = {
    git,
  };

  const get: VcsDriverRegistry["Service"]["get"] = (kind) => {
    const driver = drivers[kind];
    if (!driver) {
      return Effect.fail(
        new VcsUnsupportedOperationError({
          operation: "VcsDriverRegistry.get",
          kind,
          detail: `No ${kind} VCS driver is registered.`,
        }),
      );
    }
    return Effect.succeed(driver);
  };

  const statToken = Effect.fnUntraced(function* (target: string) {
    const info = yield* fileSystem.lstat(target).pipe(Effect.option);
    if (Option.isNone(info)) return null;
    const { type, dev, ino, mode, uid, mtime, birthtime, size } = info.value;
    // Directory contents (HEAD/index updates) are not changes to checkout identity.
    return `${type}:${dev}:${Option.getOrNull(ino)}:${mode}:${Option.getOrNull(uid)}:${Option.getOrNull(
      birthtime,
    )?.getTime()}:${type === "Directory" ? "" : `${Option.getOrNull(mtime)?.getTime()}:${size}`}`;
  });

  const readDiskToken = Effect.fnUntraced(function* (
    cwd: string,
    repository: VcsRepositoryIdentity,
  ) {
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.option);
    if (Option.isNone(physicalCwd)) return null;
    const dotGit = path.join(repository.rootPath, ".git");
    const common =
      repository.metadataPath === null
        ? dotGit
        : path.resolve(physicalCwd.value, repository.metadataPath);
    const entries = yield* Effect.forEach(
      foldersBelowRoot(path, physicalCwd.value, repository.rootPath),
      (folder) => statToken(path.join(folder, ".git")),
    );
    const info = yield* fileSystem.stat(dotGit).pipe(Effect.option);
    const link =
      Option.isSome(info) && info.value.type === "File" && info.value.size <= 16_384n
        ? yield* fileSystem.readFileString(dotGit).pipe(Effect.option)
        : Option.none();
    const target = Option.getOrUndefined(link)?.match(/^gitdir: (.+)\r?\n?$/u)?.[1];
    const gitDir = target === undefined ? dotGit : path.resolve(repository.rootPath, target);
    const commonFile = path.join(gitDir, "commondir");
    return encodeLayoutToken([
      physicalCwd.value,
      entries,
      Option.getOrNull(link),
      yield* statToken(gitDir),
      yield* statToken(commonFile),
      yield* statToken(common),
      yield* statToken(path.join(common, "config")),
      yield* statToken(path.join(gitDir, "config.worktree")),
    ]);
  });

  type Detection =
    | { readonly kind: "present"; readonly handle: VcsDriverHandle }
    | { readonly kind: "absent" | "unrecognized" }
    | { readonly kind: "unavailable" | "rejected"; readonly error: VcsError };

  const probeDetection = Effect.fnUntraced(function* (key: string): Effect.fn.Return<Detection> {
    const { cwd, kind } = parseDetectionCacheKey(key);
    if (kind === "git" && !(yield* hasGitRepositoryCandidate(fileSystem, path, cwd))) {
      return { kind: "absent" };
    }
    return yield* get(kind).pipe(
      Effect.flatMap((driver) =>
        driver.detectRepository(cwd).pipe(
          Effect.flatMap((repository) =>
            repository === null
              ? Effect.succeed<Detection>({ kind: "unrecognized" })
              : readDiskToken(cwd, repository).pipe(
                  Effect.map((layoutToken): Detection => ({
                    kind: "present",
                    handle: { kind, driver, repository, layoutToken: layoutToken ?? "" },
                  })),
                ),
          ),
        ),
      ),
      Effect.catch((error): Effect.Effect<Detection> =>
        Effect.succeed({
          kind:
            error._tag === "VcsRepositoryDetectionError" ||
            (error._tag === "VcsProcessExitError" &&
              error.operation === GitVcsDriver.WORK_TREE_PROBE_OPERATION)
              ? "rejected"
              : "unavailable",
          error,
        }),
      ),
    );
  });
  const verifiedDetections = yield* Cache.makeWith(probeDetection, {
    capacity: DETECTION_CACHE_CAPACITY,
    timeToLive: () => Duration.zero,
  });
  // Checkpoint preparation must not wait on a cancellable speculative probe.
  const readVerifiedDetection = (key: string) =>
    Effect.flatMap(VcsProcess.CheckpointPreparation, (preparing) =>
      preparing ? probeDetection(key) : Cache.get(verifiedDetections, key),
    );
  const isPosixMissingExecutable = (error: VcsError) =>
    platform !== "win32" && isMissingExecutable(error);
  // Display can reuse a layout, but protected Git config can change without touching it.
  const detectionCache = yield* Cache.makeWith(
    (key: string) => Cache.get(verifiedDetections, key),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: (exit) =>
        exit._tag === "Failure"
          ? Duration.zero
          : exit.value.kind === "present"
            ? DETECTION_CACHE_TTL
            : exit.value.kind === "unavailable"
              ? isPosixMissingExecutable(exit.value.error)
                ? Duration.zero
                : Duration.seconds(3)
              : Duration.millis(500),
    },
  );

  const resolveDetectionKey = Effect.fnUntraced(function* (input: VcsDriverResolveInput) {
    const kind = normalizeDetectionKind(yield* projectConfig.resolveKind(input));
    return detectionCacheKey(path.resolve(input.cwd), kind);
  });
  const detectedHandle = (detection: Detection) => {
    if (detection.kind === "unavailable" || detection.kind === "rejected")
      return Effect.fail(detection.error);
    return Effect.succeed(detection.kind === "present" ? detection.handle : null);
  };
  const detectVerified: VcsDriverRegistry["Service"]["detectVerified"] = Effect.fn(
    "VcsDriverRegistry.detectVerified",
  )(function* (input) {
    const key = yield* resolveDetectionKey(input);
    return yield* detectedHandle(yield* readVerifiedDetection(key));
  });
  const detect = Effect.fn("VcsDriverRegistry.detect")(function* (input: VcsDriverResolveInput) {
    const key = yield* resolveDetectionKey(input);
    if (yield* VcsProcess.CheckpointPreparation)
      return yield* detectedHandle(yield* probeDetection(key));
    let cached = yield* Cache.get(detectionCache, key);
    const changed =
      cached.kind === "present"
        ? (yield* readDiskToken(input.cwd, cached.handle.repository)) !== cached.handle.layoutToken
        : cached.kind === "absent" &&
          (yield* hasGitRepositoryCandidate(fileSystem, path, input.cwd));
    if (changed) {
      yield* Cache.invalidateWhen(detectionCache, key, (entry) => entry === cached);
      cached = yield* Cache.get(detectionCache, key);
    }
    return yield* detectedHandle(cached);
  });

  // Display keeps the POSIX missing-executable fallback; verified detection retains the error.
  const detectOrNone: VcsDriverRegistry["Service"]["detect"] = (input) =>
    detect(input).pipe(
      Effect.catchTags({
        VcsRepositoryDetectionError: () => Effect.succeed(null),
        VcsProcessExitError: (error) =>
          error.operation === GitVcsDriver.WORK_TREE_PROBE_OPERATION
            ? Effect.succeed(null)
            : Effect.fail(error),
        VcsProcessSpawnError: (error) =>
          isPosixMissingExecutable(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );

  const resolve: VcsDriverRegistry["Service"]["resolve"] = Effect.fn("VcsDriverRegistry.resolve")(
    function* (input) {
      const detected = yield* detectVerified(input);
      if (detected) {
        return detected;
      }

      const requestedKind = input.requestedKind ?? "auto";
      return yield* new VcsUnsupportedOperationError({
        operation: "VcsDriverRegistry.resolve",
        kind: requestedKind === "auto" ? "unknown" : requestedKind,
        detail:
          requestedKind === "auto"
            ? `No supported VCS repository was detected at ${input.cwd}.`
            : `No ${requestedKind} repository was detected at ${input.cwd}.`,
      });
    },
  );

  return VcsDriverRegistry.of({
    get,
    detect: detectOrNone,
    detectVerified,
    resolve,
  });
});

export const layer = Layer.effect(VcsDriverRegistry, make).pipe(
  Layer.provide(VcsProjectConfig.layer),
);
