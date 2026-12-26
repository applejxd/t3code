import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoPullRequestProvider from "./ForgejoPullRequestProvider.ts";

it.effect("filters listed pull requests by the requested state", () =>
  Effect.gen(function* () {
    // Forgejo answers a `state=closed` query with merged and closed-unmerged rows alike.
    const rows = [true, false].map((merged) => ({
      number: merged ? 1 : 2,
      title: `Pull request ${merged ? 1 : 2}`,
      body: "",
      html_url: `https://forge.example:3000/maria/project/pulls/${merged ? 1 : 2}`,
      user: { login: "maria" },
      state: "closed",
      merged,
      head: { ref: "feature", sha: "head-sha", repo: null },
      base: { ref: "main", sha: "base-sha", repo: null },
      created_at: "2026-10-12T00:00:00Z",
      updated_at: "2026-10-12T00:00:00Z",
      closed_at: "2026-10-13T00:00:00Z",
      merged_at: merged ? "2026-10-13T00:00:00Z" : null,
      labels: [],
    }));
    const provider = yield* ForgejoPullRequestProvider.make.pipe(
      Effect.provide(
        Layer.mock(ForgejoCli.ForgejoCli)({
          api: (input) => {
            const [path, query] = input.path.split("?");
            assert.strictEqual(path, "repos/maria/project/pulls");
            const params = new URLSearchParams(query);
            // A merged list asks Forgejo for closed rows and separates them itself.
            const state = params.get("state");
            assert.ok(state === "closed" || state === "open" || state === "all");
            const page = params.get("page") === "1" && state !== "open" ? rows : [];
            return Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(page)));
          },
        }),
      ),
    );
    const input = {
      cwd: "/forgejo",
      repository: "maria/project",
      host: "forge.example:3000",
      involvement: "all" as const,
      viewer: "maria",
      limit: 10,
    };
    const numbers = (state: "open" | "closed" | "merged" | "all") =>
      provider
        .listChangeRequests({ ...input, state })
        .pipe(Effect.map((page) => page.items.map((item) => item.number)));

    assert.deepStrictEqual(yield* numbers("merged"), [1]);
    assert.deepStrictEqual(yield* numbers("closed"), [2]);
    assert.deepStrictEqual(yield* numbers("all"), [1, 2]);
    assert.deepStrictEqual(yield* numbers("open"), []);
  }),
);

const fastForwardOnly = {
  cwd: "/forgejo",
  repository: "maria/project",
  host: "forge.example:3000",
  number: 3,
};
const fastForwardOnlySettings = {
  allow_merge_commits: false,
  allow_squash_merge: false,
  allow_rebase: false,
  allow_rebase_explicit: false,
  allow_fast_forward_only_merge: true,
  default_merge_style: "fast-forward-only",
};
const fastForwardOnlyProvider = (
  writes: Array<{ path: string; body: unknown; method?: string }>,
  mergeSettings: object = fastForwardOnlySettings,
  timeline: ReadonlyArray<{ type: string } | null> = [],
) =>
  ForgejoPullRequestProvider.make.pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          const [path, query] = input.path.split("?");
          const reply = (value: unknown) =>
            Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(value)));
          if (input.method === "POST") {
            writes.push({ path: input.path, body: input.body });
            return reply("");
          }
          if (input.method === "DELETE") {
            writes.push({ path: input.path, body: input.body, method: "DELETE" });
            return reply("");
          }
          switch (path) {
            case "user":
              return reply({ login: "maria" });
            case "repos/maria/project":
              return reply({
                full_name: "maria/project",
                permissions: { push: true, admin: true },
                ...mergeSettings,
              });
            case "repos/maria/project/pulls/3":
              return reply({
                number: 3,
                title: "Fast-forward me",
                body: "",
                html_url: "https://forge.example:3000/maria/project/pulls/3",
                user: { login: "maria" },
                state: "open",
                merged: false,
                mergeable: true,
                head: { ref: "feature", sha: "head-sha", repo: null },
                base: { ref: "main", sha: "base-sha", repo: null },
                merge_base: "base-sha",
                created_at: "2026-10-12T00:00:00Z",
                updated_at: "2026-10-12T00:00:00Z",
                closed_at: null,
                merged_at: null,
                labels: [],
              });
            case "repos/maria/project/branches/main":
              return reply({});
            case "repos/maria/project/issues/3/timeline":
              // Without a `link` header the provider pages until one comes back empty.
              return reply(new URLSearchParams(query).get("page") === "1" ? timeline : []);
            default:
              return reply([]);
          }
        },
      }),
    ),
  );

it.effect("offers a fast-forward merge on a repository that only allows fast-forward", () =>
  Effect.gen(function* () {
    const provider = yield* fastForwardOnlyProvider([]);
    const detail = yield* provider.getChangeRequest(fastForwardOnly);
    const allowed = provider.capabilities.mergeMethods.filter(
      (method) => detail.mergeCapabilities[method],
    );
    assert.deepStrictEqual(allowed, ["fast-forward"]);
  }),
);

it.effect("schedules a squash merge for when checks succeed", () =>
  Effect.gen(function* () {
    const writes: Array<{ path: string; body: unknown }> = [];
    const provider = yield* fastForwardOnlyProvider(writes, {});
    yield* provider.runAction({
      ...fastForwardOnly,
      action: "enable-auto-merge",
      mergeMethod: "squash",
    });
    assert.deepStrictEqual(writes, [
      {
        path: "repos/maria/project/pulls/3/merge",
        body: { Do: "squash", delete_branch_after_merge: false, merge_when_checks_succeed: true },
      },
    ]);
  }),
);

it.effect("reads auto-merge state from the latest timeline schedule event", () =>
  Effect.gen(function* () {
    const autoMerge = (timeline: ReadonlyArray<{ type: string }>) =>
      fastForwardOnlyProvider([], {}, timeline).pipe(
        Effect.flatMap((provider) => provider.getChangeRequest(fastForwardOnly)),
        Effect.map((detail) => detail.autoMergeEnabled),
      );
    assert.strictEqual(yield* autoMerge([]), false);
    assert.strictEqual(
      yield* autoMerge([{ type: "comment" }, { type: "pull_scheduled_merge" }, { type: "label" }]),
      true,
    );
    assert.strictEqual(
      yield* autoMerge([{ type: "pull_scheduled_merge" }, { type: "pull_cancel_scheduled_merge" }]),
      false,
    );
  }),
);

// Forgejo answers `null` for a timeline event whose referenced issue or comment is gone.
it.effect("reads auto-merge state past a null timeline entry", () =>
  Effect.gen(function* () {
    const detail = yield* fastForwardOnlyProvider([], {}, [
      { type: "comment" },
      null,
      { type: "pull_scheduled_merge" },
    ]).pipe(Effect.flatMap((provider) => provider.getChangeRequest(fastForwardOnly)));
    assert.strictEqual(detail.autoMergeEnabled, true);
  }),
);

// An empty `link` header marks the last page.
const labelPage = (value: unknown) =>
  Effect.succeed({
    ...TestSourceControlHost.processOutput(JSON.stringify(value)),
    stderr: "link: \n",
  });

it.effect("lists organization labels after repository labels, tolerating a personal owner", () =>
  Effect.gen(function* () {
    // A stateful pull request: org labels refuse a DELETE by id as Forgejo 17 does, and
    // `afterRead` lands another user's edit right after the next read is answered.
    const catalog = [
      { id: 3, name: "bug", color: "d73a4a" },
      { id: 4, name: "wip", color: "cccccc" },
      { id: 101, name: "security", color: "ff0000" },
    ];
    let applied: Array<number> = [];
    let afterRead: (() => void) | undefined;
    const respond = (
      input: ForgejoCli.ForgejoApiInput,
      orgLabels: ReturnType<typeof labelPage> | Effect.Effect<never, ForgejoCli.ForgejoCliError>,
    ) => {
      const [route] = input.path.split("?");
      const body = input.body as { labels: Array<number> } | undefined;
      if (route === "repos/forgejo/acme/web/issues/3/labels") {
        if (input.method === "POST")
          applied = [...applied, ...body!.labels.filter((id) => !applied.includes(id))];
        if (input.method === "PUT") applied = [...body!.labels];
        return labelPage("");
      }
      const deleted = /^repos\/forgejo\/acme\/web\/issues\/3\/labels\/(\d+)$/.exec(route ?? "");
      if (deleted && input.method === "DELETE") {
        const id = Number(deleted[1]);
        if (id === 101)
          return Effect.fail(
            new ForgejoCli.ForgejoCliError({
              command: "fj",
              cwd: "/forgejo",
              detail: "label does not exist",
              httpStatus: 422,
            }),
          );
        applied = applied.filter((other) => other !== id);
        return labelPage("");
      }
      if (route === "repos/forgejo/acme/web/labels") {
        return labelPage(catalog.filter((label) => label.id < 100));
      }
      if (route === "orgs/acme/labels") return orgLabels;
      if (route === "repos/forgejo/acme/web/pulls/3") {
        return labelPage({
          number: 3,
          title: "Tighten auth",
          body: "",
          html_url: "https://forge.example:3000/forgejo/acme/web/pulls/3",
          user: { login: "maria" },
          state: "open",
          merged: false,
          head: { ref: "feature", sha: "head-sha", repo: null },
          base: { ref: "main", sha: "base-sha", repo: null },
          created_at: "2026-10-12T00:00:00Z",
          updated_at: "2026-10-12T00:00:00Z",
          closed_at: null,
          merged_at: null,
          labels: catalog.filter((label) => applied.includes(label.id)),
        });
      }
      return Effect.die(`unexpected route ${route}`);
    };
    const make = (
      orgLabels: ReturnType<typeof labelPage> | Effect.Effect<never, ForgejoCli.ForgejoCliError>,
    ) =>
      ForgejoPullRequestProvider.make.pipe(
        Effect.provide(
          Layer.mock(ForgejoCli.ForgejoCli)({
            api: (input) =>
              Effect.suspend(() => {
                const response = respond(input, orgLabels);
                const edit = input.method === undefined ? afterRead : undefined;
                if (!edit) return response;
                afterRead = undefined;
                edit();
                return response;
              }),
          }),
        ),
      );
    const input = { cwd: "/forgejo", repository: "forgejo/acme/web", host: "forge.example:3000" };

    const org = yield* make(
      labelPage([
        { id: 99, name: "bug", color: "000000" },
        { id: 101, name: "security", color: "ff0000" },
      ]),
    );
    assert.deepStrictEqual(yield* org.listRepositoryLabels!(input), {
      items: [
        { name: "bug", color: "d73a4a" },
        { name: "wip", color: "cccccc" },
        { name: "security", color: "ff0000" },
      ],
      truncated: false,
    });
    const pull = { ...input, number: 3 };
    yield* org.setLabels!({ ...pull, labels: ["bug", "security"], applied: true });
    assert.deepStrictEqual(applied, [3, 101]);
    assert.deepStrictEqual(yield* org.listLabelCandidates!(pull), {
      candidates: [
        { name: "bug", color: "d73a4a", description: null, isApplied: true },
        { name: "wip", color: "cccccc", description: null, isApplied: false },
        { name: "security", color: "ff0000", description: null, isApplied: true },
      ],
      truncated: false,
    });

    afterRead = () => {
      applied = [...applied, 4];
    };
    yield* org.setLabels!({ ...pull, labels: ["bug"], applied: false });
    assert.deepStrictEqual(applied, [101, 4]);
    yield* org.setLabels!({ ...pull, labels: ["security"], applied: false });
    assert.deepStrictEqual(applied, [4]);

    const personal = yield* make(
      Effect.fail(
        new ForgejoCli.ForgejoCliError({
          command: "fj",
          cwd: "/forgejo",
          detail: "404",
          reason: "not-found",
          httpStatus: 404,
        }),
      ),
    );
    assert.deepStrictEqual(yield* personal.listRepositoryLabels!(input), {
      items: [
        { name: "bug", color: "d73a4a" },
        { name: "wip", color: "cccccc" },
      ],
      truncated: false,
    });
  }),
);

const actionsInput = { cwd: "/forgejo", repository: "maria/project", host: "forge.example:3000" };
const actionsProvider = (
  calls: Array<{ path: string; method?: string; allowTruncated?: boolean }>,
  options?: { readonly rerunStatus?: number; readonly truncatedLog?: boolean },
) =>
  ForgejoPullRequestProvider.make.pipe(
    Effect.provide(
      Layer.mock(ForgejoCli.ForgejoCli)({
        api: (input) => {
          calls.push({
            path: input.path,
            ...(input.method ? { method: input.method } : {}),
            ...(input.allowTruncated === undefined ? {} : { allowTruncated: input.allowTruncated }),
          });
          const reply = (text: string, stdoutTruncated = false) =>
            Effect.succeed({ ...TestSourceControlHost.processOutput(text), stdoutTruncated });
          const notFound = () =>
            Effect.fail(
              new ForgejoCli.ForgejoCliError({
                command: "gt",
                cwd: "/forgejo",
                detail: "Forgejo repository or pull request was not found.",
                reason: "not-found",
                httpStatus: 404,
              }),
            );
          switch (input.path) {
            case "repos/maria/project/actions/runs/21/jobs?limit=50&page=1":
              return reply(
                JSON.stringify({
                  total_count: 3,
                  jobs: [
                    {
                      id: 68,
                      run_id: 21,
                      html_url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/68",
                      conclusion: "success",
                    },
                    {
                      id: 69,
                      run_id: 21,
                      html_url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/69",
                      conclusion: "failure",
                    },
                    {
                      id: 71,
                      run_id: 21,
                      html_url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/71",
                      conclusion: "failure",
                    },
                  ],
                }),
              );
            case "repos/maria/project/actions/runs/7/jobs?limit=50&page=1":
              // Forgejo-style links use the job's index within the run rather than its id.
              return reply(
                JSON.stringify({
                  total_count: 1,
                  jobs: [
                    {
                      id: 105,
                      run_id: 7,
                      html_url: "https://forge.example:3000/maria/project/actions/runs/7/jobs/0",
                      conclusion: "failure",
                    },
                  ],
                }),
              );
            case "repos/maria/project/actions/jobs/69/logs":
              return reply("one\ntwo\nthree\n", options?.truncatedLog === true);
            case "repos/maria/project/actions/jobs/71/logs":
              return reply("");
            case "repos/maria/project/actions/jobs/105/logs":
              return reply("indexed job failed\n");
            case "repos/maria/project/actions/runs/21/rerun-failed-jobs":
            case "repos/maria/project/actions/runs/21/jobs/69/rerun":
              if (options?.rerunStatus === 404) return notFound();
              if (options?.rerunStatus === 409) {
                return Effect.fail(
                  new ForgejoCli.ForgejoCliError({
                    command: "gt",
                    cwd: "/forgejo",
                    detail: "Forgejo API request failed (HTTP 409).",
                    httpStatus: 409,
                  }),
                );
              }
              return reply("");
            default:
              return notFound();
          }
        },
      }),
    ),
  );

it.effect("reads check logs via run job lookup, matching both job-id and index links", () =>
  Effect.gen(function* () {
    const calls: Array<{ path: string; method?: string; allowTruncated?: boolean }> = [];
    const provider = yield* actionsProvider(calls);
    const logs = yield* provider.getCheckLogs!({
      ...actionsInput,
      tailLines: 2,
      checks: [
        { name: "unit", url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/69" },
        { name: "gate", url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/71" },
        { name: "index", url: "https://forge.example:3000/maria/project/actions/runs/7/jobs/0" },
        {
          name: "unmatched",
          url: "https://forge.example:3000/maria/project/actions/runs/7/jobs/9",
        },
        {
          name: "missingRun",
          url: "https://forge.example:3000/maria/project/actions/runs/404/jobs/1",
        },
        { name: "otherHost", url: "https://other.example/maria/project/actions/runs/99/jobs/1" },
        { name: "otherRepo", url: "https://forge.example:3000/other/repo/actions/runs/99/jobs/1" },
        { name: "none", url: null },
      ],
    });
    assert.deepStrictEqual(
      logs.map(({ name, log, truncated }) => ({ name, log, truncated })),
      [
        { name: "unit", log: "two\nthree", truncated: true },
        { name: "gate", log: null, truncated: false },
        { name: "index", log: "indexed job failed", truncated: false },
        { name: "unmatched", log: null, truncated: false },
        { name: "missingRun", log: null, truncated: false },
        { name: "otherHost", log: null, truncated: false },
        { name: "otherRepo", log: null, truncated: false },
        { name: "none", log: null, truncated: false },
      ],
    );
    assert.match(logs[1]!.detail!, /empty log/);
    assert.match(logs[3]!.detail!, /does not match this check link/);
    assert.match(logs[4]!.detail!, /does not expose Actions job details/);
    assert.match(logs[5]!.detail!, /not a Forgejo Actions job/);
    assert.match(logs[6]!.detail!, /not a Forgejo Actions job/);
    // Checks sharing a run query its job list once, and foreign links never call the API.
    assert.strictEqual(
      calls.filter((call) => call.path.startsWith("repos/maria/project/actions/runs/21/jobs"))
        .length,
      1,
    );
    assert.isFalse(calls.some((call) => call.path.includes("/runs/99/")));
    assert.isTrue(
      calls.find((call) => call.path === "repos/maria/project/actions/jobs/69/logs")
        ?.allowTruncated,
    );

    const truncatedProvider = yield* actionsProvider([], { truncatedLog: true });
    const truncatedLogs = yield* truncatedProvider.getCheckLogs!({
      ...actionsInput,
      tailLines: 10,
      checks: [
        { name: "unit", url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/69" },
      ],
    });
    assert.deepStrictEqual(truncatedLogs, [
      {
        name: "unit",
        url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/69",
        log: "one\ntwo\nthree",
        truncated: true,
        detail: "The log is too large; this is from its start.",
      },
    ]);
  }),
);

it.effect("re-runs all failed jobs of a run together, or one job at a time otherwise", () =>
  Effect.gen(function* () {
    const unit = {
      name: "unit",
      url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/69",
    };
    const gate = {
      name: "gate",
      url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/71",
    };
    const lint = {
      name: "lint",
      url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/68",
    };

    const allFailedCalls: Array<{ path: string; method?: string }> = [];
    const allFailedProvider = yield* actionsProvider(allFailedCalls);
    assert.deepStrictEqual(
      yield* allFailedProvider.rerunChecks!({ ...actionsInput, checks: [unit, gate] }),
      [
        { name: "unit", rerun: true, detail: null },
        { name: "gate", rerun: true, detail: null },
      ],
    );
    assert.deepStrictEqual(
      allFailedCalls.filter((call) => call.method === "POST").map((call) => call.path),
      ["repos/maria/project/actions/runs/21/rerun-failed-jobs"],
    );

    // When the selection does not match the run's failed set, only the first job is re-run.
    const partialCalls: Array<{ path: string; method?: string }> = [];
    const partialProvider = yield* actionsProvider(partialCalls);
    const partial = yield* partialProvider.rerunChecks!({ ...actionsInput, checks: [unit, lint] });
    assert.deepStrictEqual(partial[0], { name: "unit", rerun: true, detail: null });
    assert.strictEqual(partial[1]!.rerun, false);
    assert.match(partial[1]!.detail!, /one job of a run at a time/);
    assert.deepStrictEqual(
      partialCalls.filter((call) => call.method === "POST").map((call) => call.path),
      ["repos/maria/project/actions/runs/21/jobs/69/rerun"],
    );

    const refusing = yield* actionsProvider([], { rerunStatus: 409 });
    assert.deepStrictEqual(yield* refusing.rerunChecks!({ ...actionsInput, checks: [unit] }), [
      { name: "unit", rerun: false, detail: "Forgejo API request failed (HTTP 409)." },
    ]);

    const unsupported = yield* actionsProvider([], { rerunStatus: 404 });
    const notFound = yield* unsupported.rerunChecks!({ ...actionsInput, checks: [unit] });
    assert.strictEqual(notFound[0]!.rerun, false);
    assert.match(notFound[0]!.detail!, /does not support re-running Actions jobs/);
  }),
);

it.effect(
  "paginates run jobs across total_count, x-total-count, link headers, and falls back past the page cap",
  () =>
    Effect.gen(function* () {
      const makeJob = (id: number, run: number, conclusion = "failure") => ({
        id,
        run_id: run,
        html_url: `https://forge.example:3000/maria/project/actions/runs/${run}/jobs/${id}`,
        conclusion,
      });

      const makePaged = (
        mode: "total-count" | "header-total" | "link" | "overflow",
        posts: Array<string>,
      ) =>
        ForgejoPullRequestProvider.make.pipe(
          Effect.provide(
            Layer.mock(ForgejoCli.ForgejoCli)({
              api: (input) => {
                if (input.method === "POST") {
                  posts.push(input.path);
                  return Effect.succeed(TestSourceControlHost.processOutput(""));
                }
                const page = Number(new URLSearchParams(input.path.split("?")[1]).get("page"));
                if (mode === "overflow") {
                  return Effect.succeed(
                    TestSourceControlHost.processOutput(
                      JSON.stringify({ jobs: [makeJob(page, 30)], total_count: 999 }),
                    ),
                  );
                }
                const jobs = page === 1 ? [makeJob(10, 30)] : page === 2 ? [makeJob(20, 30)] : [];
                const body =
                  mode === "total-count"
                    ? JSON.stringify({ jobs, total_count: 2 })
                    : JSON.stringify({ jobs });
                const stderr =
                  mode === "header-total"
                    ? "HTTP/1.1 200\nx-total-count: 2\n"
                    : mode === "link" && page === 1
                      ? 'HTTP/1.1 200\nlink: <https://forge.example:3000/api/v1/repos/maria/project/actions/runs/30/jobs?limit=50&page=2>; rel="next"\n'
                      : "HTTP/1.1 200\n";
                return Effect.succeed({ ...TestSourceControlHost.processOutput(body), stderr });
              },
            }),
          ),
        );

      const twoChecks = [
        { name: "first", url: "https://forge.example:3000/maria/project/actions/runs/30/jobs/10" },
        { name: "second", url: "https://forge.example:3000/maria/project/actions/runs/30/jobs/20" },
      ];
      for (const mode of ["total-count", "header-total", "link"] as const) {
        const posts: Array<string> = [];
        const provider = yield* makePaged(mode, posts);
        assert.deepStrictEqual(
          yield* provider.rerunChecks!({ ...actionsInput, checks: twoChecks }),
          [
            { name: "first", rerun: true, detail: null },
            { name: "second", rerun: true, detail: null },
          ],
        );
        assert.deepStrictEqual(posts, ["repos/maria/project/actions/runs/30/rerun-failed-jobs"]);
      }

      // Past MAX_RUN_JOB_PAGES, the failed set is incomplete so rerun-failed-jobs is skipped.
      const overflowPosts: Array<string> = [];
      const overflow = yield* makePaged("overflow", overflowPosts);
      const overflowResult = yield* overflow.rerunChecks!({
        ...actionsInput,
        checks: [
          { name: "j1", url: "https://forge.example:3000/maria/project/actions/runs/30/jobs/1" },
          { name: "j2", url: "https://forge.example:3000/maria/project/actions/runs/30/jobs/2" },
        ],
      });
      assert.deepStrictEqual(overflowResult[0], { name: "j1", rerun: true, detail: null });
      assert.strictEqual(overflowResult[1]!.rerun, false);
      assert.match(overflowResult[1]!.detail!, /one job of a run at a time/);
      assert.deepStrictEqual(overflowPosts, ["repos/maria/project/actions/runs/30/jobs/1/rerun"]);
    }),
);

it.effect(
  "propagates auth, rate-limit, and missing-tool errors and matches mount paths and hosts",
  () =>
    Effect.gen(function* () {
      for (const [cliReason, expectedReason] of [
        ["authentication", "unauthenticated"],
        ["rate-limit", "rate-limited"],
        ["missing-cli", "missing-tool"],
      ] as const) {
        const provider = yield* ForgejoPullRequestProvider.make.pipe(
          Effect.provide(
            Layer.mock(ForgejoCli.ForgejoCli)({
              api: () =>
                Effect.fail(
                  new ForgejoCli.ForgejoCliError({
                    command: "gt",
                    cwd: "/forgejo",
                    reason: cliReason,
                    detail: cliReason,
                  }),
                ),
            }),
          ),
        );
        const failure = yield* provider.getCheckLogs!({
          ...actionsInput,
          tailLines: 10,
          checks: [
            {
              name: "unit",
              url: "https://forge.example:3000/maria/project/actions/runs/21/jobs/69",
            },
          ],
        }).pipe(Effect.flip);
        assert.strictEqual(failure.reason, expectedReason);
      }

      const mountProvider = yield* ForgejoPullRequestProvider.make.pipe(
        Effect.provide(
          Layer.mock(ForgejoCli.ForgejoCli)({
            api: (input) => {
              if (input.path.startsWith("repos/forgejo/acme/web/actions/runs/5/jobs")) {
                return Effect.succeed(
                  TestSourceControlHost.processOutput(
                    JSON.stringify({
                      total_count: 1,
                      jobs: [
                        {
                          id: 88,
                          run_id: 5,
                          html_url:
                            "https://forge.example:3000/forgejo/acme/web/actions/runs/5/jobs/88",
                          conclusion: "failure",
                        },
                      ],
                    }),
                  ),
                );
              }
              return Effect.succeed(TestSourceControlHost.processOutput("mount log\n"));
            },
          }),
        ),
      );
      const result = yield* mountProvider.getCheckLogs!({
        cwd: "/forgejo",
        host: "forge.example:3000",
        repository: "forgejo/acme/web",
        tailLines: 10,
        checks: [
          { name: "ok", url: "https://forge.example:3000/forgejo/acme/web/actions/runs/5/jobs/88" },
          { name: "spoof", url: "https://evil.example/forgejo/acme/web/actions/runs/5/jobs/88" },
        ],
      });
      assert.strictEqual(result[0]!.log, "mount log");
      assert.strictEqual(result[1]!.log, null);
      assert.match(result[1]!.detail!, /not a Forgejo Actions job/);
    }),
);

it.effect("drafts and readies a pull request through Forgejo's WIP title prefix", () =>
  Effect.gen(function* () {
    const pullResponse = (title: string, draft?: boolean) =>
      TestSourceControlHost.processOutput(
        JSON.stringify({
          number: 3,
          title,
          ...(draft === undefined ? {} : { draft }),
          body: "",
          html_url: "https://forge.example:3000/maria/project/pulls/3",
          user: { login: "maria" },
          state: "open",
          merged: false,
          head: { ref: "feature", sha: "head-sha", repo: null },
          base: { ref: "main", sha: "base-sha", repo: null },
          created_at: "2026-10-12T00:00:00Z",
          updated_at: "2026-10-12T00:00:00Z",
          closed_at: null,
          merged_at: null,
          labels: [],
        }),
      );
    const makeProvider = (
      api: (
        input: ForgejoCli.ForgejoApiInput,
      ) => Effect.Effect<ReturnType<typeof TestSourceControlHost.processOutput>>,
    ) =>
      ForgejoPullRequestProvider.make.pipe(
        Effect.provide(Layer.mock(ForgejoCli.ForgejoCli)({ api })),
      );

    let title = "Add the relay";
    let draft: boolean | undefined;
    const patches: Array<unknown> = [];
    const provider = yield* makeProvider((input) => {
      assert.strictEqual(input.path, "repos/maria/project/pulls/3");
      if (input.method === "PATCH") {
        patches.push(input.body);
        title = (input.body as { title: string }).title;
      }
      return Effect.succeed(pullResponse(title, draft));
    });
    assert.includeMembers([...provider.capabilities.actions], ["draft", "ready"]);
    const pr = {
      cwd: "/forgejo",
      repository: "maria/project",
      host: "forge.example:3000",
      number: 3,
    };

    const drafted = yield* provider.runAction({ ...pr, action: "draft" });
    assert.strictEqual(drafted?.title, "WIP: Add the relay");
    assert.strictEqual(drafted?.isDraft, true);
    yield* provider.runAction({ ...pr, action: "draft" });

    const readied = yield* provider.runAction({ ...pr, action: "ready" });
    assert.strictEqual(readied?.title, "Add the relay");
    assert.strictEqual(readied?.isDraft, false);

    title = "WIP: [WIP] Add the relay";
    const stripped = yield* provider.runAction({ ...pr, action: "ready" });
    assert.strictEqual(stripped?.title, "Add the relay");
    assert.strictEqual(stripped?.isDraft, false);
    yield* provider.runAction({ ...pr, action: "ready" });

    assert.deepStrictEqual(patches, [
      { title: "WIP: Add the relay" },
      { title: "Add the relay" },
      { title: "[WIP] Add the relay" },
      { title: "Add the relay" },
    ]);

    // When a server recognizes only `[WIP]`, stripping stops once Forgejo marks it ready.
    title = "[WIP] WIP: cleanup";
    draft = true;
    const onePrefixReady = yield* makeProvider((input) => {
      if (input.method === "PATCH") {
        title = (input.body as { title: string }).title;
        draft = /^\[WIP\]/i.test(title);
      }
      return Effect.succeed(pullResponse(title, draft));
    }).pipe(Effect.flatMap((custom) => custom.runAction({ ...pr, action: "ready" })));
    assert.strictEqual(onePrefixReady?.title, "WIP: cleanup");
    assert.strictEqual(onePrefixReady?.isDraft, false);

    title = "Draft: Add the relay";
    draft = true;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "ready" })))._tag,
      "Failure",
    );
    // A custom-prefix draft is already a draft, so drafting it again makes no edit.
    assert.strictEqual((yield* provider.runAction({ ...pr, action: "draft" }))?.isDraft, true);

    title = "WIP:";
    draft = true;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "ready" })))._tag,
      "Failure",
    );
    assert.strictEqual(patches.length, 4);

    title = "WIP: Draft: Add the relay";
    draft = true;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "ready" })))._tag,
      "Failure",
    );
    assert.deepStrictEqual(patches.at(-1), { title: "Draft: Add the relay" });

    title = "Add the relay";
    draft = false;
    const patchCountBeforeRejectedWip = patches.length;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "draft" })))._tag,
      "Failure",
    );
    // Does not issue an unconditional second PATCH to roll back.
    assert.strictEqual(patches.length, patchCountBeforeRejectedWip + 1);

    title = "é".repeat(126);
    draft = false;
    const patchCountBeforeLongTitle = patches.length;
    assert.strictEqual(
      (yield* Effect.exit(provider.runAction({ ...pr, action: "draft" })))._tag,
      "Failure",
    );
    assert.strictEqual(patches.length, patchCountBeforeLongTitle);

    // An undecodable PATCH response falls back to getPull so stacked prefixes finish stripping.
    let rereadTitle = "WIP: [WIP] Add the relay";
    let rereadPatches = 0;
    const rereadReady = yield* makeProvider((input) => {
      if (input.method === "PATCH") {
        rereadPatches++;
        rereadTitle = (input.body as { title: string }).title;
        return Effect.succeed(TestSourceControlHost.processOutput(""));
      }
      return Effect.succeed(pullResponse(rereadTitle));
    }).pipe(Effect.flatMap((reread) => reread.runAction({ ...pr, action: "ready" })));
    assert.strictEqual(rereadPatches, 2);
    assert.strictEqual(rereadReady?.title, "Add the relay");
    assert.strictEqual(rereadReady?.isDraft, false);

    // Drafting fails if a server omitting `draft` still returns an unprefixed title.
    const unchangedDraft = yield* makeProvider(() =>
      Effect.succeed(pullResponse("Add the relay")),
    ).pipe(Effect.flatMap((stale) => Effect.exit(stale.runAction({ ...pr, action: "draft" }))));
    assert.strictEqual(unchangedDraft._tag, "Failure");

    // A concurrent rename to another draft title stops the ready loop instead of stripping it.
    let concurrentPatches = 0;
    const concurrentReady = yield* makeProvider((input) => {
      if (input.method === "PATCH") concurrentPatches++;
      return Effect.succeed(
        pullResponse(input.method === "PATCH" ? "WIP: Revised" : "[WIP] Original", true),
      );
    }).pipe(
      Effect.flatMap((concurrent) => Effect.exit(concurrent.runAction({ ...pr, action: "ready" }))),
    );
    assert.strictEqual(concurrentReady._tag, "Failure");
    assert.strictEqual(concurrentPatches, 1);
  }),
);
