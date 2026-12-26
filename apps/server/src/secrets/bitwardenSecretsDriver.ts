import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import {
  definition,
  parseBitwardenSecretReference,
  type BitwardenSecretsProviderConfig,
} from "@t3tools/secret-provider-core/shared/bitwardenSecrets";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

const BWS_BINARY = "bws";
const READ_TIMEOUT = Duration.seconds(45);

const BwsSecretItem = Schema.Struct({
  id: Schema.String,
  value: Schema.String,
});
const decodeBwsSecret = Schema.decodeUnknownOption(Schema.fromJsonString(BwsSecretItem));
const decodeBwsSecretList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(BwsSecretItem)),
);

const nonEmpty = (value: string) => (value.trim().length > 0 ? value : undefined);

const baseArgs = (config: BitwardenSecretsProviderConfig): ReadonlyArray<string> => [
  "--output",
  "json",
  "--color",
  "no",
  ...(config.serverUrl === undefined ? [] : ["--server-url", config.serverUrl]),
  ...(config.profile === undefined ? [] : ["--profile", config.profile]),
];

const runBws = Effect.fn("BitwardenSecretsDriver.runBws")(function* (args: ReadonlyArray<string>) {
  const spawnCommand = yield* resolveSpawnCommand(BWS_BINARY, args, { bypassNpmShim: true });
  return yield* spawnAndCollect(
    BWS_BINARY,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, { shell: spawnCommand.shell }),
  );
});

const readOne = Effect.fn("BitwardenSecretsDriver.readOne")(function* (
  config: BitwardenSecretsProviderConfig,
  secretId: string,
) {
  const result = yield* runBws([...baseArgs(config), "secret", "get", secretId]);
  if (result.code !== 0) {
    yield* Effect.logWarning("Could not read secret from Bitwarden Secrets Manager", {
      stage: "get",
      exitCode: result.code,
    });
    return undefined;
  }
  const decoded = decodeBwsSecret(result.stdout);
  if (Option.isNone(decoded) || decoded.value.id.toLowerCase() !== secretId) {
    yield* Effect.logWarning("Unexpected response from Bitwarden Secrets Manager", {
      stage: "get",
    });
    return undefined;
  }
  return nonEmpty(decoded.value.value);
});

// One `bws secret list` reuses a single session for multiple references to avoid auth rate limits.
const readMany = Effect.fn("BitwardenSecretsDriver.readMany")(function* (
  config: BitwardenSecretsProviderConfig,
) {
  const args = [
    ...baseArgs(config),
    "secret",
    "list",
    ...(config.projectId === undefined ? [] : [config.projectId]),
  ];
  const result = yield* runBws(args);
  if (result.code !== 0) {
    yield* Effect.logWarning("Could not list secrets from Bitwarden Secrets Manager", {
      stage: "list",
      exitCode: result.code,
    });
    return undefined;
  }
  const decoded = decodeBwsSecretList(result.stdout);
  if (Option.isNone(decoded)) {
    yield* Effect.logWarning("Unexpected list response from Bitwarden Secrets Manager", {
      stage: "list",
    });
    return undefined;
  }
  return new Map(decoded.value.map((item) => [item.id.toLowerCase(), nonEmpty(item.value)]));
});

const recover = <A, E extends { readonly _tag: string }, R>(
  stage: "get" | "list",
  effect: Effect.Effect<A | undefined, E, R>,
) =>
  effect.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not run Bitwarden Secrets CLI", {
        stage,
        error: error._tag,
      }).pipe(Effect.as(undefined)),
    ),
  );

export const driver = defineSecretProviderDriver({
  kind: definition.kind,
  definition,
  read: Effect.fn("BitwardenSecretsDriver.read")(function* (config, references) {
    const parsedIds = references.map(parseBitwardenSecretReference);
    const values: Array<string | undefined> = references.map(() => undefined);
    const outcome = yield* Effect.gen(function* () {
      const resolvedIndexes = new Set<number>();
      if (references.length > 1) {
        const listed = yield* recover("list", readMany(config));
        if (listed !== undefined) {
          let allFound = true;
          for (const [index, secretId] of parsedIds.entries()) {
            if (secretId === undefined) continue;
            if (listed.has(secretId)) {
              values[index] = listed.get(secretId);
              resolvedIndexes.add(index);
            } else {
              allFound = false;
            }
          }
          if (allFound) return values;
        }
      }
      yield* Effect.forEach(
        parsedIds,
        (secretId, index) => {
          if (secretId === undefined || resolvedIndexes.has(index)) return Effect.void;
          return recover("get", readOne(config, secretId)).pipe(
            Effect.map((value) => {
              values[index] = value;
            }),
          );
        },
        { discard: true },
      );
      return values;
    }).pipe(Effect.timeoutOption(READ_TIMEOUT));
    if (Option.isSome(outcome)) return outcome.value;
    yield* Effect.logWarning("Bitwarden Secrets CLI did not answer in time", {
      references: references.length,
    });
    return values;
  }),
});
