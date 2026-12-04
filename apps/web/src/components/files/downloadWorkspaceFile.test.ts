import { describe, expect, it } from "vite-plus/test";

import { fileNameFromWorkspacePath } from "./downloadWorkspaceFile";

describe("downloadWorkspaceFile", () => {
  it("extracts leaf file names from POSIX and Windows paths with fallback", () => {
    expect(fileNameFromWorkspacePath("dist/report.html", "file")).toBe("report.html");
    expect(fileNameFromWorkspacePath("dist/assets/", "workspace")).toBe("assets");
    expect(fileNameFromWorkspacePath("C:\\repo\\out\\chart.svg", "file")).toBe("chart.svg");
    expect(fileNameFromWorkspacePath("", "workspace")).toBe("workspace");
    expect(fileNameFromWorkspacePath("/", "workspace")).toBe("workspace");
  });
});
