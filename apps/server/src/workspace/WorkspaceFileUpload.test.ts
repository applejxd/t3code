// oxlint-disable effecttsgo/node-builtin-import -- upload integration tests verify raw files and permissions on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import {
  WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX,
  issueWorkspaceFileUploadUrl,
  storeWorkspaceFileUpload,
  validateWorkspaceFileUploadToken,
} from "./WorkspaceFileUpload.ts";

const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-workspace-";
const layerKnownWorkspacesTest = Layer.succeed(
  KnownWorkspaces.KnownWorkspaces,
  KnownWorkspaces.KnownWorkspaces.of({
    contains: (realPath) => Effect.succeed(!realPath.includes(UNKNOWN_WORKSPACE_PREFIX)),
    assertContains: (cwd) =>
      cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
        ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
        : Effect.void,
  }),
);

const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(AssetSigner.layer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerWorkspaceFileSystem),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-upload-test-",
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("WorkspaceFileUpload", () => {
  it.effect(
    "issues signed URLs and streams binary, nested, and empty files into the workspace",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-upload-root-" });

        const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const issued = yield* issueWorkspaceFileUploadUrl({
          cwd: root,
          relativePath: "dist/assets/logo.png",
          sizeBytes: payload.byteLength,
        });
        expect(issued.relativeUrl.startsWith(`${WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX}/`)).toBe(true);

        const token = issued.relativeUrl.slice(`${WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX}/`.length);
        const claims = yield* validateWorkspaceFileUploadToken(token);
        expect(claims).not.toBeNull();
        const stored = yield* storeWorkspaceFileUpload(
          claims!,
          Stream.make(payload.subarray(0, 3), payload.subarray(3)),
        );
        expect(stored).toEqual({ ok: true, relativePath: "dist/assets/logo.png" });

        const written = yield* fileSystem.readFile(NodePath.join(root, "dist/assets/logo.png"));
        expect([...written]).toEqual([...payload]);

        // Empty file (0 bytes)
        const emptyIssued = yield* issueWorkspaceFileUploadUrl({
          cwd: root,
          relativePath: "empty.txt",
          sizeBytes: 0,
        });
        const emptyToken = emptyIssued.relativeUrl.slice(
          `${WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX}/`.length,
        );
        const emptyClaims = yield* validateWorkspaceFileUploadToken(emptyToken);
        const emptyStored = yield* storeWorkspaceFileUpload(emptyClaims!, Stream.empty);
        expect(emptyStored).toEqual({ ok: true, relativePath: "empty.txt" });
        expect((yield* fileSystem.readFile(NodePath.join(root, "empty.txt"))).byteLength).toBe(0);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects size mismatches and removes partial files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-upload-mismatch-" });

      const issued = yield* issueWorkspaceFileUploadUrl({
        cwd: root,
        relativePath: "report.html",
        sizeBytes: 4,
      });
      const token = issued.relativeUrl.slice(`${WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateWorkspaceFileUploadToken(token);
      const result = yield* storeWorkspaceFileUpload(
        claims!,
        Stream.make(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(400);
      }

      const remaining = yield* fileSystem.readDirectory(root);
      expect(remaining).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects path traversal, .git writes, and unknown workspaces", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-upload-guard-" });
      const unknownRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: UNKNOWN_WORKSPACE_PREFIX,
      });

      const traversal = yield* issueWorkspaceFileUploadUrl({
        cwd: root,
        relativePath: "../escape.txt",
        sizeBytes: 3,
      }).pipe(Effect.flip);
      expect(traversal._tag).toBe("WorkspacePathOutsideRootError");

      const gitWrite = yield* issueWorkspaceFileUploadUrl({
        cwd: root,
        relativePath: ".git/config",
        sizeBytes: 3,
      }).pipe(Effect.flip);
      expect(gitWrite._tag).toBe("WorkspaceFilePathEscapeError");

      const unknown = yield* issueWorkspaceFileUploadUrl({
        cwd: unknownRoot,
        relativePath: "file.txt",
        sizeBytes: 3,
      }).pipe(Effect.flip);
      expect(unknown._tag).toBe("UnknownWorkspaceError");

      // Rejects uploading onto an existing directory.
      yield* fileSystem.makeDirectory(NodePath.join(root, "existing-dir"), { recursive: true });
      const ontoDir = yield* issueWorkspaceFileUploadUrl({
        cwd: root,
        relativePath: "existing-dir",
        sizeBytes: 3,
      }).pipe(Effect.flip);
      expect(ontoDir._tag).toBe("WorkspacePathNotFileError");

      // Preserves existing file permissions on overwrite.
      const platform = yield* HostProcess.Platform;
      const scriptPath = NodePath.join(root, "run.sh");
      yield* fileSystem.writeFileString(scriptPath, "#!/bin/sh\necho old\n");
      if (platform !== "win32") {
        NodeFS.chmodSync(scriptPath, 0o755);
      }
      const nextContent = new TextEncoder().encode("#!/bin/sh\necho new\n");
      const overwriteIssued = yield* issueWorkspaceFileUploadUrl({
        cwd: root,
        relativePath: "run.sh",
        sizeBytes: nextContent.byteLength,
      });
      const overwriteToken = overwriteIssued.relativeUrl.slice(
        `${WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX}/`.length,
      );
      const overwriteClaims = yield* validateWorkspaceFileUploadToken(overwriteToken);
      const overwriteResult = yield* storeWorkspaceFileUpload(
        overwriteClaims!,
        Stream.make(nextContent),
      );
      expect(overwriteResult).toEqual({ ok: true, relativePath: "run.sh" });
      expect(yield* fileSystem.readFileString(scriptPath)).toBe("#!/bin/sh\necho new\n");
      if (platform !== "win32") {
        expect(NodeFS.statSync(scriptPath).mode & 0o777).toBe(0o755);
      }
    }).pipe(Effect.provide(layerTest)),
  );
});
