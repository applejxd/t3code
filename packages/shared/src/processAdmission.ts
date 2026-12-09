import * as Context from "effect/Context";

export type ProcessAdmissionClass = "short-fg" | "short-bg" | "long-write" | "live-session";

export const WindowsSpawnHint = Context.Reference<
  | {
      readonly kind: ProcessAdmissionClass;
      readonly checkout?: string;
      readonly onDispatch?: () => void;
    }
  | undefined
>("t3/process/WindowsSpawnHint", { defaultValue: () => undefined });
