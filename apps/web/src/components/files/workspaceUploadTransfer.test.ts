import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildWorkspaceUploadPath,
  extractUploadFilesFromDataTransfer,
  resolveDropTargetDirectory,
  uploadFilesToWorkspace,
} from "./workspaceUploadTransfer";

describe("workspaceUploadTransfer", () => {
  it("joins target directories and rejects traversal segments", () => {
    expect(buildWorkspaceUploadPath("", "index.html")).toBe("index.html");
    expect(buildWorkspaceUploadPath("dist/", "assets/app.js")).toBe("dist/assets/app.js");
    expect(buildWorkspaceUploadPath("dist\\sub", "a\\b.txt")).toBe("dist/sub/a/b.txt");
    expect(buildWorkspaceUploadPath("dist", "../escape.txt")).toBeNull();
    expect(buildWorkspaceUploadPath("../dist", "index.html")).toBeNull();
    expect(buildWorkspaceUploadPath("dist", "")).toBeNull();
  });

  it("resolves drop target directories from tree row attributes", () => {
    const kinds = new Map([
      ["src", "directory" as const],
      ["src/index.ts", "file" as const],
      ["README.md", "file" as const],
    ]);
    const makeRow = (path: string) => ({
      getAttribute: (name: string) => (name === "data-item-path" ? path : null),
    });

    expect(resolveDropTargetDirectory([makeRow("src/")], kinds)).toBe("src");
    expect(resolveDropTargetDirectory([makeRow("src/index.ts")], kinds)).toBe("src");
    expect(resolveDropTargetDirectory([makeRow("README.md")], kinds)).toBe("");
    expect(resolveDropTargetDirectory([{}], kinds)).toBe("");
  });

  it("recursively reads batched directory entries from DataTransfer", async () => {
    const nestedFile = new File(["<h1>Hi</h1>"], "index.html", { type: "text/html" });
    let batchReads = 0;
    const dirEntry = {
      isFile: false,
      isDirectory: true,
      name: "report",
      createReader: () => ({
        readEntries: (onSuccess: (entries: ReadonlyArray<unknown>) => void) => {
          batchReads += 1;
          if (batchReads === 1) {
            onSuccess([
              {
                isFile: false,
                isDirectory: true,
                name: ".git",
                createReader: () => ({
                  readEntries: (cb: (entries: ReadonlyArray<unknown>) => void) => cb([]),
                }),
              },
              {
                isFile: true,
                isDirectory: false,
                name: "index.html",
                file: (cb: (file: File) => void) => cb(nestedFile),
              },
            ]);
          } else {
            onSuccess([]);
          }
        },
      }),
    };

    const files = await extractUploadFilesFromDataTransfer({
      files: [],
      items: [
        {
          kind: "file",
          getAsFile: () => null,
          webkitGetAsEntry: () => dirEntry as never,
        },
      ],
    });

    expect(files).toHaveLength(1);
    expect(files[0]?.relativePath).toBe("report/index.html");
    expect(files[0]?.file).toBe(nestedFile);
  });

  it("uploads files through signed URLs and reports progress", async () => {
    const fileA = new File(["hello"], "a.txt");
    const fileB = new File(["world"], "b.txt");
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const progressEvents: number[] = [];

    const summary = await uploadFilesToWorkspace({
      targetDirectory: "uploads",
      files: [
        { file: fileA, relativePath: "a.txt" },
        { file: fileB, relativePath: "sub/b.txt" },
      ],
      httpBaseUrl: "http://127.0.0.1:3773",
      createUploadUrl: async ({ relativePath }) => ({
        relativePath,
        relativeUrl: `/api/workspace-files/upload/tok.${relativePath.replaceAll("/", "_")}`,
      }),
      fetchImpl: fetchMock as unknown as typeof fetch,
      onProgress: (progress) => progressEvents.push(progress.completed),
    });

    expect(summary.failed).toEqual([]);
    expect([...summary.uploaded].sort()).toEqual(["uploads/a.txt", "uploads/sub/b.txt"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(progressEvents.at(-1)).toBe(2);
  });
});
