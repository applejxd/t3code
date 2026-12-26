import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

// 同じホスト上で、起動と削除・終了スクリプトが互いを追い越さないようにする。
export function makeReservations(path: Pick<Path.Path, "relative" | "isAbsolute" | "sep">) {
  const active = new Set<{ paths: readonly string[]; kind: "service" | "cleanup" }>();
  const contains = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
    );
  };
  const overlaps = (a: readonly string[], b: readonly string[]) =>
    a.some((left) => b.some((right) => contains(left, right) || contains(right, left)));
  return {
    hasService: (paths: readonly string[]) =>
      [...active].some((held) => held.kind === "service" && overlaps(paths, held.paths)),
    acquire: (kind: "service" | "cleanup", paths: readonly string[]) => {
      if (
        [...active].some(
          (held) => (held.kind === "cleanup" || kind === "cleanup") && overlaps(paths, held.paths),
        )
      )
        return null;
      const reservation = { kind, paths };
      active.add(reservation);
      return () => {
        active.delete(reservation);
      };
    },
  };
}

export class ServiceWorkspaceGuard extends Context.Service<
  ServiceWorkspaceGuard,
  {
    readonly hasService: (paths: readonly string[]) => Effect.Effect<boolean>;
    readonly reserve: (
      scope: Scope.Scope,
      kind: "service" | "cleanup",
      paths: readonly string[],
    ) => Effect.Effect<boolean>;
  }
>()("t3/devServices/ServiceWorkspaceGuard") {}

const make = Effect.gen(function* () {
  const reservations = makeReservations(yield* Path.Path);
  const reserve = Effect.fn("ServiceWorkspaceGuard.reserve")(function* (
    scope: Scope.Scope,
    kind: "service" | "cleanup",
    paths: readonly string[],
  ) {
    const release = reservations.acquire(kind, paths);
    if (release === null) return false;
    yield* Scope.addFinalizer(scope, Effect.sync(release));
    return true;
  }, Effect.uninterruptible);
  return ServiceWorkspaceGuard.of({
    reserve,
    hasService: Effect.fn("ServiceWorkspaceGuard.hasService")((paths: readonly string[]) =>
      Effect.sync(() => reservations.hasService(paths)),
    ),
  });
});

export const layer = Layer.effect(ServiceWorkspaceGuard, make);
