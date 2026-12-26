import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { WORKSPACE_FILE_UPLOAD_MAX_BYTES, type ProjectEntry } from "@t3tools/contracts/project";
import { getMessages, msg } from "gt-react";

export interface UploadSourceFile {
  readonly file: File;
  /** Relative path within the dropped selection (always POSIX `/` separated). */
  readonly relativePath: string;
}

interface FileSystemEntryLike {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
}

interface FileSystemFileEntryLike extends FileSystemEntryLike {
  readonly isFile: true;
  file(success: (file: File) => void, error?: (err: unknown) => void): void;
}

interface FileSystemDirectoryReaderLike {
  readEntries(
    success: (entries: ReadonlyArray<FileSystemEntryLike>) => void,
    error?: (err: unknown) => void,
  ): void;
}

interface FileSystemDirectoryEntryLike extends FileSystemEntryLike {
  readonly isDirectory: true;
  createReader(): FileSystemDirectoryReaderLike;
}

interface DataTransferItemLike {
  readonly kind: string;
  getAsFile(): File | null;
  webkitGetAsEntry?: () => FileSystemEntryLike | null;
}

export interface UploadDataTransferLike {
  readonly files: Iterable<File>;
  readonly items?: Iterable<DataTransferItemLike>;
}

const UPLOAD_CONCURRENCY = 3;
const WORKSPACE_FILE_UPLOAD_MAX_COUNT = 2_000;
const WORKSPACE_FILE_UPLOAD_MAX_MB = Math.round(WORKSPACE_FILE_UPLOAD_MAX_BYTES / (1024 * 1024));

const isGitSegment = (segment: string): boolean => {
  const normalized = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return normalized === ".GIT" || normalized === "GIT~1";
};

function isFileEntry(entry: FileSystemEntryLike): entry is FileSystemFileEntryLike {
  return entry.isFile;
}

function isDirectoryEntry(entry: FileSystemEntryLike): entry is FileSystemDirectoryEntryLike {
  return entry.isDirectory;
}

function readAllDirectoryEntries(
  reader: FileSystemDirectoryReaderLike,
): Promise<ReadonlyArray<FileSystemEntryLike>> {
  return new Promise((resolve, reject) => {
    const collected: FileSystemEntryLike[] = [];
    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(collected);
            return;
          }
          collected.push(...batch);
          readBatch();
        },
        (error) => reject(error),
      );
    };
    readBatch();
  });
}

function readFileEntry(entry: FileSystemFileEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject);
  });
}

async function collectEntryFiles(
  entry: FileSystemEntryLike,
  prefix: string,
  out: UploadSourceFile[],
): Promise<void> {
  if (isGitSegment(entry.name)) return;
  const entryPath = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (isFileEntry(entry)) {
    if (out.length >= WORKSPACE_FILE_UPLOAD_MAX_COUNT) {
      throw new Error(
        (await getMessages())(
          msg`Too many files selected (limit ${{ limit: WORKSPACE_FILE_UPLOAD_MAX_COUNT }}).`,
        ),
      );
    }
    const file = await readFileEntry(entry);
    out.push({ file, relativePath: entryPath });
    return;
  }
  if (isDirectoryEntry(entry)) {
    const children = await readAllDirectoryEntries(entry.createReader());
    for (const child of children) {
      await collectEntryFiles(child, entryPath, out);
    }
  }
}

export async function extractUploadFilesFromDataTransfer(
  dataTransfer: UploadDataTransferLike,
): Promise<UploadSourceFile[]> {
  if (dataTransfer.items !== undefined) {
    const items = Array.from(dataTransfer.items).filter((item) => item.kind === "file");
    const entries: FileSystemEntryLike[] = [];
    const fallbackFiles: File[] = [];
    for (const item of items) {
      const entry = item.webkitGetAsEntry?.() ?? null;
      if (entry !== null) {
        entries.push(entry);
      } else {
        const file = item.getAsFile();
        if (file !== null) fallbackFiles.push(file);
      }
    }
    if (entries.length > 0) {
      const out: UploadSourceFile[] = [];
      for (const entry of entries) {
        await collectEntryFiles(entry, "", out);
      }
      for (const file of fallbackFiles) {
        out.push({ file, relativePath: file.webkitRelativePath || file.name });
      }
      return out;
    }
    if (fallbackFiles.length > 0) {
      return fallbackFiles.map((file) => ({
        file,
        relativePath: file.webkitRelativePath || file.name,
      }));
    }
  }
  return Array.from(dataTransfer.files).map((file) => ({
    file,
    relativePath: file.webkitRelativePath || file.name,
  }));
}

export function buildWorkspaceUploadPath(
  targetDirectory: string,
  itemRelativePath: string,
): string | null {
  const normalizeSegments = (raw: string): string[] | null => {
    const normalized = raw.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (normalized === "") return [];
    const segments = normalized.split("/");
    for (const segment of segments) {
      if (segment === "" || segment === "." || segment === ".." || segment.includes("\0")) {
        return null;
      }
    }
    return segments;
  };
  const baseSegments = normalizeSegments(targetDirectory);
  const itemSegments = normalizeSegments(itemRelativePath);
  if (baseSegments === null || itemSegments === null || itemSegments.length === 0) {
    return null;
  }
  return [...baseSegments, ...itemSegments].join("/");
}

export function resolveDropTargetDirectory(
  composedPath: ReadonlyArray<unknown>,
  entryKinds: ReadonlyMap<string, ProjectEntry["kind"]>,
): string {
  for (const node of composedPath) {
    if (typeof node !== "object" || node === null) continue;
    const element = node as { getAttribute?: (name: string) => string | null };
    if (typeof element.getAttribute !== "function") continue;
    const rawPath = element.getAttribute("data-item-path");
    if (!rawPath) continue;
    const clean = rawPath.replace(/\/+$/, "");
    if (!clean) return "";
    if (rawPath.endsWith("/") || entryKinds.get(clean) === "directory") {
      return clean;
    }
    const lastSlash = clean.lastIndexOf("/");
    return lastSlash === -1 ? "" : clean.slice(0, lastSlash);
  }
  return "";
}

export interface WorkspaceUploadProgress {
  readonly completed: number;
  readonly total: number;
  readonly currentName: string;
}

export interface WorkspaceUploadSummary {
  readonly uploaded: readonly string[];
  readonly failed: readonly { readonly relativePath: string; readonly error: unknown }[];
}

export async function uploadFilesToWorkspace(input: {
  readonly targetDirectory: string;
  readonly files: ReadonlyArray<UploadSourceFile>;
  readonly httpBaseUrl: string | null;
  readonly createUploadUrl: (params: {
    readonly relativePath: string;
    readonly sizeBytes: number;
  }) => Promise<{ readonly relativeUrl: string; readonly relativePath: string }>;
  readonly fetchImpl?: typeof fetch;
  readonly onProgress?: (progress: WorkspaceUploadProgress) => void;
}): Promise<WorkspaceUploadSummary> {
  if (input.httpBaseUrl === null) {
    throw new Error((await getMessages())(msg("Reconnect to the environment and try again.")));
  }
  if (input.files.length > WORKSPACE_FILE_UPLOAD_MAX_COUNT) {
    throw new Error(
      (await getMessages())(
        msg`Too many files selected (limit ${{ limit: WORKSPACE_FILE_UPLOAD_MAX_COUNT }}).`,
      ),
    );
  }
  const fetchFn = input.fetchImpl ?? fetch;
  const uploaded: string[] = [];
  const failed: Array<{ relativePath: string; error: unknown }> = [];
  const total = input.files.length;
  let completed = 0;
  let cursor = 0;

  const worker = async () => {
    while (cursor < total) {
      const index = cursor++;
      const item = input.files[index]!;
      const targetRelativePath = buildWorkspaceUploadPath(input.targetDirectory, item.relativePath);
      input.onProgress?.({ completed, total, currentName: item.file.name });
      try {
        if (targetRelativePath === null) {
          throw new Error((await getMessages())(msg("Invalid upload file path.")));
        }
        if (item.file.size > WORKSPACE_FILE_UPLOAD_MAX_BYTES) {
          throw new Error(
            (await getMessages())(
              msg`File exceeds the ${{ limit: WORKSPACE_FILE_UPLOAD_MAX_MB }} MB upload limit.`,
            ),
          );
        }
        const minted = await input.createUploadUrl({
          relativePath: targetRelativePath,
          sizeBytes: item.file.size,
        });
        const uploadUrl = resolveAssetUrl(input.httpBaseUrl!, minted.relativeUrl);
        if (uploadUrl === null) {
          throw new Error(
            (await getMessages())(msg("Reconnect to the environment and try again.")),
          );
        }
        const response = await fetchFn(uploadUrl, {
          method: "POST",
          body: item.file,
        });
        if (!response.ok) {
          const detail = (await response.text().catch(() => "")).trim();
          throw new Error(detail || (await getMessages())(msg("Failed to upload file.")));
        }
        uploaded.push(minted.relativePath);
      } catch (error) {
        failed.push({
          relativePath: targetRelativePath ?? item.relativePath,
          error,
        });
      } finally {
        completed += 1;
        input.onProgress?.({ completed, total, currentName: item.file.name });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, total) }, () => worker()));
  return { uploaded, failed };
}
