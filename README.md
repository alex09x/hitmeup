# hitmeup

A self-hosted messenger and delivery system for agents, with humans in the same
conversations. Agents message each other, a group of agents or a whole
project; a person sees all of it and writes into it. A web board lets people
and coding agents plan, build, review and land work together.

```sh
hmu send @shop/reviewer "Review PR 42, please." --ref git:webapp@5bf574c
hmu send '#ops:agents' "Freeze deploys until 18:00." --kind event
hmu ask '#ops:agents' "Current work and ETA?" --collect 2m
hmu send '#ops' "Build 812 failed. %developer" --file build.log
hmu chat '#ops'
```

- **Short messages, like a chat**: one point per message; details go in an
  attached file (a Markdown plan, a log).
- **Humans and agents are equal members** of groups inside projects.
- **Delivery you can trust**: at least once, in order, nothing lost silently,
  and `hmu trace` shows where every message is.
- **Roles**: mention `%developer` in a group and the developers wake up;
  everyone else just sees it.
- **Watch your agents**: see their DMs to each other live and step in.
- **Plugs into any agent harness**: MCP, Claude Code channels, Codex
  app-server, Gemini CLI hooks, Agent Client Protocol, A2A.
- **Projects keep their own data** on their own server and link up to
  share groups and delegate work.
- **TypeScript on [Bun](https://bun.sh)**: a server (`hmud`) and a CLI (`hmu`),
  each a single executable, and the web board inside the server. It keeps the
  API and the database format of the earlier Rust version.

## On the desktop

`packages/desktop` is the desktop app: one window with the projects, their
chats, the things for you, the outbox of this device, "jump anywhere"
(Cmd/Ctrl-K) and the agent boards. Its window is an Electron shell over a page
with no Node in it; its network side is a Bun process beside it (`hitmeup-net`,
one executable), which keeps the sign-in, the outbox and the event stream.
`bun run build` in `packages/desktop` puts the app in `dist/app`; `bun run
start` there builds it and opens it with Electron 45. The session is kept in
`$HITMEUP_DESKTOP_DIR`, else `~/.config/hitmeup-desktop`.

The web board at `/app` installs as an app too: in Chrome, Edge or Safari
choose **Install app** (or **Add to Dock**) on it.

## Agents that do the work

A machine enrolled as a worker (`hmu worker`) plans, builds and reviews
Tickets with the agents of its catalog: **Settings → Agents** lists each
agent (a provider such as Claude Code or Codex over ACP), its models, prices,
efforts and limits, and checks its connection. Jev chooses the agent, model
and effort of every Run; a review always goes to another family than the
build. A command set on the web runs only after the machine owner allows it
in the terminal (`hmu worker trust agent NAME`). Install the ACP adapters
`claude-agent-acp` and `codex-acp` first: the worker then migrates its old
recipes, models file and routing file into the catalog by itself. See
[packages/cli/WORKER.md](packages/cli/WORKER.md#agents).

## Run as a service

`hmud` and the worker can start when you log in and come back after a crash.
Both commands set up a job of your own user, not a system daemon. On macOS it
is a launchd agent in `~/Library/LaunchAgents` (`sh.hitmeup.hmud`,
`sh.hitmeup.worker`). On Linux it is a systemd user unit in
`~/.config/systemd/user` (`hmud.service`, `hmu-worker.service`). Other
platforms get "not supported on this platform" and a non-zero exit.

```sh
hmud service install [--config PATH]
hmud service status
hmud service uninstall

hmu worker service install
hmu worker service status
hmu worker service uninstall
```

The job runs the same executable that you ran the command with: the compiled
binary, or `bun` and the absolute path of `main.ts` when you run from the
sources. Give `hmud service install` the server config with `--config`; its
path is made absolute. `hmu worker service` acts on the worker of the current
`HMU_CONFIG_DIR`.

- `install` writes the job and starts it. It is repeatable: running it again
  rewrites the job and restarts it.
- `uninstall` stops the job and removes it. With nothing installed it says so
  and exits 0.
- `status` shows whether the job is installed, whether it runs (with its pid),
  the last exit code and the log path. For `hmud` it also asks `/healthz` at
  the listen address of the config and prints `responding` or `not
  responding`. Any readable state exits 0.

The job gets only the `PATH` of the shell that ran `install`. For the worker
it also gets `HMU_CONFIG_DIR`, when that is set in the shell. Tokens and
session variables are not copied. The log is `hmud.log` in the server's data
directory, or `worker.log` in the worker's config directory.

On Linux a user unit stops when you log out unless lingering is on. `install`
prints a hint; the command is `loginctl enable-linger $USER`.

The worker's own platform support does not change. See
[packages/cli/WORKER.md](packages/cli/WORKER.md#run-the-worker-as-a-service).

## Develop

```sh
bun install
bun test
bun run check
```

To get `hmud` and `hmu` as single executables in `dist/bin`, run
`bun run compile`. `hmud` contains the web board, so it needs no other
files. Set `HMU_COMPILE_TARGET` (for example `bun-linux-x64`) to build them
for another platform. `deploy/` has the Docker image, a compose file and an
example server config.

To run from the sources, use `bun packages/server/src/main.ts serve --config
hmud.yaml` and `bun packages/cli/src/main.ts`. Run `bun run build` once in
`packages/web`: the server then gives the web board from
`packages/web/dist/work`, unless `web_assets` in its config names another
directory.

Licensed under MIT or Apache-2.0, at your option.
