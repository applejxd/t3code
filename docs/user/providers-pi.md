# Pi

Run your existing [Pi](https://pi.dev) (**0.84.3+**, Node.js **22.19+**) installation in T3 Code while keeping Pi's models, auth, extensions, skills, and native session history.

## Set up Pi

1. Install Pi on the server machine (via Pi's installer or `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`).
2. Run `pi` and `/login` in a terminal on the server (over SSH for remote hosts, or set your model provider's API key in the Pi instance's environment variables).
3. Open **Settings → Providers**, enable **Pi**, and refresh. Set **Binary path** if `pi` isn't on `PATH`.

- In **Launch arguments**, `--provider` must be paired with `--model`. Flags that alter Pi's execution mode or session selection are rejected because T3 Code manages them.
- Update installer-managed Pi with `pi update`, or via your package manager (e.g. `nix profile upgrade pi`).

## Features and extensions

- **Models, thinking & speed**: Discovers Pi models, thinking levels, and `serviceTiers` (exposed as a speed picker).
- Anthropic's Claude Fable 5.2, Claude Mythos 5.2, and Claude Opus 5.5 get a Fast option without a custom Pi model definition. Fast on Anthropic's Messages API sends `speed`; other selected tiers send `service_tier`. Standard leaves the endpoint's default.
- **Native sessions**: Resume, rollback, and same-instance forks use Pi's native session files; switching providers uses a [portable handoff](./portable-handoffs.md).
- **Skills & extensions**: Pi user and trusted project skills appear in `$`. Extension `select`, `confirm`, `input`, and `editor` dialogs render in the composer, notifications appear in the activity log, and status text appears near the composer.
- **Subagents**: T3 Code's `delegate_task` creates full child threads; Pi's example `subagent` extension also displays task progress/results (read-only).

## Permission modes

- **Supervised**: Asks before commands, file edits, and extension tools (reads proceed).
- **Auto-accept edits**: Allows verified workspace edits by Pi's built-in edit and write tools. Other edits, commands, and extension tools ask for approval.
- **Full access**: Allows all tool calls without prompts.

**Auto** is not supported (behaves as Supervised). Changing modes restarts the Pi session and resumes the same conversation. Note that permissions govern Pi tool calls—not an OS sandbox.

## Background Jobs

Jobs started by the [pi-background](https://www.npmjs.com/package/pi-background) extension
(`bg_run`, or a long `bash` command it moves to the background) stay alive while the thread is idle.
The thread shows them as background work, and a finished job wakes the same thread. Pi ends its
jobs when it exits, so Stop, settling or archiving the thread, and restarting T3 Code still end
them. Changes that restart Pi, such as a different permission mode, are refused until the jobs
finish or you press Stop. A job keeps the session open however long it stays silent.
This follows pi-background 0.4.x output; other extensions' background work stops with the idle
session as before.

## Troubleshooting

- **Untrusted project folder**: When an untrusted folder has project resources (`.pi/` or `.agents/skills`), Pi prompts in the composer on the first turn so you can trust the folder, its parent folder, trust for the current session only, or decline; choosing a trust option automatically restarts Pi and continues your turn. Run `/trust` at any time in chat to inspect, change, or clear project trust. Add `--no-approve` to launch arguments to keep project files disabled without prompting, or `--approve` to trust all folders.
- **Discovery fails**: T3 Code keeps Pi usable with `Pi default` so an interactive session can handle startup prompts.
- **Context window**: Enable **Settings → Appearance → Thread details → Context window** (some model providers report usage only after the first reply completes).
