import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeBuffer from "node:buffer";

const POST_EXIT_STREAM_DRAIN_GRACE = Duration.millis(500);
const DEFAULT_SCOPE_CLOSE_DEADLINE = Duration.seconds(3);
const wallClock = Clock.Clock.defaultValue();
const wallTimeMillis = Clock.currentTimeMillis.pipe(Effect.provideService(Clock.Clock, wallClock));

export const ProcessScopeCloseDeadline = Context.Reference<Duration.Input>(
  "@t3tools/provider-core/server/ProcessScopeCloseDeadline",
  { defaultValue: () => DEFAULT_SCOPE_CLOSE_DEADLINE },
);

// Yields past Node's I/O poll phase (`check` phase) so buffered pipe chunks are read before
// deciding a post-exit stream has gone silent after an event-loop stall.
const yieldPastIoPoll = Effect.callback<void>((resume) => {
  const handle = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(handle));
});

export interface PostExitStreamDrain {
  readonly recordActivity: Effect.Effect<void>;
  readonly onProcessExit: Effect.Effect<void>;
  readonly awaitAbandon: Effect.Effect<void>;
  readonly isAbandoned: () => boolean;
}

const noopPostExitStreamDrain: PostExitStreamDrain = {
  recordActivity: Effect.void,
  onProcessExit: Effect.void,
  awaitAbandon: Effect.never,
  isAbandoned: () => false,
};

/**
 * On Windows, bounds stdio collection once the root process has exited so an orphaned
 * descendant (`cmd.exe` / shim grandchild) holding inherited pipes open cannot hang readers.
 * Non-Windows platforms keep standard EOF semantics.
 */
export const makePostExitStreamDrain = Effect.fnUntraced(function* (
  grace: Duration.Input = POST_EXIT_STREAM_DRAIN_GRACE,
): Effect.fn.Return<PostExitStreamDrain, never, Scope.Scope> {
  if ((yield* HostProcess.Platform) !== "win32") {
    return noopPostExitStreamDrain;
  }
  const scope = yield* Effect.scope;
  const graceMs = Math.max(1, Duration.toMillis(Duration.fromInputUnsafe(grace)));
  const abandonDeferred = yield* Deferred.make<void>();
  let lastActivityMs = 0;
  let activitySeq = 0;
  let exitObserved = false;
  let abandoned = false;

  const recordActivity = wallTimeMillis.pipe(
    Effect.tap((now) =>
      Effect.sync(() => {
        activitySeq += 1;
        if (now > lastActivityMs) lastActivityMs = now;
      }),
    ),
    Effect.asVoid,
  );

  const watchQuietDrain = Effect.gen(function* () {
    while (true) {
      const seqBeforeSleep = activitySeq;
      const now = yield* wallTimeMillis;
      const elapsed = now - lastActivityMs;
      if (elapsed < graceMs) {
        yield* Effect.sleep(Duration.millis(graceMs - elapsed)).pipe(
          Effect.provideService(Clock.Clock, wallClock),
        );
        continue;
      }
      // Confirm across two I/O poll turns so an event-loop stall never drops unread pipe bytes.
      yield* yieldPastIoPoll;
      yield* yieldPastIoPoll;
      if (activitySeq !== seqBeforeSleep) {
        continue;
      }
      abandoned = true;
      yield* Deferred.succeed(abandonDeferred, undefined);
      return;
    }
  });

  const onProcessExit = Effect.gen(function* () {
    if (exitObserved) return;
    exitObserved = true;
    const now = yield* wallTimeMillis;
    if (now > lastActivityMs) lastActivityMs = now;
    yield* watchQuietDrain.pipe(Effect.forkIn(scope));
  }).pipe(Effect.asVoid);

  return {
    recordActivity,
    onProcessExit,
    awaitAbandon: Deferred.await(abandonDeferred),
    isAbandoned: () => abandoned,
  };
});

// Enclosing callers (`spawnAndCollect`, `ProcessRunner`, `GitVcsDriver`) already own the span.
export const runScopedWithBoundedClose = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R | Scope.Scope>,
): Effect.fn.Return<A, E, Exclude<R, Scope.Scope>> {
  const closeDeadline = yield* ProcessScopeCloseDeadline;
  const scope = yield* Scope.make();
  return yield* effect.pipe(
    Scope.provide(scope),
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        // Started in place, so a close that finishes at once adds no wait for the caller to lose
        // a race against a timer to.
        const closeFiber = yield* Scope.close(scope, exit).pipe(
          Effect.forkDetach({ startImmediately: true }),
        );
        // A finished close still reports its failure, as one that ends inside the deadline does.
        if (closeFiber.pollUnsafe() !== undefined) return yield* Fiber.join(closeFiber);
        yield* Fiber.join(closeFiber).pipe(
          Effect.timeoutOption(closeDeadline),
          Effect.provideService(Clock.Clock, wallClock),
        );
      }),
    ),
  );
});

export interface CollectedUint8StreamText {
  readonly text: string;
  readonly truncated: boolean;
  readonly bytes: number;
  readonly invalidUtf8: boolean;
}

export const decodeUtf8 = (
  bytes: Uint8Array,
): Pick<CollectedUint8StreamText, "text" | "invalidUtf8"> => ({
  text: Buffer.from(bytes).toString("utf8"),
  invalidUtf8: !NodeBuffer.isUtf8(bytes),
});

interface CollectState {
  chunks: Uint8Array[];
  readonly bytes: number;
  readonly truncated: boolean;
}

interface CollectUint8StreamInput<E> {
  readonly stream: Stream.Stream<Uint8Array, E>;
  readonly maxBytes?: number | undefined;
  readonly postExitDrain?: PostExitStreamDrain | undefined;
}

export const collectUint8StreamChunks = <E>(input: CollectUint8StreamInput<E>) => {
  const maxBytes = input.maxBytes ?? Number.POSITIVE_INFINITY;
  const postExitDrain = input.postExitDrain;

  if (postExitDrain === undefined) {
    return input.stream.pipe(
      Stream.runFold(
        (): CollectState => ({
          chunks: [],
          bytes: 0,
          truncated: false,
        }),
        (state, chunk): CollectState => {
          // Keep draining after truncation; killing a child on Windows can invoke expensive taskkill.
          if (state.truncated || chunk.byteLength === 0) {
            return state;
          }

          const remainingBytes = maxBytes - state.bytes;
          if (remainingBytes <= 0) {
            return {
              ...state,
              truncated: true,
            };
          }

          const nextChunk =
            chunk.byteLength > remainingBytes ? chunk.slice(0, remainingBytes) : chunk;
          state.chunks.push(nextChunk);
          const bytes = state.bytes + nextChunk.byteLength;
          const truncated = chunk.byteLength > remainingBytes;

          return {
            chunks: state.chunks,
            bytes,
            truncated,
          };
        },
      ),
    );
  }

  return Effect.suspend(() => {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    let truncated = false;

    const consume = input.stream.pipe(
      Stream.runForEach((chunk) =>
        postExitDrain.recordActivity.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (truncated) return;
              const remainingBytes = maxBytes - bytes;
              if (remainingBytes <= 0) {
                truncated = true;
                return;
              }
              const nextChunk =
                chunk.byteLength > remainingBytes ? chunk.slice(0, remainingBytes) : chunk;
              chunks.push(nextChunk);
              bytes += nextChunk.byteLength;
              if (chunk.byteLength > remainingBytes) {
                truncated = true;
              }
            }),
          ),
        ),
      ),
    );

    return Effect.raceFirst(consume, postExitDrain.awaitAbandon).pipe(
      Effect.map((): CollectState => ({ chunks, bytes, truncated })),
    );
  });
};

// A byte cap can cut the last character; drop that valid incomplete tail, but still flag corrupt bytes.
const decodeTruncatedUtf8 = (
  bytes: Uint8Array,
): Pick<CollectedUint8StreamText, "text" | "invalidUtf8"> => {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return { text: decoder.decode(bytes, { stream: true }), invalidUtf8: false };
  } catch {
    return decodeUtf8(bytes);
  }
};

export const collectUint8StreamText = <E>(
  input: CollectUint8StreamInput<E> & { readonly truncatedMarker?: string | null | undefined },
): Effect.Effect<CollectedUint8StreamText, E> =>
  collectUint8StreamChunks(input).pipe(
    Effect.map(({ chunks, bytes, truncated }) => {
      const collected = Buffer.concat(chunks, bytes);
      const decoded = truncated ? decodeTruncatedUtf8(collected) : decodeUtf8(collected);
      const marker = input.truncatedMarker ?? "";
      return {
        text: truncated ? decoded.text + marker : decoded.text,
        bytes,
        truncated,
        invalidUtf8: decoded.invalidUtf8,
      };
    }),
  );
