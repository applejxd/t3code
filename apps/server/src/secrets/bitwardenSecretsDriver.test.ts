import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import {
  BitwardenProfile,
  BitwardenProjectId,
  BitwardenServerUrl,
} from "@t3tools/secret-provider-core/shared/bitwardenSecrets";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { driver } from "./bitwardenSecretsDriver.ts";

const encoder = new TextEncoder();
const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = BitwardenProjectId.make("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

type BwsResult = {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly hang?: boolean;
  readonly delay?: Duration.Input;
};

function fakeBws(answer: (args: ReadonlyArray<string>) => BwsResult) {
  const invocations: Array<ReadonlyArray<string>> = [];
  const spawned = Deferred.makeUnsafe<void>();
  const layer = Layer.mergeAll(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          invocations.push(args);
          Deferred.doneUnsafe(spawned, Effect.void);
          const result = answer(args);
          const exitCode = result.hang
            ? Effect.never
            : Effect.sleep(result.delay ?? 0).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(result.code ?? 0)),
              );
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode,
            exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode(result.stdout ?? "")),
            stderr: Stream.make(encoder.encode(result.stderr ?? "")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      ),
    ),
    NodeFileSystem.layer,
    NodeCrypto.layer,
  );
  return { layer, invocations, spawned };
}

describe("Bitwarden Secrets driver", () => {
  it.effect("reads one reference with optional server URL and profile flags", () => {
    const bws = fakeBws(() => ({
      stdout: JSON.stringify({ id: ID_A, key: "OPENAI_API_KEY", value: "sk-live" }),
    }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* driver.read(
          {
            serverUrl: BitwardenServerUrl.make("https://vault.bitwarden.eu"),
            profile: BitwardenProfile.make("work"),
          },
          [`bws://${ID_A.toUpperCase()}`],
        ),
        ["sk-live"],
      );
      assert.deepStrictEqual(bws.invocations, [
        [
          "--output",
          "json",
          "--color",
          "no",
          "--server-url",
          "https://vault.bitwarden.eu",
          "--profile",
          "work",
          "secret",
          "get",
          ID_A,
        ],
      ]);
    }).pipe(Effect.provide(bws.layer));
  });

  it.effect("reads a failed or empty secret as undefined", () => {
    const bws = fakeBws(() => ({ code: 1, stderr: "Missing access token" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({}, [`bws://${ID_A}`]), [undefined]);
    }).pipe(Effect.provide(bws.layer));
  });

  it.effect("reads multiple references in a single secret list call", () => {
    const bws = fakeBws(() => ({
      stdout: JSON.stringify([
        { id: ID_A, key: "A", value: "sk-a" },
        { id: ID_B, key: "B", value: " sk-b\n" },
      ]),
    }));
    return Effect.gen(function* () {
      const values = yield* driver.read({ projectId: PROJECT_ID }, [
        `bws://${ID_A}`,
        `bws://${ID_B}`,
      ]);
      assert.deepStrictEqual(values, ["sk-a", " sk-b\n"]);
      assert.deepStrictEqual(bws.invocations, [
        ["--output", "json", "--color", "no", "secret", "list", PROJECT_ID],
      ]);
    }).pipe(Effect.provide(bws.layer));
  });

  it.effect("falls back to secret get for entries missing from secret list", () => {
    const bws = fakeBws((args) =>
      args.includes("list")
        ? { stdout: JSON.stringify([{ id: ID_A, key: "A", value: "sk-a" }]) }
        : { stdout: JSON.stringify({ id: ID_B, key: "B", value: "sk-b" }) },
    );
    return Effect.gen(function* () {
      const values = yield* driver.read({ projectId: PROJECT_ID }, [
        `bws://${ID_A}`,
        `bws://${ID_B}`,
      ]);
      assert.deepStrictEqual(values, ["sk-a", "sk-b"]);
      assert.strictEqual(bws.invocations.length, 2);
      assert.deepStrictEqual(bws.invocations[1]?.slice(-3), ["secret", "get", ID_B]);
    }).pipe(Effect.provide(bws.layer));
  });

  it.effect("does not fall back to individual reads after the batch times out", () => {
    const bws = fakeBws(() => ({ hang: true }));
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(driver.read({}, [`bws://${ID_A}`, `bws://${ID_B}`]));
      yield* Deferred.await(bws.spawned);
      yield* TestClock.adjust("45 seconds");
      assert.deepStrictEqual(yield* Fiber.join(fiber), [undefined, undefined]);
      assert.strictEqual(bws.invocations.length, 1);
    }).pipe(Effect.provide(bws.layer));
  });
});
