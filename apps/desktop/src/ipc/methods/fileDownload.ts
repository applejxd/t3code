import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

function parseSafeAssetDownloadUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.pathname.startsWith("/api/assets/")) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export const downloadFile = makeIpcMethod({
  channel: IpcChannels.DOWNLOAD_FILE_CHANNEL,
  payload: Schema.Struct({ url: Schema.String }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.fileDownload.start")(function* (input, event) {
    const safeUrl = parseSafeAssetDownloadUrl(input.url);
    if (safeUrl === null) return false;
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (Option.isNone(window) || event?.sender.id !== window.value.webContents.id) return false;
    window.value.webContents.downloadURL(safeUrl);
    return true;
  }),
});
