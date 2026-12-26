import {
  WORKSPACE_FILE_UPLOAD_URL_TTL_MS,
  type ProjectCreateUploadUrlInput,
  type ProjectCreateUploadUrlResult,
} from "@t3tools/contracts/project";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as AssetSigner from "../assets/AssetSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";

export const WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX = "/api/workspace-files/upload";

class WorkspaceFileUploadSigningKeyError extends Schema.TaggedError<WorkspaceFileUploadSigningKeyError>()(
  "WorkspaceFileUploadSigningKeyError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to load the workspace upload signing key.";
  }
}

const WorkspaceFileUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("workspace-file-upload"),
  cwd: Schema.String,
  relativePath: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
type WorkspaceFileUploadClaims = typeof WorkspaceFileUploadClaims.Type;

const workspaceFileUploadClaimsJson = Schema.fromJsonString(WorkspaceFileUploadClaims);
const decodeWorkspaceFileUploadClaims = Schema.decodeUnknownOption(workspaceFileUploadClaimsJson);
const encodeWorkspaceFileUploadClaims = Schema.encodeSync(workspaceFileUploadClaimsJson);

function decodeClaims(encodedPayload: string): WorkspaceFileUploadClaims | null {
  try {
    return Option.getOrNull(decodeWorkspaceFileUploadClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

export const issueWorkspaceFileUploadUrl = Effect.fn("WorkspaceFileUpload.issueUrl")(function* (
  input: ProjectCreateUploadUrlInput,
) {
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const prepared = yield* workspaceFileSystem.prepareUploadTarget({
    cwd: input.cwd,
    relativePath: input.relativePath,
  });

  const nowMs = yield* Clock.currentTimeMillis;
  const expiresAt = nowMs + WORKSPACE_FILE_UPLOAD_URL_TTL_MS;
  const encodedPayload = base64UrlEncode(
    encodeWorkspaceFileUploadClaims({
      version: 1,
      kind: "workspace-file-upload",
      cwd: input.cwd,
      relativePath: prepared.relativePath,
      sizeBytes: input.sizeBytes,
      expiresAt,
    }),
  );

  const signer = yield* AssetSigner.AssetSigner;
  const signature = yield* signer
    .sign(encodedPayload)
    .pipe(Effect.mapError((cause) => new WorkspaceFileUploadSigningKeyError({ cause })));

  return {
    relativePath: prepared.relativePath,
    relativeUrl: `${WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX}/${encodedPayload}.${signature}`,
    expiresAt,
  } satisfies ProjectCreateUploadUrlResult;
});

export const validateWorkspaceFileUploadToken = Effect.fn("WorkspaceFileUpload.validateToken")(
  function* (token: string) {
    const [encodedPayload, signature, unexpectedSegment] = token.split(".");
    if (!encodedPayload || !signature || unexpectedSegment) {
      return null;
    }

    const signer = yield* AssetSigner.AssetSigner;
    const verified = yield* signer.verify(encodedPayload, signature).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to load the workspace upload signing key.", { cause }),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (!verified) {
      return null;
    }

    const claims = decodeClaims(encodedPayload);
    if (!claims || claims.expiresAt <= (yield* Clock.currentTimeMillis)) {
      return null;
    }
    return claims;
  },
);

export type StoreWorkspaceFileUploadResult =
  | { readonly ok: true; readonly relativePath: string }
  | { readonly ok: false; readonly status: number; readonly detail: string };

export const storeWorkspaceFileUpload = Effect.fn("WorkspaceFileUpload.store")(function* (
  claims: WorkspaceFileUploadClaims,
  body: HttpServerRequest.HttpServerRequest["stream"],
) {
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  return yield* workspaceFileSystem
    .writeUploadedStream({
      cwd: claims.cwd,
      relativePath: claims.relativePath,
      sizeBytes: claims.sizeBytes,
      body,
    })
    .pipe(
      Effect.catchTags({
        UnknownWorkspaceError: () =>
          Effect.succeed({
            ok: false as const,
            status: 403,
            detail: "Workspace is not registered.",
          }),
        WorkspacePathOutsideRootError: () =>
          Effect.succeed({
            ok: false as const,
            status: 403,
            detail: "Upload path must stay inside the workspace root.",
          }),
        WorkspaceFilePathEscapeError: () =>
          Effect.succeed({
            ok: false as const,
            status: 403,
            detail: "Upload path escapes the workspace root or targets Git metadata.",
          }),
        WorkspacePathNotFileError: () =>
          Effect.succeed({
            ok: false as const,
            status: 409,
            detail: "Upload target is a directory.",
          }),
        WorkspaceBinaryFileError: () =>
          Effect.succeed({
            ok: false as const,
            status: 400,
            detail: "Invalid upload target.",
          }),
        WorkspaceFileSystemOperationError: (error) =>
          Effect.logError("Failed to store uploaded workspace file.", {
            cwd: claims.cwd,
            relativePath: claims.relativePath,
            operation: error.operation,
            cause: error.cause,
          }).pipe(
            Effect.as({
              ok: false as const,
              status: 500,
              detail: "Failed to save uploaded file.",
            }),
          ),
      }),
    );
});
