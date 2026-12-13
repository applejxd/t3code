// oxlint-disable effecttsgo/node-builtin-import -- streaming directory traversal and raw DEFLATE/CRC32 ZIP assembly require Node fs and zlib primitives.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const WORKSPACE_DIRECTORY_ARCHIVE_MAX_FILES = 10_000;
const WORKSPACE_DIRECTORY_ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;

const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;
const ZIP_CENTRAL_DIR_HEADER_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_VERSION_MADE_BY = 0x0314; // UNIX + 2.0
const ZIP_VERSION_NEEDED = 20;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

const SKIPPABLE_READ_ERROR_CODES = new Set(["ENOENT", "EACCES", "EPERM", "ELOOP", "ENOTDIR"]);

const isSkippableFsError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof (error as { code?: unknown }).code === "string" &&
  SKIPPABLE_READ_ERROR_CODES.has((error as { code: string }).code);

export class DirectoryArchiveTooLargeError extends Schema.TaggedError<DirectoryArchiveTooLargeError>()(
  "DirectoryArchiveTooLargeError",
  {
    reason: Schema.Literals(["too-many-files", "too-many-bytes"]),
    limit: Schema.Number,
  },
) {
  override get message(): string {
    return this.reason === "too-many-files"
      ? `Directory exceeds the ${this.limit} file archive limit.`
      : `Directory exceeds the ${this.limit} byte archive limit.`;
  }
}

export class DirectoryArchiveReadError extends Schema.TaggedError<DirectoryArchiveReadError>()(
  "DirectoryArchiveReadError",
  {
    operation: Schema.Literals(["readdir", "lstat", "open", "stream"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read directory for archive (${this.operation}).`;
  }
}

export type DirectoryArchiveError = DirectoryArchiveTooLargeError | DirectoryArchiveReadError;
const isDirectoryArchiveTooLargeError = Schema.is(DirectoryArchiveTooLargeError);

interface DirectoryArchiveEntry {
  readonly archivePath: string;
  readonly fullPath: string;
  readonly isDirectory: boolean;
  readonly mtime: Date;
}

interface CentralDirectoryRecord {
  readonly nameBytes: Buffer;
  readonly flags: number;
  readonly method: number;
  readonly dosTime: number;
  readonly dosDate: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly externalAttributes: number;
}

const isGitDirectoryName = (name: string): boolean => {
  const normalized = (name.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return normalized === ".GIT" || normalized === "GIT~1";
};

export function isGitDirectoryPath(filePath: string): boolean {
  return filePath.split(/[\\/]/).some(isGitDirectoryName);
}

const sanitizeArchiveSegment = (name: string): string => name.replaceAll("\\", "_");

const isInsideCanonicalRoot = (rootDirectory: string, candidatePath: string): boolean => {
  const relative = NodePath.relative(rootDirectory, candidatePath);
  return !(
    relative === ".." ||
    relative.startsWith(`..${NodePath.sep}`) ||
    NodePath.isAbsolute(relative)
  );
};

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function encodeLocalFileHeader(input: {
  readonly nameBytes: Buffer;
  readonly flags: number;
  readonly method: number;
  readonly dosTime: number;
  readonly dosDate: number;
}): Buffer {
  const header = Buffer.allocUnsafe(30 + input.nameBytes.length);
  header.writeUInt32LE(ZIP_LOCAL_FILE_HEADER_SIGNATURE, 0);
  header.writeUInt16LE(ZIP_VERSION_NEEDED, 4);
  header.writeUInt16LE(input.flags, 6);
  header.writeUInt16LE(input.method, 8);
  header.writeUInt16LE(input.dosTime, 10);
  header.writeUInt16LE(input.dosDate, 12);
  header.writeUInt32LE(0, 14); // crc32 (in data descriptor when flagged)
  header.writeUInt32LE(0, 18); // compressed size
  header.writeUInt32LE(0, 22); // uncompressed size
  header.writeUInt16LE(input.nameBytes.length, 26);
  header.writeUInt16LE(0, 28); // extra field length
  input.nameBytes.copy(header, 30);
  return header;
}

function encodeDataDescriptor(input: {
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
}): Buffer {
  const descriptor = Buffer.allocUnsafe(16);
  descriptor.writeUInt32LE(ZIP_DATA_DESCRIPTOR_SIGNATURE, 0);
  descriptor.writeUInt32LE(input.crc32 >>> 0, 4);
  descriptor.writeUInt32LE(input.compressedSize >>> 0, 8);
  descriptor.writeUInt32LE(input.uncompressedSize >>> 0, 12);
  return descriptor;
}

function encodeCentralDirectoryHeader(record: CentralDirectoryRecord): Buffer {
  const header = Buffer.allocUnsafe(46 + record.nameBytes.length);
  header.writeUInt32LE(ZIP_CENTRAL_DIR_HEADER_SIGNATURE, 0);
  header.writeUInt16LE(ZIP_VERSION_MADE_BY, 4);
  header.writeUInt16LE(ZIP_VERSION_NEEDED, 6);
  header.writeUInt16LE(record.flags, 8);
  header.writeUInt16LE(record.method, 10);
  header.writeUInt16LE(record.dosTime, 12);
  header.writeUInt16LE(record.dosDate, 14);
  header.writeUInt32LE(record.crc32 >>> 0, 16);
  header.writeUInt32LE(record.compressedSize >>> 0, 20);
  header.writeUInt32LE(record.uncompressedSize >>> 0, 24);
  header.writeUInt16LE(record.nameBytes.length, 28);
  header.writeUInt16LE(0, 30); // extra field length
  header.writeUInt16LE(0, 32); // file comment length
  header.writeUInt16LE(0, 34); // disk number start
  header.writeUInt16LE(0, 36); // internal file attributes
  header.writeUInt32LE(record.externalAttributes >>> 0, 38);
  header.writeUInt32LE(record.localHeaderOffset >>> 0, 42);
  record.nameBytes.copy(header, 46);
  return header;
}

function encodeEndOfCentralDirectory(input: {
  readonly entryCount: number;
  readonly centralDirSize: number;
  readonly centralDirOffset: number;
}): Buffer {
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(input.entryCount, 8);
  eocd.writeUInt16LE(input.entryCount, 10);
  eocd.writeUInt32LE(input.centralDirSize >>> 0, 12);
  eocd.writeUInt32LE(input.centralDirOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20); // comment length
  return eocd;
}

export const collectDirectoryArchiveEntries = Effect.fn("WorkspaceDirectoryArchive.collectEntries")(
  function* (input: {
    readonly rootDirectory: string;
    readonly isServerInternalPath: (filePath: string) => Effect.Effect<boolean>;
    readonly maxFiles?: number;
    readonly maxBytes?: number;
  }) {
    const maxEntries = Math.min(input.maxFiles ?? WORKSPACE_DIRECTORY_ARCHIVE_MAX_FILES, 65_535);
    const maxBytes = input.maxBytes ?? WORKSPACE_DIRECTORY_ARCHIVE_MAX_BYTES;
    const entries: DirectoryArchiveEntry[] = [];
    let entryCount = 0;
    let totalBytes = 0;

    // Shares the enclosing collectEntries span so recursive directory hops do not allocate per-folder spans.
    const walk = Effect.fnUntraced(function* (
      currentDir: string,
      prefix: string,
    ): Effect.fn.Return<void, DirectoryArchiveError> {
      const dirents = yield* Effect.tryPromise({
        try: () => NodeFSP.readdir(currentDir, { withFileTypes: true }),
        catch: (cause) => new DirectoryArchiveReadError({ operation: "readdir", cause }),
      }).pipe(
        Effect.catchIf(
          (error) => isSkippableFsError(error.cause),
          () => Effect.succeed(null),
        ),
      );
      if (dirents === null) return;
      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const dirent of dirents) {
        if (isGitDirectoryName(dirent.name)) continue;
        const fullPath = NodePath.join(currentDir, dirent.name);
        if (yield* input.isServerInternalPath(fullPath)) continue;

        const stat = yield* Effect.tryPromise({
          try: () => NodeFSP.lstat(fullPath),
          catch: (cause) => new DirectoryArchiveReadError({ operation: "lstat", cause }),
        }).pipe(
          Effect.catchIf(
            (error) => isSkippableFsError(error.cause),
            () => Effect.succeed(null),
          ),
        );
        if (stat === null || stat.isSymbolicLink()) continue;

        const safeName = sanitizeArchiveSegment(dirent.name);
        const archivePath = prefix ? `${prefix}/${safeName}` : safeName;
        if (stat.isDirectory()) {
          const beforeCount = entries.length;
          yield* walk(fullPath, archivePath);
          if (entries.length === beforeCount) {
            entryCount += 1;
            if (entryCount > maxEntries) {
              return yield* new DirectoryArchiveTooLargeError({
                reason: "too-many-files",
                limit: maxEntries,
              });
            }
            entries.push({
              archivePath: `${archivePath}/`,
              fullPath,
              isDirectory: true,
              mtime: stat.mtime,
            });
          }
          continue;
        }
        if (!stat.isFile()) continue;

        entryCount += 1;
        if (entryCount > maxEntries) {
          return yield* new DirectoryArchiveTooLargeError({
            reason: "too-many-files",
            limit: maxEntries,
          });
        }
        totalBytes += stat.size;
        if (totalBytes > maxBytes) {
          return yield* new DirectoryArchiveTooLargeError({
            reason: "too-many-bytes",
            limit: maxBytes,
          });
        }
        entries.push({
          archivePath,
          fullPath,
          isDirectory: false,
          mtime: stat.mtime,
        });
      }
    });

    yield* walk(input.rootDirectory, "");
    return entries;
  },
);

async function* generateZipChunks(
  entries: ReadonlyArray<DirectoryArchiveEntry>,
  rootDirectory: string | undefined,
  maxBytes: number,
): AsyncGenerator<Uint8Array> {
  const centralRecords: CentralDirectoryRecord[] = [];
  let offset = 0;
  let totalReadBytes = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.archivePath, "utf8");
    const { dosTime, dosDate } = toDosDateTime(entry.mtime);

    if (entry.isDirectory) {
      const flags = ZIP_FLAG_UTF8;
      const localHeader = encodeLocalFileHeader({
        nameBytes,
        flags,
        method: ZIP_METHOD_STORE,
        dosTime,
        dosDate,
      });
      const localHeaderOffset = offset;
      offset += localHeader.length;
      yield localHeader;
      centralRecords.push({
        nameBytes,
        flags,
        method: ZIP_METHOD_STORE,
        dosTime,
        dosDate,
        crc32: 0,
        compressedSize: 0,
        uncompressedSize: 0,
        localHeaderOffset,
        externalAttributes: 0o040755 << 16,
      });
      continue;
    }

    if (rootDirectory !== undefined) {
      let realPath: string;
      try {
        realPath = await NodeFSP.realpath(entry.fullPath);
      } catch (error) {
        if (isSkippableFsError(error)) continue;
        throw error;
      }
      if (!isInsideCanonicalRoot(rootDirectory, realPath) || isGitDirectoryPath(realPath)) {
        continue;
      }
    }

    let handle: NodeFSP.FileHandle;
    try {
      handle = await NodeFSP.open(
        entry.fullPath,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
    } catch (error) {
      if (isSkippableFsError(error)) continue;
      throw error;
    }

    let stat: NodeFS.Stats;
    try {
      stat = await handle.stat();
    } catch (error) {
      await handle.close().catch(() => undefined);
      if (isSkippableFsError(error)) continue;
      throw error;
    }
    if (!stat.isFile()) {
      await handle.close().catch(() => undefined);
      continue;
    }

    const flags = ZIP_FLAG_UTF8 | ZIP_FLAG_DATA_DESCRIPTOR;
    const method = stat.size === 0 ? ZIP_METHOD_STORE : ZIP_METHOD_DEFLATE;
    const localHeaderOffset = offset;
    const localHeader = encodeLocalFileHeader({
      nameBytes,
      flags,
      method,
      dosTime,
      dosDate,
    });
    offset += localHeader.length;
    yield localHeader;

    let crc = 0;
    let uncompressedSize = 0;
    let compressedSize = 0;

    try {
      if (method === ZIP_METHOD_DEFLATE) {
        const readStream = handle.createReadStream({ autoClose: false });
        const deflate = NodeZlib.createDeflateRaw({
          level: NodeZlib.constants.Z_DEFAULT_COMPRESSION,
        });
        readStream.on("data", (chunk: string | Buffer) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          uncompressedSize += buf.length;
          totalReadBytes += buf.length;
          if (totalReadBytes > maxBytes) {
            const limitError = new DirectoryArchiveTooLargeError({
              reason: "too-many-bytes",
              limit: maxBytes,
            });
            readStream.destroy(limitError);
            deflate.destroy(limitError);
            return;
          }
          crc = NodeZlib.crc32(buf, crc);
        });
        readStream.on("error", (error) => {
          deflate.destroy(error);
        });
        readStream.pipe(deflate);

        for await (const compressedChunk of deflate) {
          const buf = Buffer.isBuffer(compressedChunk)
            ? compressedChunk
            : Buffer.from(compressedChunk as Uint8Array);
          compressedSize += buf.length;
          offset += buf.length;
          yield buf;
        }
      }
    } finally {
      await handle.close().catch(() => undefined);
    }

    const descriptor = encodeDataDescriptor({ crc32: crc, compressedSize, uncompressedSize });
    offset += descriptor.length;
    yield descriptor;

    centralRecords.push({
      nameBytes,
      flags,
      method,
      dosTime,
      dosDate,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      externalAttributes: (stat.mode & 0o777 || 0o644) << 16,
    });
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const record of centralRecords) {
    const header = encodeCentralDirectoryHeader(record);
    centralDirSize += header.length;
    yield header;
  }

  yield encodeEndOfCentralDirectory({
    entryCount: centralRecords.length,
    centralDirSize,
    centralDirOffset,
  });
}

export function streamDirectoryArchive(
  entries: ReadonlyArray<DirectoryArchiveEntry>,
  options?: {
    readonly rootDirectory?: string;
    readonly maxBytes?: number;
  },
): Stream.Stream<Uint8Array, DirectoryArchiveError> {
  return Stream.fromAsyncIterable(
    generateZipChunks(
      entries,
      options?.rootDirectory,
      options?.maxBytes ?? WORKSPACE_DIRECTORY_ARCHIVE_MAX_BYTES,
    ),
    (cause) =>
      isDirectoryArchiveTooLargeError(cause)
        ? cause
        : new DirectoryArchiveReadError({ operation: "stream", cause }),
  );
}
