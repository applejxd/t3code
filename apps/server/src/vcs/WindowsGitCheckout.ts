import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

const readOnlyCommands = new Set([
  "blame",
  "cat-file",
  "check-attr",
  "check-ignore",
  "check-ref-format",
  "count-objects",
  "describe",
  "diff-files",
  "diff-index",
  "diff-tree",
  "for-each-ref",
  "grep",
  "log",
  "ls-files",
  "ls-remote",
  "ls-tree",
  "merge-base",
  "name-rev",
  "rev-list",
  "rev-parse",
  "show",
  "show-ref",
  "status",
  "version",
]);
const valueOptions = new Set([
  "-C",
  "-c",
  "--config-env",
  "--git-dir",
  "--work-tree",
  "--namespace",
]);

const diffFlags = new Set([
  "--cached",
  "--staged",
  "--no-index",
  "--no-ext-diff",
  "--no-textconv",
  "--name-only",
  "--name-status",
  "--numstat",
  "--stat",
  "--shortstat",
  "--raw",
  "--patch",
  "--binary",
  "-p",
  "-z",
  "-M",
]);

const cloneValueOptions = new Set([
  "-b",
  "--branch",
  "-c",
  "--config",
  "-j",
  "--jobs",
  "-o",
  "--origin",
  "-u",
  "--upload-pack",
  "--bundle-uri",
  "--depth",
  "--filter",
  "--ref-format",
  "--reference",
  "--reference-if-able",
  "--revision",
  "--separate-git-dir",
  "--shallow-exclude",
  "--shallow-since",
  "--template",
]);

const initValueOptions = new Set([
  "-b",
  "--initial-branch",
  "--object-format",
  "--ref-format",
  "--separate-git-dir",
  "--template",
]);

function isReadOnly(command: string | undefined, args: ReadonlyArray<string>): boolean {
  if (
    command === undefined ||
    readOnlyCommands.has(command) ||
    (args.length === 1 && args[0] === "-h")
  )
    return true;
  switch (command) {
    case "branch":
      return args.length === 0 || args[0] === "--show-current" || args[0] === "--list";
    case "tag":
      return args.length === 0 || args[0] === "--list" || args[0] === "-l";
    case "config":
      return (
        args.some((arg) => /^(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l)$/.test(arg)) ||
        ["get", "list"].includes(args.find((arg) => !arg.startsWith("-")) ?? "") ||
        (args.filter((arg) => !arg.startsWith("-")).length === 1 &&
          !args.some((arg) => /^(?:--unset(?:-all)?|--remove-section|-e|--edit)$/.test(arg)))
      );
    case "hash-object":
      return !args.includes("-w");
    case "remote":
      return args.length === 0 || ["-v", "--verbose", "get-url"].includes(args[0] ?? "");
    case "symbolic-ref":
      return (
        !args.includes("--delete") &&
        !args.includes("-d") &&
        args.filter((arg) => !arg.startsWith("-")).length === 1
      );
    case "worktree":
    case "sparse-checkout":
      return args[0] === "list";
    default:
      return false;
  }
}

export const windowsGitCheckout = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  cwd: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv | undefined,
) {
  const gitDirEnv = Object.entries(env ?? {}).find(([key]) => key.toUpperCase() === "GIT_DIR")?.[1];
  let gitDir = gitDirEnv;
  let bare = false;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) break;
    if (arg === "--bare") bare = true;
    const option = arg.split("=", 1)[0]!;
    if (!valueOptions.has(option)) continue;
    const value = arg.includes("=") ? arg.slice(option.length + 1) : args[++i];
    if (!value) continue;
    if (option === "-C") cwd = path.resolve(cwd, value);
    if (option === "--git-dir") gitDir = value;
  }
  const command = args[i];
  const commandArgs = args.slice(i + 1);
  if (isReadOnly(command, commandArgs)) return undefined;
  if (command === "diff") {
    const separator = commandArgs.indexOf("--");
    const operands = separator === -1 ? commandArgs : commandArgs.slice(0, separator);
    const flags = operands.filter((arg) => arg.startsWith("-"));
    if (flags.every((flag) => diffFlags.has(flag) || /^--[\w-]+=/.test(flag))) {
      if (flags.some((flag) => flag === "--cached" || flag === "--staged" || flag === "--no-index"))
        return undefined;
      const revisions = operands.filter((arg) => !arg.startsWith("-"));
      const comparison =
        revisions.length === 2 ||
        (revisions.length === 1 && /^[\w/@^~{}-]+\.{2,3}[\w/@^~{}-]+$/.test(revisions[0]!));
      if (comparison) {
        // `--` disambiguates revisions. Without it a matching path can mean a worktree diff.
        const paths =
          separator === -1
            ? yield* Effect.forEach(revisions, (rev) =>
                fileSystem.exists(path.resolve(cwd, rev)).pipe(Effect.orElseSucceed(() => true)),
              )
            : [];
        if (!paths.some(Boolean) && revisions.every((rev) => /^[\w./@^~{}-]+$/.test(rev)))
          return undefined;
      }
    }
    // Porcelain diff can refresh the worktree index even with GIT_OPTIONAL_LOCKS=0.
  }

  const canonical = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(canonical(parent), (dir) => path.join(dir, path.basename(target)));
      }),
    );
  const resolveDotGit = Effect.fnUntraced(function* (folder: string) {
    const dotGit = path.join(folder, ".git");
    const info = yield* fileSystem.stat(dotGit).pipe(Effect.option);
    if (Option.isNone(info)) return undefined;
    if (info.value.type === "File" && info.value.size <= 16_384n) {
      const link = yield* fileSystem.readFileString(dotGit).pipe(Effect.option);
      const target = Option.getOrUndefined(link)?.match(/^gitdir: (.+)\r?\n?$/u)?.[1];
      if (target !== undefined) return yield* canonical(path.resolve(folder, target));
    }
    return yield* canonical(dotGit);
  });

  if (gitDir) return yield* canonical(path.resolve(cwd, gitDir));
  if (command === "clone") {
    const operands: string[] = [];
    let separateGitDir: string | undefined;
    for (let index = 0; index < commandArgs.length; index++) {
      const arg = commandArgs[index]!;
      if (arg === "--") {
        operands.push(...commandArgs.slice(index + 1));
        break;
      }
      if (!arg.startsWith("-")) {
        operands.push(arg);
        continue;
      }
      if (arg === "--bare" || arg === "--mirror") bare = true;
      const option = arg.split("=", 1)[0]!;
      if (!cloneValueOptions.has(option)) continue;
      const value = arg.includes("=") ? arg.slice(option.length + 1) : commandArgs[++index];
      if (option === "--separate-git-dir") separateGitDir = value;
    }
    if (separateGitDir) return yield* canonical(path.resolve(cwd, separateGitDir));
    if (operands.length === 2) {
      const folder = yield* canonical(path.resolve(cwd, operands[1]!));
      if (bare) return folder;
      return (yield* resolveDotGit(folder)) ?? path.join(folder, ".git");
    }
  }
  if (command === "init") {
    let target = cwd;
    let separateGitDir: string | undefined;
    for (let index = 0; index < commandArgs.length; index++) {
      const arg = commandArgs[index]!;
      if (arg === "--") {
        target = path.resolve(cwd, commandArgs[index + 1] ?? ".");
        break;
      }
      if (!arg.startsWith("-")) {
        target = path.resolve(cwd, arg);
        continue;
      }
      if (arg === "--bare") bare = true;
      const option = arg.split("=", 1)[0]!;
      if (!initValueOptions.has(option)) continue;
      const value = arg.includes("=") ? arg.slice(option.length + 1) : commandArgs[++index];
      if (option === "--separate-git-dir") separateGitDir = value;
    }
    if (separateGitDir) return yield* canonical(path.resolve(cwd, separateGitDir));
    const folder = yield* canonical(path.resolve(target));
    if (bare) return folder;
    return (yield* resolveDotGit(folder)) ?? path.join(folder, ".git");
  }

  const resolvedCwd = yield* canonical(path.resolve(cwd));
  if (bare) return resolvedCwd;
  for (let folder = resolvedCwd; ; folder = path.dirname(folder)) {
    const metadata = yield* resolveDotGit(folder);
    if (metadata !== undefined) return metadata;
    if (folder === path.dirname(folder)) return path.join(resolvedCwd, ".git");
  }
});
