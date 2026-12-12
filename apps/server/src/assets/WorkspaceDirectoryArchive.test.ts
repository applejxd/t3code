// oxlint-disable effecttsgo/node-builtin-import -- archive extraction assertions inspect raw filesystem entries and zip streams.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import yauzl from "yauzl";

import {
  collectDirectoryArchiveEntries,
  streamDirectoryArchive,
} from "./WorkspaceDirectoryArchive.ts";

function unzipBuffer(buffer: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (openErr, zipfile) => {
      if (openErr || !zipfile) {
        reject(openErr ?? new Error("Failed to open ZIP buffer"));
        return;
      }
      const files = new Map<string, Buffer>();
      zipfile.on("error", reject);
      zipfile.on("end", () => resolve(files));
      zipfile.on("entry", (entry) => {
        if (entry.fileName.endsWith("/")) {
          files.set(entry.fileName, Buffer.alloc(0));
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) {
            reject(streamErr ?? new Error("Failed to open ZIP entry stream"));
            return;
          }
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", reject);
          stream.on("end", () => {
            files.set(entry.fileName, Buffer.concat(chunks));
            zipfile.readEntry();
          });
        });
      });
      zipfile.readEntry();
    });
  });
}

describe("WorkspaceDirectoryArchive", () => {
  it.effect(
    "archives nested files, empty files, empty folders, and UTF-8 names while skipping .git and symlinks",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-zip-test-" });
        const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-zip-outside-" });

        yield* fileSystem.writeFileString(NodePath.join(root, "index.html"), "<h1>Report</h1>\n");
        yield* fileSystem.makeDirectory(NodePath.join(root, "assets"), { recursive: true });
        yield* fileSystem.writeFile(
          NodePath.join(root, "assets", "data.bin"),
          new Uint8Array([0, 1, 2, 255, 128]),
        );
        yield* fileSystem.writeFileString(NodePath.join(root, "empty.txt"), "");
        yield* fileSystem.writeFileString(NodePath.join(root, "レポート.html"), "<p>日本語</p>");
        yield* fileSystem.makeDirectory(NodePath.join(root, "empty-dir"), { recursive: true });
        yield* fileSystem.makeDirectory(NodePath.join(root, ".git"), { recursive: true });
        yield* fileSystem.writeFileString(NodePath.join(root, ".git", "config"), "[core]\n");
        yield* fileSystem.writeFileString(NodePath.join(outside, "secret.txt"), "secret");
        NodeFS.symlinkSync(
          NodePath.join(outside, "secret.txt"),
          NodePath.join(root, "escape-link.txt"),
        );

        const entries = yield* collectDirectoryArchiveEntries({
          rootDirectory: root,
          isServerInternalPath: () => Effect.succeed(false),
        });
        const chunks = yield* Stream.runCollect(streamDirectoryArchive(entries));
        const zipBuffer = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
        const extracted = yield* Effect.promise(() => unzipBuffer(zipBuffer));

        expect([...extracted.keys()].sort()).toEqual([
          "assets/data.bin",
          "empty-dir/",
          "empty.txt",
          "index.html",
          "レポート.html",
        ]);
        expect(extracted.get("index.html")?.toString("utf8")).toBe("<h1>Report</h1>\n");
        expect([...(extracted.get("assets/data.bin") ?? [])]).toEqual([0, 1, 2, 255, 128]);
        expect(extracted.get("empty.txt")?.byteLength).toBe(0);
        expect(extracted.get("レポート.html")?.toString("utf8")).toBe("<p>日本語</p>");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails with DirectoryArchiveTooLargeError when file count or byte limit is exceeded",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-zip-limit-" });

        yield* fileSystem.writeFileString(NodePath.join(root, "a.txt"), "123456");
        yield* fileSystem.writeFileString(NodePath.join(root, "b.txt"), "789012");

        const tooManyFiles = yield* collectDirectoryArchiveEntries({
          rootDirectory: root,
          isServerInternalPath: () => Effect.succeed(false),
          maxFiles: 1,
        }).pipe(Effect.flip);
        expect(tooManyFiles._tag).toBe("DirectoryArchiveTooLargeError");
        if (tooManyFiles._tag === "DirectoryArchiveTooLargeError") {
          expect(tooManyFiles.reason).toBe("too-many-files");
        }

        const tooManyBytes = yield* collectDirectoryArchiveEntries({
          rootDirectory: root,
          isServerInternalPath: () => Effect.succeed(false),
          maxBytes: 10,
        }).pipe(Effect.flip);
        expect(tooManyBytes._tag).toBe("DirectoryArchiveTooLargeError");
        if (tooManyBytes._tag === "DirectoryArchiveTooLargeError") {
          expect(tooManyBytes.reason).toBe("too-many-bytes");
        }

        // Counts empty directories toward the entry limit too.
        yield* fileSystem.makeDirectory(NodePath.join(root, "empty-1"), { recursive: true });
        yield* fileSystem.makeDirectory(NodePath.join(root, "empty-2"), { recursive: true });
        const tooManyWithDirs = yield* collectDirectoryArchiveEntries({
          rootDirectory: root,
          isServerInternalPath: () => Effect.succeed(false),
          maxFiles: 3,
        }).pipe(Effect.flip);
        expect(tooManyWithDirs._tag).toBe("DirectoryArchiveTooLargeError");

        // Enforces byte cap during streaming as well.
        const entries = yield* collectDirectoryArchiveEntries({
          rootDirectory: root,
          isServerInternalPath: () => Effect.succeed(false),
        });
        const streamTooLarge = yield* Stream.runDrain(
          streamDirectoryArchive(entries, { rootDirectory: root, maxBytes: 4 }),
        ).pipe(Effect.flip);
        expect(streamTooLarge._tag).toBe("DirectoryArchiveTooLargeError");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips unreadable files and directories instead of failing the archive", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-zip-perm-" });
      const readablePath = NodePath.join(root, "readable.txt");
      const unreadablePath = NodePath.join(root, "unreadable.txt");
      const unreadableDir = NodePath.join(root, "locked-dir");
      yield* fileSystem.writeFileString(readablePath, "ok");
      yield* fileSystem.writeFileString(unreadablePath, "secret");
      yield* fileSystem.makeDirectory(unreadableDir, { recursive: true });
      yield* fileSystem.writeFileString(NodePath.join(unreadableDir, "nested.txt"), "hidden");

      const restorePermissions = () => {
        try {
          NodeFS.chmodSync(unreadablePath, 0o644);
        } catch {}
        try {
          NodeFS.chmodSync(unreadableDir, 0o755);
        } catch {}
      };
      yield* Effect.addFinalizer(() => Effect.sync(restorePermissions));

      const platform = yield* HostProcess.Platform;
      if (platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        NodeFS.chmodSync(unreadablePath, 0o000);
        NodeFS.chmodSync(unreadableDir, 0o000);
        const entries = yield* collectDirectoryArchiveEntries({
          rootDirectory: root,
          isServerInternalPath: () => Effect.succeed(false),
        });
        const chunks = yield* Stream.runCollect(
          streamDirectoryArchive(entries, { rootDirectory: root }),
        );
        const extracted = yield* Effect.promise(() =>
          unzipBuffer(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))),
        );
        expect([...extracted.keys()]).toContain("readable.txt");
        expect([...extracted.keys()]).not.toContain("unreadable.txt");
        expect([...extracted.keys()]).not.toContain("locked-dir/nested.txt");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
