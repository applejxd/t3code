import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { downloadFile } from "./fileDownload.ts";

const makeWindowLayer = (downloadURL: (url: string) => void, senderId = 7) =>
  Layer.succeed(
    ElectronWindow.ElectronWindow,
    ElectronWindow.ElectronWindow.of({
      create: () => Effect.die("unused"),
      main: Effect.succeedSome({
        webContents: { id: senderId, downloadURL },
      } as never),
      currentMainOrFirst: Effect.succeedNone,
      focusedMainOrFirst: Effect.succeedNone,
      setMain: () => Effect.void,
      clearMain: () => Effect.void,
      prepareReveal: () => Effect.succeed(false),
      reveal: () => Effect.void,
      sendAll: () => Effect.void,
      destroyAll: Effect.void,
      syncAllAppearance: () => Effect.void,
    }),
  );

describe("desktop.ipc.fileDownload", () => {
  it.effect("triggers Electron native downloadURL for signed asset URLs from the main window", () =>
    Effect.gen(function* () {
      const downloadURL = vi.fn();
      const ok = yield* downloadFile
        .handler({ url: "http://127.0.0.1:3773/api/assets/tok.sig/report.html" }, {
          sender: { id: 7 },
        } as never)
        .pipe(Effect.provide(makeWindowLayer(downloadURL, 7)));

      expect(ok).toBe(true);
      expect(downloadURL).toHaveBeenCalledWith(
        "http://127.0.0.1:3773/api/assets/tok.sig/report.html",
      );
    }),
  );

  it.effect("rejects non-asset URLs, non-http schemes, and foreign senders", () =>
    Effect.gen(function* () {
      const downloadURL = vi.fn();
      const layer = makeWindowLayer(downloadURL, 7);

      for (const url of [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "https://example.com/other/report.html",
        "not a url",
      ]) {
        const ok = yield* downloadFile
          .handler({ url }, { sender: { id: 7 } } as never)
          .pipe(Effect.provide(layer));
        expect(ok).toBe(false);
      }

      const wrongSender = yield* downloadFile
        .handler({ url: "http://127.0.0.1:3773/api/assets/tok.sig/report.html" }, {
          sender: { id: 99 },
        } as never)
        .pipe(Effect.provide(layer));
      expect(wrongSender).toBe(false);
      expect(downloadURL).not.toHaveBeenCalled();
    }),
  );
});
