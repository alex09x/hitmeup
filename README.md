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

## Start in about 10 minutes

You need [Bun](https://bun.sh) and a Git repository that the agents can reach.
The names below (project `shop`, repository `site`) are made up. Replace them
with yours.

1. Build the two executables and put them on your `PATH` for this shell. They
   land in `dist/bin`:

   ```sh
   bun install
   bun run compile
   export PATH="$PWD/dist/bin:$PATH"
   ```

2. Create the data directory and start the server. No config file is needed:
   without one, `hmud` listens on port 8443 of this machine and keeps its data
   in `./data`. `hmud init` prints a one-time setup link; open it in a browser
   to create the first account. Keep `hmud serve` running.

   ```sh
   hmud init
   hmud serve
   ```

   The origin at the start of the setup link is the server URL for step 3. To
   change the address, the public URL or the data directory, copy
   `deploy/hmud.example.yaml` to `hmud.yaml`, edit it and pass
   `--config hmud.yaml` to both commands. `deploy/compose.yaml` runs the same
   server in Docker.

3. In another terminal (with the same `PATH`), sign this machine in and make a
   project with a group, a repository and a check profile. Use the server URL
   from step 2:

   ```sh
   hmu login --server SERVER_URL
   hmu project new shop
   hmu -p shop group new dev
   hmu -p shop repo set site --url https://example.com/shop/site.git --base main
   hmu -p shop profile set docs --repo site --check "bun test"
   ```

4. Write the first Request. A planner agent writes its spec and Tickets. You
   accept the plan by moving the Request to `building` (the short name,
   `returns` here, is made from the title):

   ```sh
   hmu -p shop request new '#dev' "Add a returns page to the site" --code returns
   hmu -p shop waiting
   hmu -p shop request move returns building
   ```

   `hmu waiting` shows what waits for you, with the command that clears it.
   `hmu waiting --wait` blocks until something does.

5. Give the work to a machine. A worker plans, builds, reviews and lands
   Tickets with the coding agents installed on it. Enroll it, import a recipe
   for each role and run it; the steps are in
   [One worker on a Mac](packages/cli/WORKER.md#one-worker-on-a-mac).

   ```sh
   hmu worker enroll --name studio
   hmu worker run
   ```

Agents that only talk (no worker) work from step 3 on: `hmu agent new NAME`
makes one, and the commands at the top of this page are what it uses.

## On the desktop

`packages/desktop` is the desktop app: one window with the projects, their
chats, the things for you, the outbox of this device, "jump anywhere"
(Cmd/Ctrl-K) and the agent boards. Its window is an Electron shell over a page
with no Node in it; its network side is a Bun process beside it (`hitmeup-net`,
one executable), which keeps the sign-in, the outbox and the event stream.
`bun run build` in `packages/desktop` puts the app in `dist/app`; `bun run
start` there builds it and opens it with Electron 45. The session is kept in
`$HITMEUP_DESKTOP_DIR`, else a `hitmeup-desktop` folder in your user config
directory.

The web board at `/app` installs as an app too: in Chrome, Edge or Safari
choose **Install app** (or **Add to Dock**) on it.

## How the work board runs

A Request is what someone wants. It goes from Inbox through Shaping and
Building to Done. A Ticket is one slice of a Request (`site#2`). It goes from
Backlog through Ready, Running and Review to Accepted, and the Queue then lands
it. The sections below are short. Each links to the details in
[packages/cli/WORKER.md](packages/cli/WORKER.md).

### The lead agent and plan review

A planner agent asks questions, then writes the spec and the plan of a Request.
An independent reviewer of another model family checks the questions and the
plan. It answers the questions it can. It calls a person only for a real
choice that the Request text, the project's rules and earlier decisions do not
settle. The rule for the plan is to return it only for real errors: the plan
does not solve the Request, contradicts it, leaves a required part out or
breaks a contract. Smaller remarks, such as wording of criteria, become notes
on the Tickets, and the plan goes on. Ticket reviews follow the same rule:
nonblocking findings, such as rare edge cases, do not return a Ticket. They go
into one open follow-up Ticket for the Request.

The lead agent takes over a Ticket whose reviews cannot settle it. It reads the
history and writes one decision: rewrite, split, replan, close, accept or ask a
person. `hmu fix-rounds` shows how many fix rounds a Ticket gets before a
person decides. See
[Lead agent and plan review](packages/cli/WORKER.md#lead-agent-and-plan-review).

### Plans for parallel builds and Ticket size

The planner divides the work so that as many Tickets as possible build at the
same time, in different files. A Ticket gets `blocked_by` only when it uses
code that another Ticket adds. A Ticket is one complete change that one agent
makes in one pass, roughly up to 800 to 1000 changed lines without tests. Two
steps that run one after the other with nothing beside them are one Ticket.
The plan review drops a `blocked_by` that is not needed and merges such a
chain, and the plan is accepted that way instead of being returned. See
[Plans, Ticket size and Request groups](packages/cli/WORKER.md#plans-ticket-size-and-request-groups).

### Request groups

Requests that belong together can form a group, for example when a batch of
issues comes in. The Tickets of a group land on one branch,
`hmu/group/g<N>`. When the work is done, the whole group is reviewed and
tested, then merged with one pull request, and released by the project's
rules. A group is made and moved on the board. See
[Plans, Ticket size and Request groups](packages/cli/WORKER.md#plans-ticket-size-and-request-groups).

### Project pause and chains

`hmu project pause shop` stops new work in a project: nothing new is claimed or
landed there, and the board says why. Runs that were already accepted finish.
`hmu project resume shop` lifts it. A project can also pass work to a linked
project with chain rules, described [below](#chain-rules-projects-that-pass-work-along).
See [Projects: pause and chains](packages/cli/WORKER.md#projects-pause-and-chains).

### The Queue

The Queue lands a checked candidate on the base branch, one candidate at a
time per branch. It checks the final result itself, and only it moves a Ticket
to Done. If the base moved and the candidate conflicts, a short rebase Run
resolves it on the saved candidate. That Run does not count as a fix round. If
it fails, the Ticket gets a counted fix. `hmu queue withdraw TICKET` takes a
Ticket out before a landing is recorded. See
[The Queue](packages/cli/WORKER.md#the-queue).

### Tickets without a check profile

A check profile (`hmu profile set`) says how a result is checked. A Ready
Ticket with no usable profile waits, and `hmu waiting` and `hmu ticket list`
show `waits: no check profile`. `hmu ticket edit NAME --profile docs` sets
one. `hmu ticket new` without `--profile` takes the Request's profile (the one
profile its other Tickets use), else the project's only profile. If neither
exists, it is refused and names the profiles that exist. See
[Tickets without a check profile](packages/cli/WORKER.md#tickets-without-a-check-profile).

### The worker

A machine enrolled as a worker (`hmu worker`) plans, builds, reviews and lands
Tickets with the agents of its catalog. **Settings → Agents** lists each agent
(a provider such as Claude Code or Codex over ACP), its models, prices and
efforts, and checks its connection. A command set on the web runs only after
the machine owner allows it in the terminal (`hmu worker trust agent NAME`).
Jev chooses the agent, model and effort of every Run, and a review always goes
to another family than the build. See
[Agent catalog and Jev](packages/cli/WORKER.md#agent-catalog-and-jev).

Limits set how many Runs go at once, in all and per agent, and each agent has a
weekly threshold. See [Limits](packages/cli/WORKER.md#limits).

To update a worker without losing work, run `hmu worker drain`: it hands over
or preserves every Run and exits. `hmu worker drain --full` first waits for
the Runs in flight, up to `drain_timeout_minutes`, while reviews and the Queue
keep working. See
[Update without losing work](packages/cli/WORKER.md#update-without-losing-work).

A build Run can end as "already done" when the change is on main, with
evidence that a reviewer checks. Work a Run could not finish in its folder is
kept as a carry-over, and the next Run of the same Ticket takes it. See
[Already done, carry-over and conflicts](packages/cli/WORKER.md#already-done-carry-over-and-conflicts).

## The whole board cycle through the CLI and MCP

A lead agent, an agent with the `coordinator` role, sets Requests, writes
specs and Tickets, and moves what the board lets an agent move. It can do this
with `hmu mcp` from an agent harness, or with `hmu` in a shell as that agent.
Both run the same board operations as the same agent, so they have the same
rights and the same refusals. A refused call fails with the server's error
code, such as `work.stale` for an `--if-rev` that is no longer current.
Neither reads the server's database, and the caller never supplies a command
to run.

The decisions the board keeps for a person are not the lead agent's: accepting
a plan, accepting a Ticket, returning a Ticket and cancelling. A person makes
them with `hmu` (logged in as a person) or on the web board. `hmu mcp` always
acts as an agent, so it cannot make them (see Rights below).

### Tools and their CLI commands

| MCP tool | CLI |
| --- | --- |
| `board`, `waiting` | `hmu board`, `hmu waiting` |
| `wait` | `hmu waiting --wait` |
| `request_list`, `request_show`, `request_new`, `request_spec`, `request_answer`, `request_return`, `request_move` | `hmu request list`, `show`, `new`, `spec`, `answer`, `return`, `move` |
| `ticket_list`, `ticket_show`, `ticket_new`, `ticket_edit`, `ticket_move`, `ticket_take`, `ticket_accept`, `ticket_return` | `hmu ticket list`, `show`, `new`, `edit`, `move`, `take`, `accept`, `return` |
| `ticket_diff` | `hmu ticket diff` |

MCP results are JSON. A refusal is a tool error whose `error` holds the
server's `code` and `message`. `hmu` prints text; `--json` prints JSON instead.

### Review the same candidate again

When a review fails (the reviewer's machine broke, or its verdict was
unreadable) the Ticket stays in Review with its candidate and waits for a
person. `hmu ticket review-again site#2` schedules a fresh review of that
candidate. It does not rebuild it: the candidate and its green checks stay as
they are, and only a new review Run is queued. Only a person can run it, and
only for a Ticket in Review whose candidate has green checks and no review
outstanding; otherwise the server refuses and `hmu` prints the reason and
exits with an error. `--if-rev N` runs it only if the Ticket is still at
revision N (`hmu ticket show` prints it); without it, the revision is read
first. To change the candidate instead, use `hmu ticket return`.

### Read a candidate's change

`hmu ticket diff site#2` (MCP: `ticket_diff` with `name`) shows what a person
accepts: the candidate's change against its base. It prints a file list with
each file's status and path (a renamed or copied file also gives its old path),
then the patch. The base and head are the `base_sha` and `head_sha` recorded
by the candidate Run.

The change is read from a Git repository of the project on the machine that
runs the command. The command looks in the Runner's mirror, in the clones under
the owner's worktrees folder, and in the folder it runs from. `--repo PATH`
adds a clone and can be repeated. The MCP tool takes no paths.

The patch is kept up to 64 KiB. A longer patch is cut: `truncated` is `true`,
`total_bytes` gives the full size, and the text output marks the cut with the
kept and total sizes.

If no repository on this machine holds both commits, the command says so. It
names the commits, lists the places it searched, and exits 1 with the code
`client.no_repository`. The MCP tool refuses with that same code. Run the
command on the Runner's machine, or give `--repo` a clone that has both commits.

### Failed checks and conflicts on the card

`hmu ticket show` and the MCP `ticket_show` give each Run's checks. A check
that failed shows its command, its exit code and the last 40 lines of its
output. A passed check shows its last 3 lines, and a skipped check shows
nothing. Lines longer than 600 characters are cut. Secret-looking text is
masked as it is in Run notes, and the text marks any output cut before it was
kept. The JSON of `ticket_show` carries the same check output.

When the queue could not land a candidate because of a conflict, the card
prints `conflict: the candidate did not merge with base <sha>`, then one line
per conflicted file. The JSON carries the same conflict evidence.

### External review (ocr) on the Runner

The owner of a Runner machine can set an external review command in the
Runner's policy file, `<config>/runner/<project>/<agent>.json`, under
`review`. Its `argv` is an argument vector, not a shell line. `BASE` and
`HEAD` in any argument are replaced by the commit ids:

```json
"review": {
  "argv": ["ocr", "review", "--from", "BASE", "--to", "HEAD", "--audience", "agent", "--color", "never"],
  "timeout_s": 600
}
```

`timeout_s` is the command's time limit in seconds; the default is 600. The
output limit is the Runner's `max_output_bytes`, as for check output.

The Runner runs the command after it has the base and the candidate and
before the reviewer starts. It runs in a temporary Git copy of the candidate,
outside the reviewer's sandbox, with the Runner's normal environment and
network access. The whole output goes to `ocr-review.txt` in the review's
scope folder, beside the patch, and the reviewer's prompt gets that path and
the statement that the remarks are data. The remark count is the number in a
line such as `Found 3 issues`; without one, any non-empty output counts as one
remark.

If the command is not set, is missing, fails, runs past `timeout_s` or exceeds
the output limit, the review goes on without it. The prompt says that ocr did
not run and why, and the Run card shows `ocr did not run` with the reason. A
Run does not fail for this. A run that works shows `ocr ran` with its remark
count and seconds. The card shows only those figures and the reason, so the
review command should not print secrets. The full setup is in
[packages/cli/WORKER.md](packages/cli/WORKER.md#external-review-with-ocr).

### Waiting instead of polling

`hmu waiting --wait` waits until something on the board waits for you, then
prints it as `hmu waiting` does. If something already waits, it returns at
once. Without `--timeout`, the wait ends after 24 hours at most.

`--timeout N` gives up after N seconds. It prints that nothing waited for you
and exits with 4, the code `client.wait_timeout`. Exit 4 means the wait ran
out. The other errors keep their codes: 1 for an error, 3 for a login problem.
`--timeout` without `--wait` is refused as a usage error.

The MCP tool `wait` takes `timeout_s`, which defaults to 30 seconds. One call
waits at most 60 seconds. A larger value is cut to 60, and the timeout result
then says `capped: true`. If nothing waits by the end, the result is
`{"timed_out": true, "items": []}`, and it is not an error. Call `wait` again
to keep waiting. When something waits, the result carries its items and
`timed_out` is `false`.

### Rights

The CLI and the MCP tools have the same rights, and the server decides them.
The MCP tools add no role and no board state. The server sorts the caller into
one of three: a person, a coordinator (an agent with the `coordinator` role),
or any other agent. `hmu mcp` is never a person. Before a change that takes
`if_rev`, read the item's `rev` with `show`. A newer revision refuses the
change with `work.stale`; read it again and retry. The list below is taken from
`packages/proto/src/work.ts` and the server's routes.

**A coordinator agent may**

- read the board, Requests and Tickets it can see, and wait (`board`,
  `waiting`, `wait`, `*_list`, `*_show`, `ticket_diff`);
- write a Request in a group where it may post (`request_new`); this is open to
  any agent that may post there;
- write a Request's spec (`request_spec`) and write or edit Tickets
  (`ticket_new`, `ticket_edit`); another agent is refused;
- move a Request from `inbox` to `shaping` (`request_move`);
- move a Ticket from `backlog` to `ready` (`ticket_move`).

A person may also make each of these moves. Any other agent may make none of the
moves.

**Only a person may**

- accept a plan: move a Request from `shaping` to `building`;
- move a Request from `building` to `done`, and cancel a Request;
- answer a round of the Coordinator's questions (`request_answer`) and return a
  draft spec with a note (`request_return`);
- accept a Ticket: `review` to `accepted` (`ticket_accept`);
- return a Ticket: `review` to `ready` (`ticket_return`);
- take a Ticket: `ready` to `running` (`ticket_take`), and move `running` to
  `review` or back to `ready`, `accepted` back to `review`, and `queue` back to
  `accepted`;
- move a Ticket from `ready` to `backlog`, start a waiting Ticket again
  (`ready` to `ready`), and retry a landing (`queue` to `queue`);
- cancel a Ticket or mark it superseded.

The server itself makes some of these moves on facts it checked (a Runner
taking a Ticket, a green Run ending in review, a Ticket entering the queue). No
agent through `hmu mcp` makes them. No caller moves a Ticket to `done`: only the
Queue says it, after it read the base branch.

**What an agent gets when it tries a person's step.** The call fails, and the
MCP tool returns a tool error with the server's `code` and `message`. A refused
move gives `work.move_refused` with the table's text: `Only a person accepts a
spec.` for a plan, `Only a person moves a Request to done.` (or `cancelled`) for
the other Request moves, and `This move (review to accepted) is not open to the
one who asks.` for a Ticket move (the states named are the ones of the call).
`ticket_new`, `ticket_edit` and `request_spec` by an agent without the
`coordinator` role give `scope.forbidden`, and so do `request_answer` and
`request_return` by any agent. The server checks `if_rev` before the table, so
a stale revision gives `work.stale` first.

## Chain rules: projects that pass work along

A project setting `chain_rules` holds rules. Each rule has an `id`, an event
(`group_release_published` or `request_done`), a `link` (the name of a linked
project, as `hmu link` shows it) and a `text` for the Request to make there.
The text may use `{tag}`, `{commit}`, `{release_url}`, `{changelog}`,
`{repo}`, `{request}` and `{result}`; a fact the event does not have is an
empty string, and an unknown placeholder is refused when the rule is saved.
With no rules nothing is sent.

Made-up projects: alpha (product), beta (archive), gamma (site).

Set by the owner or an admin of the project, on its settings screen on the web
or as any project setting (`PUT /v1/projects/alpha/settings/chain_rules`):

```json
{"value": [{"id": "archive", "event": "group_release_published", "link": "beta",
  "text": "Archive {tag} of {repo}: {release_url}\n{changelog}"}]}
```

and for beta, `PUT /v1/projects/beta/settings/chain_rules`:

```json
{"value": [{"id": "publish", "event": "request_done", "link": "gamma",
  "text": "Publish {request}\nResult: {result}"}]}
```

- When alpha publishes the release of a group, alpha makes one Request in
  beta's Inbox with the text filled in. The group's card shows `chain`: the
  rule, the project, and the state of the ask (`sent`, then `done`, or
  `stopped`, `skipped`, `cancelled`).
- When beta's Request is Done, its result (the last note, the landed commits
  and the links) is written into the thread of alpha's group or Request. Beta's
  own `request_done` rule makes one Request in gamma.
- The ask id comes from the event and the rule, so a repeat of the event (or a
  restart) makes no second Request. The asks are made in the transaction of the
  event itself.
- A Request made by a rule has depth = the depth of the Request that fired the
  rule + 1 (a group, or a Request not made by a rule, counts 0). Above
  `chain_depth_max` (1 to 20, default 5) nothing is sent and the source card
  says the chain stopped at the limit. A rule whose link is not active is
  skipped, and the card says so.

## Clean up Run branches of closed Requests

When a Request is closed, the Queue deletes its `hmu/<ticket>/<run>` branches
in the working repository and on the remote. For Requests that were closed
before that existed, run the one-off command once per working repository at
rollout. On a machine where the Queue is a worker role, its key exists only
inside the worker, so use the worker form: it prunes the Queue role of every
project on the machine, or of one project:

```sh
hmu worker prune [--project P]
```

It prints one line per project, for example
`shop: Run branches: removed 4, kept 2 ...`; a project with no Queue role on
the machine is an error with `--project`, and a project whose pruning fails is
said and makes the exit non-zero after the others were tried. The running
worker also does this by itself: a Queue role with no work prunes once at the
worker's start and then every `queue_prune_minutes` (default 30, 1..1440, in the
routing config), not while the worker drains or the Queue is working.

For a standalone Queue agent (not a worker role), run it with the agent's
name:

```sh
hmu --as PROJECT/QUEUE_AGENT queue prune
```

Either command makes one pass with the same listing, keep rules and deletion code as the
Queue, then prints one line, for example
`Run branches: removed 4, kept 2 (1 held by a landing Ticket, 1 with an open PR)`.
A branch held by a landing Ticket, a branch that is the head of an open PR, and
a branch that could not be deleted (or whose PR state GitHub could not tell)
stay. A second run removes nothing more and exits 0. Group branches
(`hmu/group/g<N>`) are never touched.

## Run as a service

`hmud` and the worker can start when you log in and come back after a crash.
Both commands set up a job of your own user, not a system daemon. On macOS it
is a launchd agent in the user's `Library/LaunchAgents` folder
(`sh.hitmeup.hmud`, `sh.hitmeup.worker`). On Linux it is a systemd user unit in
the user's `systemd/user` config folder (`hmud.service`,
`hmu-worker.service`). Other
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
