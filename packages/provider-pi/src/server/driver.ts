// User-wide ~/.pi/agent state makes continuation identity use default instance grouping.
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { PiSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { piUsageReader, type PiUsageReaderEnv } from "./usage.ts";
import { PiMaintenanceResolver } from "./maintenance.ts";
import type { PiAdapterDriverEnv } from "./adapter.ts";
import { PiProviderCapabilities } from "./capabilities.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import {
  buildInitialPiProviderSnapshot,
  checkPiProviderStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import { withPiBuiltinSlashCommands, type PiDiscoveredCommands } from "./commands.ts";
import { resolvePiLaunchArgs } from "./mcpInjection.ts";
import { resolvePiExecutableCommand } from "./rpc.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

const decodePiSettings = Schema.decodeSync(PiSettings);

const DRIVER_KIND = ProviderDriverKind.make("pi");

export type PiDriverEnv =
  | PiAdapterDriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

const hasExplicitPiExtensionArg = (args: ReadonlyArray<string>): boolean =>
  args.some(
    (arg) =>
      arg === "--extension" ||
      arg === "-e" ||
      arg.startsWith("--extension=") ||
      arg.startsWith("-e="),
  );

const mergeMachineCommands = (
  workspace: PiDiscoveredCommands,
  machine: Pick<ServerProvider, "slashCommands" | "skills">,
): PiDiscoveredCommands => {
  const slashCommandNames = new Set(workspace.slashCommands.map((command) => command.name));
  const skillNames = new Set(workspace.skills.map((skill) => skill.name));
  return {
    slashCommands: withPiBuiltinSlashCommands([
      ...workspace.slashCommands,
      ...machine.slashCommands.filter((command) => !slashCommandNames.has(command.name)),
    ]),
    skills: [...workspace.skills, ...machine.skills.filter((skill) => !skillNames.has(skill.name))],
  };
};

export const PiDriver: ProviderDriver<PiSettings, PiDriverEnv, PiUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Pi",
    supportsMultipleInstances: true,
  },
  usage: piUsageReader,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => decodePiSettings({}),
  create: Effect.fn("PiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    // Pi runs extensions' session_start in its cwd; the server's cwd is $HOME on packaged desktop.
    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "pi-status-probe");
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies PiSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolvePiExecutableCommand(effectiveConfig.binaryPath, processEnv).pipe(
        Effect.flatMap((resolvedBinaryPath) =>
          resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
            binaryPath: resolvedBinaryPath,
            env: processEnv,
            npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
          }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(PiProviderCapabilities),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => import("./adapter.ts"),
      create: ({ PiAdapterDriver }) =>
        PiAdapterDriver.create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
        }),
    });
    const checkProvider = fileSystem
      .makeDirectory(probeCwd, { recursive: true })
      .pipe(
        Effect.ignore,
        Effect.andThen(
          checkPiProviderStatus(effectiveConfig, processEnv, probeCwd, host.compatibility),
        ),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<PiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialPiProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichPiSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi snapshot.",
            cause,
          }),
      ),
    );

    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makePiTextGeneration }) =>
          makePiTextGeneration(effectiveConfig, processEnv, host.compatibility, () =>
            snapshot.getSnapshot.pipe(Effect.map((current) => current.version)),
          ),
        ),
      ),
    });

    const resolvedLaunchArgs = resolvePiLaunchArgs(effectiveConfig.launchArgs);
    // Avoid reloading user extensions per workspace when the workspace has no local Pi extensions
    // or settings; user extension commands are merged back from the ready machine snapshot.
    const canSkipWorkspaceExtensions = Effect.fnUntraced(function* (
      workspaceCwd: string,
      machineSnapshot: ServerProvider,
    ) {
      if (
        machineSnapshot.status !== "ready" ||
        !resolvedLaunchArgs.ok ||
        hasExplicitPiExtensionArg(resolvedLaunchArgs.args)
      ) {
        return false;
      }
      const cwdIsDirectory = yield* fileSystem.stat(workspaceCwd).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      );
      if (!cwdIsDirectory) return false;
      const projectPiDir = pathService.join(workspaceCwd, ".pi");
      const hasProjectPiDir = yield* fileSystem
        .exists(projectPiDir)
        .pipe(Effect.orElseSucceed(() => true));
      if (!hasProjectPiDir) return true;
      const [hasProjectExtensions, hasProjectSettings] = yield* Effect.all([
        fileSystem
          .exists(pathService.join(projectPiDir, "extensions"))
          .pipe(Effect.orElseSucceed(() => true)),
        fileSystem
          .exists(pathService.join(projectPiDir, "settings.json"))
          .pipe(Effect.orElseSucceed(() => true)),
      ]);
      return !hasProjectExtensions && !hasProjectSettings;
    });

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : snapshot.getSnapshot.pipe(
              Effect.flatMap((machineSnapshot) =>
                canSkipWorkspaceExtensions(workspaceCwd, machineSnapshot).pipe(
                  Effect.flatMap((skipExtensions) =>
                    discoverPiCommandsForCwd(effectiveConfig, processEnv, workspaceCwd, {
                      disableExtensions: skipExtensions,
                    }).pipe(
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      Effect.map((commands) =>
                        skipExtensions ? mergeMachineCommands(commands, machineSnapshot) : commands,
                      ),
                      Effect.mapError(
                        (cause) =>
                          new ProviderDriverError({
                            driver: DRIVER_KIND,
                            instanceId,
                            detail:
                              knownProviderFailureMessage(cause) ??
                              "Failed to discover Pi workspace commands.",
                            cause,
                          }),
                      ),
                    ),
                  ),
                  Effect.map((commands) => ({
                    ...machineSnapshot,
                    ...commands,
                    slashCommandsPending: false,
                  })),
                ),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
