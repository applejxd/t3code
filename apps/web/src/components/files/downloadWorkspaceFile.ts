import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages, msg } from "gt-react";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { assetEnvironment } from "~/state/assets";

export function fileNameFromWorkspacePath(path: string, fallback: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const leaf = normalized.split(/[\\/]/).at(-1)?.trim();
  return leaf && leaf.length > 0 ? leaf : fallback;
}

function triggerDirectUrlDownload(url: string, fileName: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.click();
}

export async function downloadWorkspaceAsset(input: {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string | null;
  readonly resource: AssetResource;
  readonly fileName: string;
}): Promise<void> {
  if (input.httpBaseUrl === null) {
    throw new Error((await getMessages())(msg("Reconnect to the environment and try again.")));
  }
  const result = await executeAtomQuery(
    appAtomRegistry,
    assetEnvironment.createUrl({
      environmentId: input.environmentId,
      input: { resource: input.resource },
    }),
    { refresh: true, reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Failure") {
    throw squashAtomCommandFailure(result);
  }
  const url = resolveAssetUrl(input.httpBaseUrl, result.value.relativeUrl);
  if (url === null) {
    throw new Error((await getMessages())(msg("Reconnect to the environment and try again.")));
  }
  if (typeof window.desktopBridge?.downloadFile === "function") {
    const started = await window.desktopBridge.downloadFile({ url });
    if (!started) {
      throw new Error((await getMessages())(msg("The file could not be loaded. Try again.")));
    }
    return;
  }
  triggerDirectUrlDownload(url, input.fileName);
}
