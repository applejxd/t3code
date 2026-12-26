import { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ENVIRONMENT_NAME_MAX_LENGTH } from "@t3tools/contracts/environment";
import {
  OrchestratorMcpEnvironmentRecycleIdleSessionsResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import {
  PeerLinkError,
  peerLinkFailureKind,
  type PeerLinkSummary,
} from "@t3tools/contracts/peerLink";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveServerEnvironmentLabel } from "../environment/ServerEnvironmentLabel.ts";
import { mcpToolSession, type McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import {
  authLocationFlags,
  baseDirFlag,
  type CliAuthLocationFlags,
  resolveCliAuthConfig,
} from "./config.ts";
import { readSettingsObject, resolveSettingsPaths, updateSettingsFile } from "./theme.ts";

/**
 * Links live in this environment's database and secret store, so these
 * commands work whether or not its server is running.
 */
const runWithPeerLinks = Effect.fn("environment.runWithPeerLinks")(function* <A, E>(
  flags: CliAuthLocationFlags,
  run: (links: PeerLinks.PeerLinks["Service"]) => Effect.Effect<A, E>,
  options?: { readonly quietLogs?: boolean },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, options);
  return yield* PeerLinks.PeerLinks.pipe(
    Effect.flatMap(run),
    // A refused or unreachable link is an expected outcome: print its message, not a stack.
    Effect.catchIf(Schema.is(PeerLinkError), (error) =>
      Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
    ),
    Effect.provide(
      PeerLinks.layer.pipe(
        Layer.provide(Layer.mergeAll(ServerSecretStore.layer, SqlitePersistence.layerCliConfig)),
        Layer.provide(ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer))),
        Layer.provide(
          ServerSettings.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSecretStore.layer,
                SqlitePersistence.layerCliConfig,
                ManagedPolicy.layer,
              ),
            ),
          ),
        ),
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(
          Layer.succeed(References.MinimumLogLevel, options?.quietLogs ? "Error" : config.logLevel),
        ),
      ),
    ),
  );
});

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const encodeLinks = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.toEncoded(Schema.Unknown))),
);

const formatLinks = (links: ReadonlyArray<PeerLinkSummary>) =>
  links.length === 0
    ? "No linked environments.\n"
    : `${links
        .map(
          (link) =>
            `${link.label} (${link.environmentId})\n  ${link.status}, access ${link.access}, expires ${DateTime.formatIso(link.expiresAt)}\n  ${link.urls.join(", ")}${link.lastError === null ? "" : `\n  last error: ${link.lastError}`}`,
        )
        .join("\n\n")}\n`;

export class EnvironmentLinkUsageError extends Schema.TaggedError<EnvironmentLinkUsageError>()(
  "EnvironmentLinkUsageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class EnvironmentLinkBatchError extends Schema.TaggedError<EnvironmentLinkBatchError>()(
  "EnvironmentLinkBatchError",
  { failed: Schema.Number, total: Schema.Number },
) {
  override get message(): string {
    return `${this.failed} of ${this.total} environments were not linked.`;
  }
}

export class EnvironmentServerNotRunningError extends Schema.TaggedError<EnvironmentServerNotRunningError>()(
  "EnvironmentServerNotRunningError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `No running T3 Code server uses ${this.baseDir}. Start T3 Code, then retry.`;
  }
}

export class EnvironmentServerUnreachableError extends Schema.TaggedError<EnvironmentServerUnreachableError>()(
  "EnvironmentServerUnreachableError",
  { origin: Schema.String, cause: Schema.Defect() },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    const reason = this.cause instanceof Error ? ` ${this.cause.message}` : "";
    return `Could not reach the T3 Code server at ${this.origin}.${reason}`;
  }
}

export class EnvironmentToolFailedError extends Schema.TaggedError<EnvironmentToolFailedError>()(
  "EnvironmentToolFailedError",
  { tool: Schema.String, detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

export class EnvironmentRecycleIdleError extends Schema.TaggedError<EnvironmentRecycleIdleError>()(
  "EnvironmentRecycleIdleError",
  { failed: Schema.Number, total: Schema.Number },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `${this.failed} of ${this.total} environments failed to recycle idle sessions.`;
  }
}

const RecycleIdleCliError = Schema.Union([
  EnvironmentLinkUsageError,
  EnvironmentServerNotRunningError,
  EnvironmentServerUnreachableError,
  EnvironmentToolFailedError,
  EnvironmentRecycleIdleError,
]);
const isRecycleIdleCliError = Schema.is(RecycleIdleCliError);

const reportRecycleErrors = <A, E, R>(effect: Effect.Effect<A, E, R>, quietStderr: boolean) =>
  effect.pipe(
    Effect.tapError((error) =>
      isRecycleIdleCliError(error) && !(quietStderr && error._tag === "EnvironmentRecycleIdleError")
        ? Console.error(error.message)
        : Effect.void,
    ),
  );

const McpToolResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
  content: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
  ),
});
const decodeMcpToolResult = Schema.decodeUnknownEffect(McpToolResult);
const decodeMcpFailureText = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestratorMcpFailure),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const mcpToolFailureDetail = (result: typeof McpToolResult.Type) => {
  const text = result.content?.find((part) => part.text !== undefined)?.text ?? "";
  return Option.match(decodeMcpFailureText(text), {
    onNone: () => text || "The tool call failed.",
    onSome: (failure) => failure.message,
  });
};

const makeEnvironmentTools = (session: McpToolSession, origin: string) => {
  const unexpected = (tool: string) =>
    new EnvironmentToolFailedError({
      tool,
      detail: `The server sent an unexpected ${tool} result. Update the t3 CLI to match the server.`,
    });
  return {
    call: Effect.fn("cli.environment.callTool")(function* <S extends Schema.Decoder<unknown>>(
      tool: string,
      args: Readonly<Record<string, unknown>>,
      schema: S,
    ): Effect.fn.Return<S["Type"], EnvironmentServerUnreachableError | EnvironmentToolFailedError> {
      const raw = yield* session
        .call(tool, args)
        .pipe(Effect.mapError((cause) => new EnvironmentServerUnreachableError({ origin, cause })));
      const result = yield* decodeMcpToolResult(raw).pipe(Effect.mapError(() => unexpected(tool)));
      if (result.isError === true) {
        return yield* new EnvironmentToolFailedError({
          tool,
          detail: mcpToolFailureDetail(result),
        });
      }
      return yield* Schema.decodeUnknownEffect(schema)(result.structuredContent).pipe(
        Effect.mapError(() => unexpected(tool)),
      );
    }),
  };
};
type EnvironmentTools = ReturnType<typeof makeEnvironmentTools>;

const withEnvironmentTools = Effect.fn("environment.withEnvironmentTools")(function* <A, E, R>(
  flags: CliAuthLocationFlags & { readonly json: boolean },
  run: (tools: EnvironmentTools) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
  const minimumLogLevel = flags.json ? "Error" : config.logLevel;
  return yield* Effect.gen(function* () {
    const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(runtimeState)) {
      return yield* new EnvironmentServerNotRunningError({ baseDir: config.baseDir });
    }
    const origin = runtimeState.value.origin;
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const issued = yield* Effect.acquireRelease(
      environmentAuth.issueMcpClientSession({
        label: "t3 environment cli",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      }),
      (session) =>
        environmentAuth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
    const session = yield* mcpToolSession({
      endpoint: new URL("/mcp", origin).href,
      authorization: `Bearer ${issued.token}`,
      clientName: "t3-environment-cli",
    }).pipe(Effect.mapError((cause) => new EnvironmentServerUnreachableError({ origin, cause })));
    return yield* run(makeEnvironmentTools(session, origin));
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

interface RecycleIdleTargetOutcome {
  readonly environmentId: string;
  readonly label: string;
  readonly ok: boolean;
  readonly recycledSessionCount: number;
  readonly unloadedThreadCount: number;
  readonly skippedBusyCount: number;
  readonly skippedPendingRequestCount: number;
  readonly skippedBackgroundWorkCount: number;
  readonly skippedNonResumableCount: number;
  readonly refreshedProviders: boolean;
  readonly error: string | null;
}

const formatRecycleOutcomes = (outcomes: ReadonlyArray<RecycleIdleTargetOutcome>) =>
  `${outcomes
    .map((item) =>
      item.ok
        ? `${item.label} (${item.environmentId}): recycled=${item.recycledSessionCount}, unloaded=${item.unloadedThreadCount}, skipped(busy=${item.skippedBusyCount}, pending=${item.skippedPendingRequestCount}, bg=${item.skippedBackgroundWorkCount}, nonResumable=${item.skippedNonResumableCount}), refreshedProviders=${item.refreshedProviders}`
        : `${item.label} (${item.environmentId}): failed: ${item.error ?? "unknown error"}`,
    )
    .join("\n")}\n`;

const RECYCLE_IDLE_CONCURRENCY = 4;

/** Pairings a batch opens at once, so a fleet is not signed in to all at the same moment. */
const LINK_BATCH_CONCURRENCY = 4;

const FAILURE_KIND_LABELS = {
  unreachable: "unreachable",
  code_refused: "code refused",
  wrong_environment: "wrong environment answered",
  other: "failed",
} as const;

/**
 * How a result line names its entry: the address's origin, since a username,
 * password, path or query in it may be a credential and stdout is kept in logs.
 */
const linkBatchEntryName = (entry: { readonly line: number; readonly url: string }) => {
  const parsed = URL.parse(entry.url);
  return parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")
    ? parsed.origin
    : `line ${entry.line}`;
};

/** One `<url> <pairing-code>` per line; blank lines and `#` comments are skipped. */
const parseLinkBatch = (text: string) =>
  text.split(/\r?\n/).flatMap((raw, index) => {
    const fields = raw.trim().split(/\s+/);
    if (raw.trim().length === 0 || raw.trim().startsWith("#")) return [];
    const [url, pairingCode] = fields;
    return [
      url !== undefined && pairingCode !== undefined && fields.length === 2
        ? { line: index + 1, url, pairingCode }
        : { line: index + 1, url: url ?? "", pairingCode: null },
    ];
  });

const linkBatch = Effect.fn("environment.linkBatch")(function* (
  links: PeerLinks.PeerLinks["Service"],
  text: string,
  access: AuthMcpClientAccess,
) {
  const entries = parseLinkBatch(text);
  if (entries.length === 0) {
    return yield* new EnvironmentLinkUsageError({
      detail: "Nothing to link: expected lines of `<url> <pairing-code>`.",
    });
  }
  // Results never include a pairing code, only where it was sent.
  const outcomes = yield* Effect.forEach(
    entries,
    (entry) =>
      entry.pairingCode === null
        ? Effect.succeed({
            linked: false,
            text: `line ${entry.line}: failed: expected \`<url> <pairing-code>\``,
          })
        : links.linkUnlessLinked({ url: entry.url, pairingCode: entry.pairingCode, access }).pipe(
            Effect.map(({ link, alreadyLinked }) => ({
              linked: true,
              text: alreadyLinked
                ? `${linkBatchEntryName(entry)}: already linked as ${link.label} (${link.environmentId}), left as it is`
                : `${linkBatchEntryName(entry)}: linked ${link.label} (${link.environmentId}) with ${link.access} access`,
            })),
            Effect.catch((error) =>
              Effect.succeed({
                linked: false,
                text: `${linkBatchEntryName(entry)}: ${FAILURE_KIND_LABELS[peerLinkFailureKind(error)]}: ${error.message}`,
              }),
            ),
          ),
    { concurrency: LINK_BATCH_CONCURRENCY },
  );
  const failed = outcomes.filter((outcome) => !outcome.linked).length;
  yield* Console.log(
    `${outcomes.map((outcome) => outcome.text).join("\n")}\n\n${outcomes.length - failed} of ${outcomes.length} linked.\n`,
  );
  if (failed > 0) {
    return yield* new EnvironmentLinkBatchError({ failed, total: outcomes.length });
  }
});

const readLinkBatch = Effect.fn("environment.readLinkBatch")(function* (from: string) {
  if (from === "-") {
    return yield* Stdio.Stdio.pipe(
      Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(yield* expandHomePath(from));
});

const environmentLinkCommand = Command.make("link", {
  ...authLocationFlags,
  url: Argument.String("url").pipe(
    Argument.withDescription(
      "Where the other environment answers: its T3 Connect, Tailscale, LAN or loopback address.",
    ),
    Argument.optional,
  ),
  alternateUrl: Flag.String("url").pipe(
    Flag.withDescription("Another address for the same environment, tried after the first."),
    Flag.atLeast(0),
  ),
  pairingCode: Flag.String("pairing-code").pipe(
    Flag.withDescription("A pairing code from the other environment (`t3 pair` there)."),
    Flag.optional,
  ),
  from: Flag.String("from").pipe(
    Flag.withDescription(
      "Link several environments: a file with one `<url> <pairing-code>` per line, or - for stdin. Environments already linked are left as they are.",
    ),
    Flag.optional,
  ),
  access: Flag.Literals("access", AuthMcpClientAccess.literals).pipe(
    Flag.withDescription(
      "What this environment's agents may do there: read-only, or the broadest runtime mode.",
    ),
    Flag.withDefault("approval-required" as const),
  ),
}).pipe(
  Command.withDescription(
    "Link another T3 Code environment, so agents here can work there. It shows up there under Authorized clients in Settings → Sharing & access, where it can be revoked.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.from)) {
        if (
          Option.isSome(flags.url) ||
          Option.isSome(flags.pairingCode) ||
          flags.alternateUrl.length > 0
        ) {
          return yield* new EnvironmentLinkUsageError({
            detail: "--from takes its addresses and pairing codes from the file.",
          });
        }
        const text = yield* readLinkBatch(flags.from.value);
        return yield* runWithPeerLinks(flags, (links) => linkBatch(links, text, flags.access));
      }
      if (Option.isNone(flags.url) || Option.isNone(flags.pairingCode)) {
        return yield* new EnvironmentLinkUsageError({
          detail: "Give an address and --pairing-code, or --from <file>.",
        });
      }
      const url = flags.url.value;
      const pairingCode = flags.pairingCode.value;
      return yield* runWithPeerLinks(flags, (links) =>
        Effect.gen(function* () {
          const linked = yield* links.link({
            url,
            alternateUrls: flags.alternateUrl,
            pairingCode,
            access: flags.access,
          });
          yield* Console.log(
            `Linked ${linked.label} (${linked.environmentId}) with ${linked.access} access, until ${DateTime.formatIso(linked.expiresAt)}.\n`,
          );
        }),
      );
    }),
  ),
);

const environmentListCommand = Command.make("list", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("List linked environments and whether each answers now."),
  Command.withHandler((flags) =>
    runWithPeerLinks(
      flags,
      (links) =>
        Effect.gen(function* () {
          const listed = yield* links.list;
          yield* Console.log(flags.json ? `${yield* encodeLinks(listed)}\n` : formatLinks(listed));
        }),
      { quietLogs: flags.json },
    ),
  ),
);

const environmentUnlinkCommand = Command.make("unlink", {
  ...authLocationFlags,
  environmentId: Argument.String("environment-id").pipe(
    Argument.withDescription("The linked environment's id, from `t3 environment list`."),
    Argument.withSchema(Schema.String.pipe(Schema.decodeTo(Schema.toType(EnvironmentId)))),
  ),
}).pipe(
  Command.withDescription(
    "Forget a linked environment here, and end its session there when that environment answers.",
  ),
  Command.withHandler((flags) =>
    runWithPeerLinks(flags, (links) =>
      Effect.gen(function* () {
        const { removed, endedThere } = yield* links.unlink(flags.environmentId);
        yield* Console.log(
          !removed
            ? `No linked environment ${flags.environmentId}.\n`
            : endedThere
              ? `Forgot ${flags.environmentId} and ended its session there.\n`
              : `Forgot ${flags.environmentId}. It did not answer, so revoke it in that environment's Sharing & access to end its session there.\n`,
        );
      }),
    ),
  ),
);

const environmentRecycleIdleCommand = Command.make("recycle-idle", {
  ...authLocationFlags,
  allLinked: Flag.Boolean("all-linked").pipe(
    Flag.withDescription(
      "Recycle idle sessions on this environment and every reachable linked environment.",
    ),
    Flag.withDefault(false),
  ),
  environmentId: Flag.String("environment-id").pipe(
    Flag.withDescription("Linked environment id to recycle idle sessions on."),
    Flag.optional,
  ),
  noRefreshProviders: Flag.Boolean("no-refresh-providers").pipe(
    Flag.withDescription("Skip refreshing providers after recycling idle sessions."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Close purely idle agent sessions while keeping busy, waiting, background-work, and non-resumable sessions running.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.allLinked && Option.isSome(flags.environmentId)) {
        return yield* new EnvironmentLinkUsageError({
          detail: "Pass either --all-linked or --environment-id, not both.",
        });
      }
      const refreshProviders = !flags.noRefreshProviders;
      const callTarget = (
        tools: EnvironmentTools,
        target: { readonly environmentId?: string; readonly label: string },
      ): Effect.Effect<RecycleIdleTargetOutcome> =>
        tools
          .call(
            "t3_environment_recycle_idle_sessions",
            {
              ...(target.environmentId === undefined
                ? {}
                : { environmentId: target.environmentId }),
              refreshProviders,
            },
            OrchestratorMcpEnvironmentRecycleIdleSessionsResult,
          )
          .pipe(
            Effect.map((result): RecycleIdleTargetOutcome => ({
              environmentId: result.environmentId,
              label: result.label,
              ok: true,
              recycledSessionCount: result.recycledSessionCount,
              unloadedThreadCount: result.unloadedThreadCount,
              skippedBusyCount: result.skippedBusyCount,
              skippedPendingRequestCount: result.skippedPendingRequestCount,
              skippedBackgroundWorkCount: result.skippedBackgroundWorkCount,
              skippedNonResumableCount: result.skippedNonResumableCount,
              refreshedProviders: result.refreshedProviders,
              error: null,
            })),
            Effect.catch((error) =>
              Effect.succeed<RecycleIdleTargetOutcome>({
                environmentId: target.environmentId ?? "local",
                label: target.label,
                ok: false,
                recycledSessionCount: 0,
                unloadedThreadCount: 0,
                skippedBusyCount: 0,
                skippedPendingRequestCount: 0,
                skippedBackgroundWorkCount: 0,
                skippedNonResumableCount: 0,
                refreshedProviders: false,
                error: error.message,
              }),
            ),
          );

      const results = yield* withEnvironmentTools(flags, (tools) =>
        Effect.gen(function* () {
          if (Option.isSome(flags.environmentId)) {
            const targetId = flags.environmentId.value.trim();
            if (targetId.length === 0) {
              return yield* new EnvironmentLinkUsageError({
                detail: "--environment-id must not be empty.",
              });
            }
            return [
              yield* callTarget(tools, {
                environmentId: targetId,
                label: targetId,
              }),
            ];
          }
          if (!flags.allLinked) {
            return [yield* callTarget(tools, { label: "local" })];
          }
          const linked = yield* runWithPeerLinks(flags, (links) => links.list, {
            quietLogs: flags.json,
          });
          const reachableLinked = linked.filter((link) => link.status === "reachable");
          const targets: ReadonlyArray<{
            readonly environmentId?: string;
            readonly label: string;
          }> = [
            { label: "local" },
            ...reachableLinked.map((link) => ({
              environmentId: link.environmentId,
              label: link.label,
            })),
          ];
          return yield* Effect.forEach(targets, (target) => callTarget(tools, target), {
            concurrency: RECYCLE_IDLE_CONCURRENCY,
          });
        }),
      );

      yield* Console.log(flags.json ? encodeJson({ results }) : formatRecycleOutcomes(results));
      const failed = results.filter((item) => !item.ok).length;
      if (failed > 0) {
        return yield* new EnvironmentRecycleIdleError({ failed, total: results.length });
      }
    }).pipe((effect) => reportRecycleErrors(effect, flags.json)),
  ),
);

export class EnvironmentNameUsageError extends Schema.TaggedError<EnvironmentNameUsageError>()(
  "EnvironmentNameUsageError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Writes `environmentName` in settings.json, so it works with the server stopped; a running
 * server reads the file as it is saved and renames itself on every connected client.
 */
const environmentNameCommand = Command.make("name", {
  baseDir: baseDirFlag,
  reset: Flag.Boolean("reset").pipe(
    Flag.withDescription("Use the machine's name again."),
    Flag.withDefault(false),
  ),
  name: Argument.String("name").pipe(
    Argument.withDescription("The new name. Leave it out to show the current one."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription("Show or change this environment's name on every device."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { settingsPath } = yield* resolveSettingsPaths(flags.baseDir);
      const name = Option.map(flags.name, (value) => value.trim());
      if (flags.reset && Option.isSome(name)) {
        return yield* new EnvironmentNameUsageError({
          detail: "Pass a name or --reset, not both.",
        });
      }
      if (flags.reset) {
        yield* updateSettingsFile(settingsPath, ({ environmentName: _name, ...rest }) => rest);
        yield* Console.log("This environment uses its machine name again.\n");
        return;
      }
      if (Option.isNone(name)) {
        const { settings } = yield* readSettingsObject(settingsPath);
        const saved =
          typeof settings.environmentName === "string" ? settings.environmentName.trim() : "";
        if (saved.length > 0) {
          yield* Console.log(`${saved}\n`);
          return;
        }
        const machineName = yield* resolveServerEnvironmentLabel({ cwdBaseName: "" }).pipe(
          Effect.provide(ProcessRunner.layer),
        );
        yield* Console.log(`${machineName} (the machine name)\n`);
        return;
      }
      if (name.value.length === 0 || name.value.length > ENVIRONMENT_NAME_MAX_LENGTH) {
        return yield* new EnvironmentNameUsageError({
          detail: `Use a name of 1 to ${ENVIRONMENT_NAME_MAX_LENGTH} characters, or --reset for the machine name.`,
        });
      }
      yield* updateSettingsFile(settingsPath, (settings) => ({
        ...settings,
        environmentName: name.value,
      }));
      yield* Console.log(`Renamed this environment to ${name.value}.\n`);
    }),
  ),
);

export const environmentCommand = Command.make("environment").pipe(
  Command.withDescription(
    "Name this environment, or link other T3 Code environments so agents here can work there.",
  ),
  Command.withSubcommands([
    environmentNameCommand,
    environmentLinkCommand,
    environmentListCommand,
    environmentUnlinkCommand,
    environmentRecycleIdleCommand,
  ]),
);
