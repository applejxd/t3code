import * as HostProcess from "@t3tools/shared/HostProcess";
import { readTailscaleStatus } from "@t3tools/tailscale";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class TailscaleDiagnostics extends Context.Service<
  TailscaleDiagnostics,
  { readonly status: Effect.Effect<Effect.Success<typeof readTailscaleStatus> | null> }
>()("t3/environment/TailscaleDiagnostics") {}

const make = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const status = yield* Cache.makeWith(
    (_path: string) => readTailscaleStatus.pipe(Effect.orElseSucceed(() => null)),
    {
      capacity: 2,
      timeToLive: (exit) =>
        exit._tag === "Success" && exit.value?.running !== false && exit.value !== null
          ? "5 seconds"
          : "30 seconds",
    },
  );
  return TailscaleDiagnostics.of({
    status: Effect.suspend(() => Cache.get(status, env.PATH ?? env.Path ?? "")),
  });
});

export const layer = Layer.effect(TailscaleDiagnostics, make);
