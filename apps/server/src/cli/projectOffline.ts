import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { layerProjectService } from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

// fork: Windows admits the Git probes of offline project commands through the spawn worker.
const layerProjectCliSpawner = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return SpawnWorker.layer;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
  }),
);

/** Opens the database in this process. Import it lazily: it loads most of the server. */
export const layerProjectOffline = layerProjectService.pipe(
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(RepositoryIdentityResolver.layer),
  Layer.provideMerge(
    ProjectFaviconResolver.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(T3ProjectFileLoader.layer),
    ),
  ),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(
    ServerSettings.layer.pipe(
      Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layer)),
    ),
  ),
  // Built after acquireServerOwnership; layerCliConfig would contend with this process's own lock.
  Layer.provideMerge(SqlitePersistence.layerConfig),
  Layer.provide(layerProjectCliSpawner),
);

export const projectService = Effect.service(ProjectService.ProjectService);
