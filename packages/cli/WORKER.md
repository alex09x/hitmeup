# One worker on a Mac

A worker belongs to the signed-in account on one server. It schedules one role at a time. Each project has its own principals and device grants. The account can revoke the machine from **Settings → My account → Machines and team**.

## Approve the machine and its team

Sign in as the person who will own the machine. Use the same `HMU_CONFIG_DIR` for the setup commands and the worker process.

```sh
hmu worker enroll --name studio
hmu worker import --role shape --from site/planner --tool claude --model MODEL --family anthropic
hmu worker import --role build --from site/builder --tool claude --model MODEL --family anthropic
hmu worker import --role review --from site/checker --tool codex --model MODEL --family openai
hmu worker import --role queue --from site/queue-landing --tool git --model checks --family local
hmu worker import --role chat --from site/assistant --tool claude --model MODEL --family anthropic
```

Replace `MODEL` with the label of the configured provider. Use `--file /absolute/role-policy.json` instead of `--from` on a new machine. This imports a local program and execution limits. `--name careful` registers an alternative recipe for that role. Only recipe names, the family label of each role's seat and approved check templates go to the server; the tool and model labels stay on the machine, for the migration. The program inherits the signed-in environment. The worker removes its own `HMU_*` inputs and sets fresh paths for this job. The old recipe `env` list is ignored.

A recipe no longer decides which agent works. Its role keeps its principal, its prompt and its limits; the agent, model and effort of every Run come from the machine's agent catalog (see [Agents](#agents)). The recipe's tool, model and command are read once more, by the [migration](#migrate-the-old-files), and never to start a Run, to count it against a limit or to report it.

## Set the Git author

A project owner sets the Git name and email for each repository. The new-project form asks for both. For an existing binding, open **Waits for you** or **Settings → Team**, or run `hmu -p PROJECT repo set REPO --url URL --base BRANCH --author-name "YOUR NAME" --author-email "YOUR EMAIL"` with your own values. Saving the identity releases eligible builds. Each build keeps the pair it claimed, including when the Queue later creates a merge commit.

## Approve repositories and checks

```sh
hmu worker trust folder /absolute/path/to/bare-repositories
hmu -p site --json profile show docs | jq '{checks,timeout_s}' > docs-checks.json
hmu worker trust template docs --file docs-checks.json

hmu worker report
```

Use `hmu worker trust namespace HOST ORGANIZATION` for an approved Git namespace. Local repository paths are canonicalized. Each job must match an approved namespace or folder, an exact check template and the project's own bound profile digest. The Queue checks the final candidate with its own authority.

Local agents and checks run as your signed-in account. The installed tools use their usual home directory and sign-in.

An agent speaks ACP v1 on its standard streams and runs through hitmeup's ACP driver: one session in the Run's checkout, the Ticket as its prompt, its tool calls and messages in the Run's activity list. A permission request of the agent is refused and shown in the list. `"session_meta"` in the role policy is an object passed unchanged as the `_meta` of the session; an adapter reads its own options there. For example, `{"claudeCode": {"options": {"settingSources": ["project"]}}}` makes the Claude Code under `claude-agent-acp` load only the project's settings, not your own hooks and MCP servers. `"session_options"` sets session options by their ACP category before the prompt, for example `{"mode": "agent-full-access"}` for `codex-acp`, which otherwise asks before it writes outside its folder (a reviewer writes its verdict there, and the request would be refused); an agent that lacks one of them does not run. An agent of the machine's catalog takes the role's `mode` when it offers that value and otherwise keeps its own mode; the Run goes on. Without the mode an agent that has a sandbox runs in its default one, in which its commands cannot reach the network.

Each approved check receives `HMU_CHECK_CHANGED_PATHS`, the absolute path of a NUL-separated list of relative Git paths from `HMU_CHECK_BASE` to `HMU_CHECK_HEAD`. Renames include both names. The list belongs to that check invocation and sits outside the checked source tree. Reviews receive the actual command, outcome, duration and bounded output for the candidate they inspect.

## External review with ocr

A review Run can have an external review step, for example OpenCodeReview run as `ocr review`. The owner of the Runner machine sets the command in the Runner's policy file, `<config>/runner/<project>/<agent>.json`, under `review`. The project's server-side profile cannot set it: the policy file is the place where the owner chooses what runs on this machine.

```json
{
  "agent_id": "01J…",
  "command": ["claude", "-p"],
  "review": {
    "argv": ["ocr", "review", "--from", "BASE", "--to", "HEAD", "--audience", "agent", "--color", "never"],
    "timeout_s": 600
  }
}
```

- `argv` is an argument vector, not a shell line. Each element is one argument, passed as it is. `BASE` and `HEAD` are replaced by the commit ids of the base and the candidate wherever they appear in an argument, so `--from BASE` and `BASE..HEAD` both work.
- `timeout_s` is the time limit of the review command, in seconds. The default is 600. It is separate from the agent's `timeout_s`.
- The output limit is the Runner's `max_output_bytes` (1 MiB by default), the same limit as for check output. A command that prints more is stopped.

The Runner runs the command after it has the base and the candidate and before it starts the reviewer. It runs in a new temporary Git copy of the candidate, made from the Runner's mirror and removed afterwards. The command runs outside the reviewer's sandbox, with the Runner's normal environment and network access, so `ocr` can reach its model.

The complete output of the command goes to `ocr-review.txt` in the review's scope folder, beside the patch. Anything the command writes to stderr is added after a `--- stderr ---` line. The reviewer's prompt gets the path and says that the remarks are data: the reviewer judges each one and counts the real ones in its criterion outcomes and findings.

The remark count comes from the output. If a line has a number followed by `remark`, `issue`, `finding` or `comment` (for example `Found 3 issues`), that number is the count. Otherwise, any non-empty output counts as one remark, and empty output counts as zero.

A review command that is not set, is missing, fails, runs longer than `timeout_s`, or exceeds the output limit does not stop the review. The review goes on as it does without ocr, the reviewer's prompt says that ocr did not run and why, and the Run card shows `ocr did not run` with the reason. A Run never fails because of the review command.

The review's end report carries a small `ocr` record: whether it ran, the remark count when it ran, the seconds it took, and the reason when it did not run. The web UI shows it on the Run card as `ocr ran · N remarks · S seconds`. The card shows only the count, the seconds and the reason. The output file holds the whole output, so the review command should not print secrets. Runners and stored Runs from before this record existed keep working without it.

## Adopt a project

Stop each existing native service in the project after its active work is settled. Preserve its configuration and journals. Explicitly map the existing role principals:

```sh
hmu worker adopt site --repo landing --template docs --group dev \
  --adopt shape=planner --adopt build=builder --adopt review=checker \
  --adopt queue=queue-landing --adopt chat=assistant
hmu worker teams
hmu worker
```

`hmu worker run --once` makes one scheduling pass. A role with an unfinished native answer, Run or Queue intent needs the old device to finish it. The diagnostic gives its exact recovery command. For example, a native builder can reconcile with `HMU_WORKER_RECOVER_ONLY=1 hmu --as site/builder runner --once`. Stop old binaries before starting the supervisor. The new role's sessions, generated policy and working state are separate from the native files. Other server origins keep their own enrollments and processes.

The supervisor reserves each managed role separately. Native services for other roles and projects may keep running in the same configuration directory. A parked chat answer releases the supervisor to take other work. Use `hmu --as PROJECT/AGENT host --answers` to inspect the native and managed journals. Use the listed retry, discard or rerun command on the saved message ID.

Linked jobs wait for the machine owner's consent. `--delegated` alone cannot start work from a peer or check a returned commit on this machine.

## Agent catalog and Jev

The agent catalog is the list of agents a machine may use. It is kept per machine on the server and edited in **Settings → Agents**. The worker copies it to `<config>/worker/catalog.json` at every pass. An agent is a provider (Claude Code, Codex and so on), not a role. Its card holds:

- a name and a launch command (a program on the machine and its arguments, no key or login);
- its family (`anthropic`, `openai`, `google`) and a description;
- its models, each with a description, a list price and an on/off switch;
- its efforts (low, medium, high), each with an on/off switch;
- a weekly threshold and a fallback model (see [Limits](#limits));
- an on/off switch.

Jev is the model that picks the agent for a Run. It is a small TypeSafe model (System One). For every Run of every role (plan, build, review, chat) the worker sends it the work text and the descriptions and prices of the models on offer. Jev answers with one agent, one model and one effort. Only agents that are on, approved on the machine, connected, not held by their weekly threshold (see [Limits](#limits)) and below their limit of parallel Runs are offered. An agent whose known remaining week is below its threshold is held and is not offered.

- A review prefers an agent of a different model family from the build or plan it judges.
- When Jev does not answer, the first suitable agent in the catalog order runs, with its fallback model at medium effort. The Run says why.
- No agent works until a catalog exists. The worker brings the old recipes into it at its first pass.

## Agents

**Settings → Agents** (the machine-level Settings) lists each machine you enrolled and its agent catalog. The server keeps the catalog per machine; the worker reads it over its signed session at every pass and keeps a copy in `<config>/worker/catalog.json`, so work goes on while the server is briefly out of reach. Every change on the page reaches every open page at once.

An agent is a provider, not a role: a name, the launch command (the absolute path of a program on the machine and its arguments, nothing else), the protocol (ACP only), its family (`anthropic`, `openai`, `google`…), a description for Jev, an on/off switch, a weekly-limit threshold and a fallback model. Its models each have an on/off switch, a description for Jev and a list price in USD per million input and output tokens; add them from a connection check or by hand. Its efforts are only low, medium and high, each of which can be switched off. The order of the list matters only when Jev does not answer. The machine's limits of parallel Runs, in all and per agent, are set on the same page.

No key or login is stored in the catalog, on the server or in the machine's copy: each agent signs in itself, as it does in a terminal (`claude` login for Claude Code, `codex login` for Codex). A command whose arguments look like a secret is refused.

### Install the ACP adapters

Claude Code and Codex run over ACP through their adapters, `claude-agent-acp` and `codex-acp`. Install both before the migration, with their own installers, and sign in to Claude Code and Codex as usual. The migration looks for each adapter in this order: the program a recipe already starts, if it is the adapter; a file of that name beside the recipe's own `claude` or `codex` program; the `PATH` of the worker. It takes the first executable one by its absolute path.

An adapter that is not found leaves its agent **not connected**, with the reason (program missing, not executable). Tickets that need it wait, and the Board says why. Install it where the worker looks, and the next pass of `hmu worker run` finds it, checks it and connects the agent; nothing waits for you. The old `claude -p` and `codex exec` are never started again, not even as a fallback.

### Migrate the old files

At each pass, `hmu worker run` brings the machine's old files into its catalog, when they changed since they were last brought:

- The tool each recipe fixed for its role (Claude Code for build, Codex for review, whatever roles used it) becomes one ordinary agent over ACP: `claude-code` (family `anthropic`) and `codex` (family `openai`), with the adapter's command. No role is bound to either: Jev chooses between them for every Run. A recipe whose tool label names the other provider than its program is ambiguous and is not brought.
- The models file gives each agent its models (the name it was listed under stays as the model's other name, so the agent is asked for it as before), descriptions, list prices and efforts, and the descriptions of the efforts. The recipe's model is the fallback model.
- The routing file gives each agent's weekly threshold (its old `floor`) and the limits of parallel Runs (its old `parallel`).
- The commands brought are already allowed on this machine: they wait for nobody.

The migration is repeatable. The server takes an agent name once; what was set on the web since is kept, and a second run brings nothing twice. The worker prints `agent catalog: the 2 agents of this machine's recipes were brought` when it brought something, and why when it could not.

Until the catalog is set, no plan, build, review or chat takes work, whatever its recipe's command is: the worker prints `nothing taken: this machine has no agent catalog yet…` once, and the next pass brings the recipes' providers into the catalog, or the owner adds agents in **Settings → Agents**. Work already claimed is settled as before. Only a Runner started by hand outside the worker (`hmu runner`) still runs its own command.

### Allow an agent's command on the machine

A command that is new or changed on the web does not run, not even for a connection check, until the machine owner allows it once, on the machine, in the terminal. The web shows **Waiting for approval on the machine** and the command to type:

```sh
hmu worker trust agent claude-code
```

It shows the program, each argument, the whole command and its digest, and asks you to type `yes` (`--yes` allows without asking). Only the digest is kept, in `<config>/worker/policy.json`; the web then shows the agent approved. Any change of the command (program or an argument) needs this again; an edit of anything else keeps the approval. Just before a Run starts, the worker checks again that the command is still the catalog's and still allowed; one changed meanwhile is not started.

### Check the connection

**Check connection** on an agent's card asks the machine. The worker (running `hmu worker run`) starts the agent's command, only when it is allowed here, in an empty temporary folder, opens an ACP session, reads the agent's version and the models and efforts it offers, and closes it. The card shows whether it answered, its version, models and efforts, or a plain reason: the program is missing, not executable, gave no ACP answer, timed out, crashed. New models found can be added to the agent, switched off. `hmu worker check NAME` does the same from the terminal.

### How a Run gets its agent

For every Run of every role (plan, build, review, chat) the worker asks Jev (TypeSafe System One) once: which (agent, model) fits this work, and how much effort. Jev chooses among the enabled models of every agent that is on, allowed on this machine, connected, not held by its weekly threshold and below its limit of parallel Runs, using their descriptions and prices. Switched-off agents, models and efforts are never offered.

- Ticket and plan reviews prefer a different model family. After the configured delay, an eligible different model in the original family can review when no other family is available. The review report labels this a same-family review. If no eligible reviewer can take the work, the board and worker log give the current reason.
- When Jev does not answer (no key, an error), the first suitable agent in the catalog's order runs, at its fallback model and effort medium, and the Run says why.
- The work text (the Ticket's title, text and criteria, the Request, or the chat message) goes to the Jev endpoint; the Run records the host it went to.
- `hmu ticket show`, the Ticket's thread, the Board's cards and the Team show the agent, the model, the effort, who chose it and the weekly share.
- Weekly limits are described in [Limits](#limits): the threshold of each agent, how the week is read (over ACP `quota/status` first), and when an agent is held. An agent whose remaining week is below its threshold takes no work and says so; an unknown limit never stops it.
- Chat answers use the same chooser and the same ACP launch, with their own prompt and delivery.

### What stays in the machine's routing file

`<config>/worker/routing.json` keeps what is the machine's own, which the web does not edit:

```json
{
  "jev": {"key_file": "~/hitmeup/jev-key.json", "key_field": "/jev/typesafeApiKey"},
  "worktrees": "/Volumes/disk/hitmeup",
  "worktrees_keep_days": 7,
  "queue_prune_minutes": 30,
  "drain_timeout_minutes": 10,
  "free_space_floor_gb": 10,
  "codex": "/opt/homebrew/bin/codex",
  "rules_command": ["kb", "get"],
  "end_of_run": {
    "commands": [["/opt/tools/release-copies", "--folder", "{path}"]],
    "timeout_s": 60
  }
}
```

- `end_of_run` is the step that runs when a Run ends and its folder is removed. `commands` is a list of argv arrays (the program first, no shell); each runs in order, once for every checkout inside the Run folder (`tree` first if it exists, then each other subfolder that has a `.git` entry; none when there is no checkout), and `{path}` in any argument is replaced with that checkout's folder, not the Run folder. `timeout_s` (1..3600) is the longest wait for one command; a command that runs longer is killed. There is no default: without `end_of_run` nothing runs. A command that exits non-zero, times out or cannot be started never fails the Run. For every command, success included, the Runner writes one line `end-of-run command N ok|failed|timed out|could not start for CHECKOUT: FIRST_LINE` to its log and goes on with the next command; FIRST_LINE is the first line of the command's stdout followed by its stderr, `(no output)` when empty, cut at 200 characters, control characters shown as spaces. An empty command or an empty program name is refused when the file is read. The worker and a standalone Runner on the same machine read the same file.
- The Jev key is `$TYPESAFE_API_KEY`, else the field `key_field` (a JSON pointer) of the file `key_file`. It is read in place for each call and never copied. One call takes at most `jev.timeout_ms` (8 s), with up to three tries when Jev answers 429 or 529.
- The old `models` (the models file), `floor`, `roles` and `parallel` may stay in the file: only the migration reads them, and it never overwrites what was set on the web. Once the catalog is set, its limits of parallel Runs hold instead of `parallel`, and `roles` binds nothing.

- `rules_command` fetches named rules entries for managed group releases. Runner and Queue roles read the same field from their respective policy files. The key is appended to the configured program and arguments. The example runs `kb get release-runbook` for the key `release-runbook` and reads the entry from standard output. Omit the setting and every named entry is reported missing with the reason `no rules source command is set on this machine`.

## Limits

A provider's week is the share of its weekly allowance that is left. The worker keeps it, with its reset time and the time it was read, in `<config>/worker/limits.json`, one entry per provider. The choice of an agent and the machine's report read the same file, and an older reading never replaces a newer one.

### Weekly thresholds

In **Settings → Agents**, set the weekly threshold and the optional review weekly threshold. Catalog and agent API bodies use `weekly_threshold` and `review_weekly_threshold` as shares from 0 to 1. Builds and fixes use `weekly_threshold`, which defaults to 0.05. An omitted review threshold inherits that value. A known weekly share below the role's threshold holds the agent. An unknown week or a week past its reset time leaves it eligible. These thresholds apply to subscription agents.

Set `review_fallback_seconds` in `<config>/worker/routing.json` to choose the wait before trying a different model of the build or planner's family. The default is 300 seconds. The setting accepts integers from 0 to 86400. The wait starts when the Ticket is opened for review or the plan is submitted. Same-family fallback requires a recorded original model. Review routing ignores build pace penalties.

When several agents share a provider, the choice checks each one against its own threshold. Jev is only offered agents that are free of their threshold when it is asked. After it answers, every agent is checked again against the store as it is then. So an agent that was held at first can run when its week came back, and one whose week fell in the meantime is skipped. A review blocked at claim waits without spending a Run.

### How the week is read

The worker reads the week in these ways. Each one stores what it finds through the same parsing.

- **ACP `quota/status`.** For an approved, enabled catalog agent that runs over ACP and belongs to Codex or Claude, the worker starts the adapter, opens an ACP session (for Claude, in an empty folder) and calls the standard `quota/status` method. Codex reads the pool `codex`, Claude the pool `plan`. When it finds a figure, the worker logs `limits: codex week read through acp` (or `claude`).
- **Fallback.** When no adapter exists, or every adapter says the method is missing or returns no pools, the worker uses the older path: for Codex, `codex app-server` (`account/rateLimits/read`, no model turn), logged as `limits: codex week read through app-server`; for Claude, one minimal Claude Code turn, logged as `limits: claude week read through minimal turn`. A read that failed outright is not retried through the older path. The stored figure and its time stay as they were.
- **From Runs.** An ACP Run stores the week as it arrives: from `quota/status_update`, from the `_meta["_claude/rateLimit"]` of `usage_update`, and from a turn the provider refused for a limit. A Run that is stopped before its end keeps what it stored, and so does a canceled chat answer. A stream-json Run (Claude Code `--output-format stream-json`, Codex `--json`) is read while it runs. Windows of any other type, and unknown shapes, are skipped and never erase an earlier figure.

When the reads happen:

- **Codex:** at start and then every 5 minutes while the worker is online and some agent or recipe goes to Codex. It also reads again at once after every Codex Run or chat answer, also one that failed or was stopped. The read takes at most 10 seconds and never holds up a pass.
- **Claude:** only while the stored week is known and below the threshold (the lowest threshold of the Claude agents that may take work), that is, while Claude is held. Then the worker runs at most one read every 5 minutes, so a held Claude can resume once its week is back. A week that is at or above the threshold, unknown, or past its reset is not read this way: it comes from Runs. The minimal turn costs a few tokens on the Claude account.
- A runner started on its own (`hmu runner`) never starts these reads.

### Where it shows

The machine's report carries, for each provider, the share left, the reset, the time of the reading, the threshold, and whether the machine takes no new Runs on it. A changed figure goes to the server at the next pass. `hmu worker report` publishes the stored figures once. `hmu ticket show` shows the weekly share next to the agent of a Run.

The reason an agent takes no work because of a limit is one of four held reasons: `floor` (its weekly threshold), `budget` (its API-key dollars), `pace` (its spend rate) and `bad_key` (a switched-off API key, from apikeys2). `bad_key` was not in the first spec; it was added with the wire enum and is listed here so the spec and the enum agree.

### The limit history and rollouts

Every reading is also appended to `<config>/worker/limits-history.json`, which the pace of the model choice is computed from. Samples are kept for 8 days.

- `HMU_CONFIG_DIR` must be the same absolute path for the service and for every command that touches the worker (the deploy commands of a project included). It must not lie inside a deployed checkout, which a rollout replaces.
- Deploy commands do not inherit any `HMU_*` variable, so they never see the worker's `HMU_CONFIG_DIR`. A deploy command must not run `hmu worker service install` without setting `HMU_CONFIG_DIR` itself; otherwise it uses the default directory and replaces the service job with one for another directory.
- A missing, empty or unreadable `limits-history.json` is rebuilt from `limits.json` (one sample per provider: its stored last reading) and saved. A non-empty history is never overwritten. A file that cannot be parsed is first kept as `limits-history.json.bad`. Only the stored last readings come back; the earlier samples of a lost file do not.
- The deploy lane of the worker and the deploy step of `hmu pace-verify` keep the history through a rollout: they take a snapshot of `limits-history.json` before the deploy steps run and, after them (whatever their outcome), put back every sample the file lost. When samples had to be restored, the deploy log says so (`limit history: N samples lost during the deploy restored`). The result of the deploy is not changed by this.

## Run several agents at once

The worker runs plan, build and review Runs side by side, in one project and across projects. The catalog's limits in **Settings → Agents** say how many: in all, and per agent. Each Run takes one place, in all and on the agent it was given. Both limits are from 1 to 64. The routing file's old `{"parallel": {"max": 10, "tools": {"…": 10}}}` is read only by the migration, which brings it into the catalog.

- In all is 1..64; with no setting it is 4. A per-agent limit is 1..64 too; an agent with none is held only by the total.
- A Run that is waiting for a place is not a failure. Jev is offered only agents that still have a free place, and the Ticket waits when none has (see [Limits](#limits)). A review waits too when only agents of the builder's family are free.
- Chat answers and the Queue are outside these numbers: an answer never waits behind a build, and the Queue lands one candidate at a time per branch.
- Before claiming a Run, the worker checks free space on the system filesystem (`/`), on its state filesystem and where it makes worktrees. Each must meet `free_space_floor_gb` (default 10). The Team shows the reason when a volume is below the floor. Running jobs continue, and claims resume once the required volumes have space.
- A disk or build node interruption, or an agent startup failure, leaves a reason on the Ticket. After 30 seconds an eligible worker can take it again. A review retries the same candidate. Interrupted Runs do not count against the Ticket's build or review limits.
- The worker normally removes each Run's folder after each invocation and after settlement. See [salvage recovery](#saved-work-carry-overs-and-the-salvage-folder) for folders retained after a failed transfer.
- Each Run of a role works in a lane of its own (`<role state>/lanes/<n>`, lane 0 being the role's own folder) with its own claim and session. Unsettled work of any lane is settled before new work is claimed.
- `"worktrees": "/Volumes/disk/hitmeup"` puts every repository's one clone and every Run's checkouts on that folder's disk: `<folder>/<project>/<repo>/clone` and `<folder>/<project>/<repo>/runs/<run-id>`. The clone is shared by all roles, lanes and the Queue. A Run's checkouts (the agent's, each check's, a review's) are git worktrees of it, made with `git worktree add` and removed with `git worktree remove` when the Run is settled; so all a Run builds is on that disk. A plan's copy stays a plain folder with no repository. When the folder is not there (its disk is not mounted), the worker claims nothing and says why; the free-space floor reads that folder's volume. Without the parameter the clone and the Runs stay under the worker's state, one clone for each role.
- Once a day the worker sweeps that folder: a Run folder not changed for `worktrees_keep_days` (default 7; a Run that never settled, a worker stopped in the middle) goes with its worktrees, and each clone drops leftover fetch refs, prunes worktree records and runs `git gc` for objects older than those days.
- The Queue role of each granted project cleans up by itself: at the worker's first pass and then every `queue_prune_minutes` (default 30, 1..1440; a value outside it is a config error) it runs a prune-only pass in its slot, which deletes the `hmu/<ticket>/<run>` branches of closed Requests and reports them cleaned. The pass claims no queue entry. It is skipped while the role's Queue lane is running (that pass prunes itself) and while the worker drains; a failure is printed and tried again at the next interval, and never fails the worker.
- `drain_timeout_minutes` (default 10, 1..1440; a value outside it is a config error) is the longest a `hmu worker drain --full` waits for the Runs in flight before it hands over the rest (see [Full drain](#full-drain---full)).
- The Team shows each machine as "3 of 10 agents working".

## See what the agent of a Run does

A Run whose program gives an event stream gets an activity list: Claude Code with `--output-format stream-json --verbose`, Codex with `exec --json`. The Runner reads the stream while the program runs and sends the new entries every two seconds: each file read or edited, each command, each search, and the agent's messages, with their state (running, done, failed). A title is one line: the file (relative to the Run's checkout), the command or the query. File contents and command output are never sent. The Board's card shows the newest entry of a running Run, the Ticket shows each Run's list, and `hmu ticket show` prints the last ten. A program with no event stream has no list, and the Ticket says so. Planning Runs have no list yet.

## Change the check template of a team

A template is fixed under its name. To change the checks of a team, trust a template with a new name, then move the team to it as the machine's owner. Stop the supervisor first. Give the same `--repo`, `--group` and `--recipe` selections as before:

```sh
hmu worker trust template checks-2 --file checks-2.json
hmu worker report
hmu worker adopt site --repo landing --group dev --template checks-2 --rebind-template
```

Without `--rebind-template` the command refuses a different template. Tickets that are already planned keep their profile: the builder, reviewer and Queue keep both templates. New plans use only the new one. The command changes nothing while the Coordinator has an unfinished attempt; run `hmu worker run --once` until it finishes. The team belongs to you and the repository, so run the same command on each of your other machines that serve it.

## Use the team in another project

Open **Projects → New project**, enter the name, repository and base, and select the approved machine and template. The server provisions the working group and the five role principals. Approve the Coordinator's plan in the usual way. In **Settings → Team** a project administrator can see the role assignments. Only a machine's owner may grant the machine. A project override selects a locally approved recipe for that role.

The machine signs a fresh challenge to obtain its short-lived machine session. One HTTP stream reports changes in eligible work. The supervisor checks current grants and trust before each native claim, renews the machine session and resumes after disconnects. The native driver handles the lease, fence, idempotent end and Git or outbox journal recovery.

## Let the worker deploy a project

A project can carry a deploy rule in its settings (`deploy_rule`, off by default). The worker is the stand: it deploys on this machine, never inside `hmud`. The rule holds the deploy command, the trigger (`landing`, `group_release` or `schedule`), an optional migrations check, liveness check and rollback, and the quiet window. Every command is an argv array run without a shell. `{commit}`, `{repo}` and `{project}` are replaced in each argument, and the commands also get `HMU_DEPLOY_COMMIT`, `HMU_DEPLOY_REPO` and `HMU_DEPLOY_PROJECT`. Nothing about the commands, paths or installation is in the worker: it all comes from the rule.

**Approval.** A rule runs only after you approve its commands on this machine: `hmu worker trust deploy PROJECT` shows each argv and keeps a digest of the argv set in the policy file. A rule that changed has another digest and does not run until you approve it again. A rule not approved here is said once in the worker's output (per rule), nothing is claimed and nothing runs; the deploy stays waiting.

**The lane.** `deploys` is a lane of its own (like `group-releases`): it is not an agent Run, is not counted as one, and starts no new work during a drain. About every 15 seconds it lists the deploys due for this machine and takes them one after the other: it claims the deploy (the server refuses it when the CI of that commit is red or not yet reported, and the journal says why), waits for the quiet window, runs the steps and reports. A drain or stop that begins before the claim ends the lane without claiming.

**The quiet window.** The active Runs are the agent lanes of this worker (plan, build, review; not chat answers, the Queue or the worker's own lanes). The deploy starts as soon as that number is at or below `quiet_threshold`, or when `quiet_limit_s` seconds have passed since the claim, with Runs still going (they are not stopped). In the last `quiet_hold_last_s` seconds before the limit the lane sets the hold on new Runs: running lanes go on, nothing new is claimed (a drain, which stops new work at once, is separate). The hold is off before that, and it is cleared when the wait ends and whenever the lane ends, whatever the outcome. If the worker stops during the wait, nothing runs and the deploy is reported as failed.

**The steps.** In order: the migrations check, in a fresh checkout of the commit made from this machine's shared clone of the repository and removed afterwards (a rule without one skips the step and the journal says so; a commit the clone does not hold yet is first fetched from the repository's configured address, by its base branch); the deploy command; the liveness check (also optional). A step that fails ends the deploy and the rollback command runs: if it succeeds the outcome is `rolled_back`, if it fails (or the rule has none) it is `failed`. A migrations check that fails still skips the deploy command and the liveness check, and then the rollback runs too. The report is made on a new session of the machine (a long wait or command can outlast the one the pass opened), and a report that fails is tried again with the same finished result, without running anything again. A report is bounded before it is sent (each step keeps its entry, with its last 4000 characters, and the whole body stays under the server's request limit). A report the server still does not take after a few tries is kept by the worker and sent again at each later pass, before anything new is taken, because the jobs list no longer shows a deploy that is running. The deploy, liveness and rollback commands run in the repository's working folder on this machine (the worker's state folder when there is none); each step has a time limit of 30 minutes and keeps the last 16 KiB of its output.

**The journal.** Every deploy is a row of the project's journal (`GET /v1/projects/{p}/deploys`): the commit, start and finish times, the outcome (`deployed`, `refused`, `failed`, `rolled_back`), the reason and a bounded log of every step. A `failed` or `rolled_back` deploy opens one urgent Request "Fix the deploy" on the project board with the log, and nobody is paged; while that Request is open a new failure opens no second one.

## Lead agent and plan review

A person should decide only real choices. Two kinds of agent take the rest: a reviewer for plans and planner questions, and a lead for Tickets that reviews could not settle. Both are Runs of the machine's agent catalog, chosen as in [How a Run gets its agent](#how-a-run-gets-its-agent). The lead runs under the `shape` role, so a machine that serves the project needs that role granted.

### Plan review

When the planner writes a draft plan for a Request, a reviewer agent reads it before any Ticket is built. The reviewer prefers a different model family from the planner, has no repository, and checks four things: the plan covers the Request, holds nothing extra, orders the Tickets in a workable way and does not break the project's rules. It writes one of three results:

- `approve`: the Request goes to Building. The reviewer may attach `notes` (remarks on the form of a criterion, written into that Ticket), `unblock` (superfluous `blocked_by` links to drop) and `merge` (chain entries to join into one Ticket). The plan is accepted with these changes applied.
- `return`: the draft goes back to the planner with the remarks. This is for a plan that does not solve the Request, contradicts it, leaves out a required part or breaks a contract.
- `person`: a short question with two to five options, a recommended option and the reason for it. This is only for a real choice that the Request text, the project's rules and earlier decisions do not settle.

Later rounds check only the remarks of the round before. The journal of the Request shows who approved the plan and why, and a plan sent to a person appears on the board as a Decision card.

Two settings of the project control this:

- `plan_approval` is `auto` (a reviewer agent, the default) or `person` (the older flow: a person approves every plan).
- `plan_review_rounds` (1 to 10, default 3) is how many times the reviewer may return a plan. After that the lead decides the plan (see below). A person gets it only when no lead can take it.

The planner may also ask questions before it plans: one round, up to six questions. Under `auto` the reviewer reads the round first. It answers each question that the Request, the rules and earlier answers settle, and hands the rest to a person, with a line of why for each. If the review fails, or the project has no reviewer of another family, the whole round goes to a person. A Request never stalls. `hmu request answer CODE --recommended` takes the recommended option for every question of a round a person must answer.

### Lead rounds on a Ticket

A Ticket whose builds keep failing review is not left to wait for a person. The path is:

1. After `review_failures_before_escalation` failed reviews in a row (default 3, 1 to 10), the next build is a fix by a stronger agent. It gets every earlier review comment. `hmu fix-rounds [n]` shows or sets the same limit as fix rounds: one less than the failures.
2. If that build fails review too, or no stronger agent is available, or a review says that some criteria cannot be checked, the Ticket waits for the lead. A review Run that cannot succeed again (its candidate is missing, for example) sends the Ticket there after that one failure.
3. The lead is a Run that reads the whole history of the Ticket: the Request and its spec, every build, fix and review Run with notes and verdicts, what people wrote, the other Tickets of the Request and the earlier lead rounds. It works in a read-only copy of the repository at the current main and writes exactly one decision with a reason:
   - `rewrite`: the text or criteria were unclear or not checkable. The Ticket starts again from scratch.
   - `split`: two or more new Tickets replace it.
   - `replan`: the plan of the Request is wrong. The Request goes back to the planner with the reason.
   - `close`: the work is not needed (`cancelled`), or another Ticket in main already did all of it (`superseded`, naming that Ticket).
   - `accept`: the candidate meets the open criteria on real evidence: a check result, a CI result or tests the lead ran itself. It names the candidate.
   - `ask`: a real choice for a person, with two to five options and a recommendation.
4. A person answers an `ask` on the Ticket in the web UI. The answer is kept in the journal and the next lead round reads it as a decision.
5. `lead_rounds_max` (1 to 10, default 2) is the number of lead rounds per Ticket. When they are used, the Ticket waits for a person, with a summary of the rounds.
6. A done Ticket that is reopened (group review or the group's CI sends it back as a fix) begins a new cycle: its lead rounds, failed Runs, review returns and the failed-review and escalation marks start from 0 again, the journal entry of the reopening keeps the old counts, and its note holds only the new reason. `group_reopens_max` (1 to 10, default 3) limits group-review reopenings only: it is the number of times group review may reopen one Ticket. When a Ticket has been reopened by group review that many times, the next group-review return leaves it done and the group waits for a person, with a note that names the limit and the count (for example 3 of 3). Reopenings by the group's CI are not counted and are never refused by this limit.

A lead Run that fails or expires counts as a round. `lead_model` names the model of the lead; empty means the strongest one. The same lead also takes a plan that used up its review rounds. It then says `approve`, `edit` (it writes the whole spec and Tickets, within the planner's limits) or `person`. A Request group waits while one of its Tickets waits for a person, but not while it waits for the lead.

When a review could not check a criterion because no tests ran, the reviewer or the lead can ask the Runner for a repeat: N isolated runs of the profile's test command. The Runner does it and returns the result in the same session. A repeat uses the first check of the profile that names `{changed_paths}` (see the profile section); the other checks of the profile are not run.

### Return only for real errors

The reviewers follow one rule. Every finding of a Ticket review says whether it blocks. A finding blocks when a criterion is not met, a check or test fails, or the normal path has a defect: a crash, lost data or work, corrupted state, a security hole or a break of the repository's rules. A blocking finding returns the Ticket for a fix.

Rare edge cases, races and improvements do not block. When every criterion is met and nothing blocks, the Ticket is accepted. Its nonblocking findings go into one follow-up Ticket for the Request. While that Ticket is open, new observations are added to it, so a Request gets at most one open follow-up Ticket. The plan reviewer follows the same rule: a remark on the form of a criterion is a note, never a reason to return the plan. A reviewer may also write a `landing_note`, which the Queue adds to the commit body.

## Plans, Ticket size and Request groups

### Plans for parallel builds

The planner is told to plan for parallel builds. It divides the work so that many Tickets can be built at the same time, in different files and modules. If Tickets share an interface or a type, that goes into its own small first Ticket, and the consumers follow it. A Ticket gets `blocked_by` only when it really uses code that another Ticket adds. A merely logical order is not a reason.

Each planned Ticket must land on its own in main with the project's tests passing. A regression test goes into the same Ticket as its fix. The plan has at most twelve Tickets. The reviewer sees the width of the plan (how many Tickets start at once, and the longest chain) when it judges `blocked_by`, and the draft view of the Request shows a hint for a long chain.

### A Ticket is a complete change in one pass

One Ticket is one complete change that one agent makes in one pass. The planner does not split work by criteria, by layer (store, server, CLI) or by step when the parts run one after another. Two parts where the second waits for the first and nothing runs beside them are one Ticket. A plan is split only when parts can be built at the same time, or when one part is too big for one pass (about 800 to 1000 changed lines without tests).

The plan reviewer enforces this. A chain of entries with no parallel neighbours is listed in `merge`, and the plan is accepted with the chain combined, if the entries share one profile and fit one pass. This is wording in the prompts, not a measurement by code.

### Request groups

A Request group is a set of Requests that are built one after another on one branch and end with one pull request. It is not a chat group (`hmu group`).

- **Forming.** When a poll brings in several GitHub issues, a grouper agent reads their titles and texts with the project's rules and puts each issue in a group or alone, with a reason for each decision. The server checks that every Request is in exactly one group and that no group is too big. If the agent fails, every Request gets a group of its own. `grouping` (default on) and `group_max_issues` (1 to 50, default 6) set this. A new issue may join an open group (proposed, approved or working, with room) when the grouper says why it fits; the reason is kept with the Request. A person who owns or administers the project can move a Request to another group or take it out, on the board, until the group starts.
- **Approval.** With `groups_need_approval` on, a proposed group waits for a person.
- **The group branch.** When a group starts, the Queue makes its branch, `hmu/group/g<N>`, from the base. Until it exists nothing of the group is shaped or built. The Requests then go one after another. A Ticket of the group is built and reviewed on the group branch, and the Queue lands it there. Before it lands a Ticket, the Queue merges the base into the group branch. If that conflicts, the Ticket leaves the Queue and waits for the lead, and one Request to fix the group branch is opened for it.
- **The queue inside a group.** A Request is held while an earlier Request of its group has not landed. A Request is done when its last Ticket lands.
- **Group review.** When every Request is done, the Queue reads the whole group branch against the base. The review agent judges that diff. Only a review that passed lets the Queue open the one pull request of the group.
- **Full test.** The project's CI runs on the head of that pull request. With `group_full_test` off, or when every Ticket uses a profile with no checks, this step is skipped.
- **Merge.** The Queue merges the pull request once and closes the group's issues. A problem found by the review or the CI goes back as a fix to the Ticket that last touched the file. A problem with no file goes to the last Ticket that landed. The group then works again.
- **Release train.** With `release_after_group_merge` on, a merged group ends `done` and waits for the project's release train. With the setting off, the group ends as merged and is never released. The train is due when `release_train_hours` (default 6) have passed since the last release, when `release_train_groups` (default 4) groups wait, or at once when a waiting group is marked urgent. One train releases one repository: it takes every waiting group of the first repository that may go (urgent groups first, then the oldest), and the groups of other repositories go in a later train. A new train starts only while no train is open (releasing or waiting for a person). A failed workflow on the tag of an earlier train can reopen it while a newer train is open; then the two are both open, but at most one release Run holds a train at a time: the older train waits until the newer train's Run reported or ran out of time.
- **Release.** One release Run releases the whole train. It works under the knowledge-base entries named in `release_rules_keys`, which the worker fetches with `rules_command` (see [What stays in the machine's routing file](#what-stays-in-the-machines-routing-file)). It makes one version, one CHANGELOG section that names every Request of every member group, one tag, one GitHub Release and one package, each where the rules ask for it. It releases only in the train's repository, even when the rules name another. It reports each step and answers with the version, the tag and the CHANGELOG section. The server accepts the success only when the tag matches the version (`1.4.0`, `v1.4.0`, `app-v1.4.0`, `web/1.4.0`, `@scope/pkg@1.4.0`) and the section names every Request code. When the server refuses it, the worker reports the same steps as a failure with the server's reason, and the train waits for a person. An accepted success ends the train at once: the next train does not wait for the tag's CI. The CI of the tag only records the GitHub Release; a failed workflow on the tag sends the train back to a person. A retry skips the steps already done. A release cut off by a worker drain continues under the next worker without a person, and that Run checks what is already done outside first (see [A group release during a drain](#a-group-release-during-a-drain)).
- **Releases from before the train.** A group that was already releasing, or waited for a person after a failed release, when the train came keeps its own release Run, claim, retry and tag report. No train of its repository starts or runs while such a release is open, and its retry waits while a train of that repository is running.

## Projects: pause and chains

### Pause

```sh
hmu project pause shop
hmu project resume shop
```

An owner or administrator pauses a project. From then on nothing new starts there: no build, review, plan, plan review, lead or group start, and the Queue claims and admits nothing. Runs that are already accepted finish. A worker that serves only paused projects sees no ready work. The board shows the pause and has a control to resume. Pausing twice or resuming a project that is not paused changes nothing. Pause is for the whole project, so `hmu worker drain` is the tool for stopping one machine.

### Chains

A chain rule makes a Request in a linked project when something happens in this one. The setting `chain_rules` holds up to 20 rules. Each rule has an `id`, an `event`, the `link` (the linked project's name, as `hmu link` shows it) and a `text`:

- `group_release_published`: a group's release was published.
- `request_done`: a Request moved to Done.

```json
[
  {
    "id": "update-site",
    "event": "group_release_published",
    "link": "site",
    "text": "The shop {tag} is out. Update the download page with: {changelog}"
  }
]
```

The text may use `{tag}`, `{commit}`, `{release_url}`, `{changelog}`, `{repo}`, `{request}` and `{result}`. A fact the event does not have becomes an empty string. An unknown placeholder is refused when the setting is saved. The rule edits are on the project settings screen, and each card shows its chain state: where the request went, why it was not sent, and how it ended.

The event and its asks are written in one transaction, and the ask's id comes from the event and the rule. A repeated or restarted event finds its asks made and sends nothing twice. The linked project gets an ordinary ask, and answers it as any ask (see `hmu ticket ask`). A Request made by a rule is one step deeper in the chain than the Request that fired it. `chain_depth_max` (1 to 20, default 5) is the limit. Above it nothing is sent and the source card says why.

## The Queue

The Queue is a role with its own device per repository. It lands accepted candidates one at a time per branch. `hmu --as PROJECT/AGENT queue --once` runs one pass; the worker runs the Queue role by itself. How a candidate lands depends on the landing mode of the repository's GitHub link: `direct` (push), `pr_green` (a pull request, landed when the required checks are green), `pr_person` (a pull request that a person merges) or `branch` (the branch only, no pull request).

### Landing

A pass claims the first entry, builds the landing commit on the base as it is now, and runs the checks again unless the very commit the Runner checked fast-forwards. The commit is staged under a recovery ref, then the base is moved only from the expected old commit, and the result is read back from the remote. A pass that stops in between leaves its claim and refs, and the next pass lands the same commit once. With the profile's checks set, the Queue uses its own approved copy of them.

A rebase that leaves the candidate's patch unchanged (the same git patch-id) keeps the earlier acceptance, so it is not reviewed again. A red check in `pr_green` mode gets one rerun of only the failed jobs. If the rerun passes, the failing tests are reported as flaky, one Request per test, and the landing goes on. `hmu queue withdraw TICKET` takes a Ticket out before a landing intent is recorded.

### Migration renumbering

Tickets built at the same time may add a store migration with the same number. If the only conflict at landing is the new migration files and the generated list (`schema/index.ts`), the Queue moves the candidate's migrations to the next free numbers and rewrites the list as text. No script of the repository runs, and the Ticket is not returned red. A builder should number a migration with the next free number it sees and not spend rounds on renumbering, because the Queue gives the final number.

### Pause on a red base

When the base branch is red, the Queue does not land ordinary entries. They keep waiting, untouched, and the board says why: the red commit, and the failed run when there is one. They are taken again when the base is green. Entries of the urgent Request "fix main" are the exception. They land, because they are what turns the base green. An entry that already has a landing intent is finished, not dropped. The state of the base comes from the CI watcher or the main check below.

### One rerun before a red base (CI watcher)

When the CI watcher finds the push run of the base head red, it does not report red at once. First it reruns only the failed jobs of that commit's workflow runs, once per commit. Only the base branch's own runs are looked at, each workflow told apart by its id as the verdict does; pull_request runs are not rerun. The watcher writes the rerun down in the worker's state folder (`green-rerun-<head>.json`), and the Queue uses the same file when it reruns a red PR of that commit. A restart, or a lost file, never asks for a second rerun: GitHub's run attempt shows the rerun was asked. If no failed workflow run can be rerun, red is reported at once, as before.

While the rerun runs, the watcher reports `rerun` for that head and looks again about a minute later, not after the full interval. Each look refreshes the report. The server holds the Queue of that base while the hold stands, even when the base was green before: no Ticket of the repository is admitted, claimed or landed, the fix main Ticket included. The board says `paused, the failed jobs of the base head are being rerun`. The next green or red report clears the hold. A hold that is not refreshed lapses by itself after 30 minutes, so a dead watcher cannot stop the Queue for good.

When the rerun passes, the watcher reports green, which ends the hold and any red period. Then it reports the tests that failed first as flaky (`ci/flaky`, up to 20 tests per report), one Request per test. If a flaky report fails, the next look sends only the tests not sent yet, without a second green report, even when a Ticket has landed meanwhile and the base head is a newer commit. When the rerun ends, the base runs are read again before the outcome is reported, so a rerun that passed while the watcher looked is not reported red. When the rerun fails again, the watcher reports red with the rerun mark. The Queue pauses, and the fix main Request says the failed jobs were rerun once and failed again.

### A head without a verdict (CI watcher)

A cancelled or skipped run gives no verdict for its commit: the commit is not green because of it, and not red. The walk back through the commits goes past a commit whose runs are all cancelled or skipped, as it goes past one that is still running; such a commit is never the last green commit, and a head with only such runs is not green. The ci workflow cancels in-progress runs for pull requests only, and every push to the base branch has a concurrency group of its own, so each started run of the base completes and gives its commit a verdict.

When the head has no verdict (it is still running, it has no run yet, or it has only cancelled or skipped runs), the newest settled commit below it decides. Commits below the head that are running or have no verdict are passed over.

- **Green:** nothing is reported, as before. The base waits for the head's own verdict.
- **Red, with no green commit between the head and it:** its failed jobs are rerun once, as for a red head. The record (`green-rerun-<sha>.json`) is that commit's, so it is never rerun a second time, also after a restart, and also when a newer head runs over it later. The `rerun` report is sent for the head, and holds the Queue of the base. Each look refreshes it, about a minute apart, as for a head rerun. A commit below the head whose own rerun is still running (the record says so) keeps the hold the same way.
- **The rerun fails again:** red is reported for the head, with `first_red_sha` and `last_green_sha` found from the red commit, the failed run and log excerpt of that commit, and the rerun mark. The Queue pauses and the fix main Request opens. Later looks report red again, with the mark, for whatever head the base has, and ask no second rerun.
- **The rerun passes while the head is still running:** green is reported for that older commit. The server ends the hold and any red period on a green report, whichever commit it names. The tests that failed first are reported flaky as after a head rerun, and the journal says "passed on the rerun". Then the watcher waits for the head's own verdict and reports nothing more for that commit.
- **The head settles while the older rerun still runs:** the head's verdict is used as for any head: green is reported green, red goes through its own one rerun. A cancelled rerun leaves its commit without a verdict, and holds nothing.

The journal names such a commit as `base commit <sha> (head <sha> has no verdict yet)`.

The watcher also checks whether the same commit has a completed, successful `pull_request` or `pull_request_target` run. If it has, the fix main Request (red) and the flaky Requests (green) say "The same commit passed in its pull_request run.", and so does the worker's log line for either outcome.

### Main checks by the test stand

A project without CI can have its main branch checked by the worker's machine, called the stand. The setting `main_check` holds:

- `argv`: the full-check command, a program and its arguments, run without a shell.
- `profile`: the name of the check profile with the full test set. It must be trusted on the worker: `hmu worker trust template NAME --file FILE`.
- `min_interval_minutes` (1 to 10080, default 15): the least time between two runs. A head that changes meanwhile is checked after the interval.
- `timeout_s` (10 to 86400, default 1800).
- `also_with_github` (default false): run the check for a repository that has GitHub CI too. The last report wins.
- `repo`: the repository, when the project binds several.

For each such repository the worker finds the head of the base branch. If it is not the head checked last and the interval has passed, the worker runs `argv` in a fresh checkout of that commit and reports green or red. A timeout or a failure to start is red, with the reason. The server keeps the state, with the log of a red run, and a red report opens one urgent Request "fix main". A green head ends the red period and cancels that Request if nobody took it into work. A repository whose profile is not trusted on this machine is named in the log and not reported red.

Without a GitHub link only the stand can report. For a repository with a GitHub link the worker reads the workflow runs of the base branch and of tags at `ci_watch_interval_s` (60 to 86400 seconds, default 300).

### Self-rollout

A project can roll itself out by rule after landings. The rule is `deploy_rule`, and its commands run on the worker's machine under the approval of its owner. The full description is in [Let the worker deploy a project](#let-the-worker-deploy-a-project). In short:

- `trigger` is `landing`, `group_release` or `schedule` (with `schedule_minutes`).
- The deploy waits for a quiet window: at most `quiet_threshold` active Runs, or until `quiet_limit_s` seconds have passed. In the last `quiet_hold_last_s` seconds the worker takes no new Runs.
- The steps are the optional `migrations_check`, the `deploy` command and the optional `healthcheck`. If a step fails, the `rollback` command runs, and the outcome is `rolled_back` or `failed`.
- A `failed` or `rolled_back` deploy opens one urgent Request "Fix the deploy" on the board, with the log.

### Cleaning up

After a pass the Queue deletes the `hmu/<ticket>/<run>` branches of closed Requests, except those held by a landing Ticket or an open pull request. `hmu queue prune` and `hmu worker prune` do the same once.

## Tickets without a check profile

A check profile names the commands that check a result (`hmu profile list`, `hmu profile show NAME`, `hmu profile set NAME --check "bun test"`). Every Ticket needs one that exists. A Ticket in Ready with no profile, or with a name that is not a profile of the project, is taken by no Runner. It shows on the board, in `hmu waiting` and in `hmu ticket list` as waiting for a check profile, with the profiles that exist and the command that fixes it:

```sh
hmu ticket edit site#2 --profile docs
```

Nothing is stored for the wait. It is worked out each time a view is made, so setting the profile releases the Ticket at once.

`hmu ticket new CODE TITLE` without `--profile` takes a profile by this order:

1. The one profile that the other Tickets of the same Request use, when it exists. Superseded Tickets and Tickets with no profile do not count.
2. Otherwise the project's only profile.
3. Otherwise the command is refused, and the error lists the profiles that exist. Pass `--profile NAME`.

If the other Tickets use two different profiles, the Request gives no default. A name given with `--profile` is used as it is.

A profile can also have no checks: `hmu profile set docs --no-checks`. Then the builder and the reviewer run the tests themselves, and no Runner check follows. A group whose Tickets all use such profiles skips its full test.

A test check should name `{changed_paths}` as one argument, for example `["bun", "test", "{changed_paths}"]`. One such check serves three uses. In the affected scope the Runner replaces the argument with the paths the change touches and their neighbouring tests. In the full scope (a Ticket checked in full, the Queue's landing check, the full test of a group) the Runner removes the argument, so the check runs over the whole tree; the check fact records the command that ran. A repeat of tests uses the same check with the requested files in place of the argument.

## Run the worker as a service

```sh
hmu worker service install
hmu worker service status
hmu worker service uninstall
```

`install` makes a job of your user that runs this same executable with `worker run`: a launchd agent `sh.hitmeup.worker` in `~/Library/LaunchAgents` on macOS, or the systemd user unit `hmu-worker.service` on Linux. The job starts at login and comes back after a crash. Running `install` again rewrites the job and restarts it. `uninstall` with nothing installed says so and exits 0. `status` shows whether the job is installed and running, its pid, the last exit code and the log path.

The job gets only the `PATH` of the shell that ran `install` and, when it is set there, `HMU_CONFIG_DIR` (as an absolute path). No tokens or session variables are copied. The log is `worker.log` in the worker's config directory, and `install` and `status` print its absolute path.

The installed worker's log writer rotates `worker.log` itself, so the active file keeps being written:

- **Size:** when the active file has reached 10 MiB, the next write goes to a new `worker.log`. A file can pass the limit by at most the one chunk that was being written.
- **Day:** the first write after UTC midnight starts a new file, whatever the size. A file left from an earlier day is closed when the writer starts.
- **Archives:** a closed file is gzipped to `worker.log.<UTC time>-<nnn>.gz` (for example `worker.log.20261212T031500123Z-000.gz`) and the plain file is removed. `gunzip` restores the original records.
- **Retention:** the newest 14 archives are kept; older ones are deleted at each rotation. With the size and day limits above, that is at least two weeks of history for a worker that logs a modest amount, and at most about 150 MiB on disk.

On Linux a user unit stops when you log out unless lingering is on. `install` prints a hint; the command is `loginctl enable-linger $USER`.

If the worker folders are on an external volume, macOS asks once for permission to access removable volumes for the program. The worker waits until that is answered, so answer the prompt after the first start.

One worker service per user is supported: the label and the unit name are fixed, so installing from a shell with another `HMU_CONFIG_DIR` replaces the job. The worker's own platform support is unchanged: `worker run` still refuses to start outside macOS ("This worker is supported on macOS."), so on Linux the unit is written and enabled but the worker exits until that changes. The same commands for the server are in the [README](../../README.md#run-as-a-service).

## Update without losing work

To move a running worker to a new version without losing its Runs:

1. Install the new `hmu` the way you installed the old one.
2. Run `hmu worker drain`. The worker hands its work over and exits with code 0 within seconds (see below). With `--full`, it first waits for the long Runs, up to a limit.
3. The service starts the worker again, and it comes back on the new version. The new worker takes over every Run the old one handed over or preserved: a Run whose agent was still running is adopted and goes on, and a Run whose agent was stopped continues in its saved folder. Work that cannot go on in its folder is kept as a carry-over (see [Already done, carry-over and conflicts](#already-done-carry-over-and-conflicts)).

The service definitions restart the worker after any exit: the launchd agent has `KeepAlive` and the systemd unit has `Restart=always` (see [Run the worker as a service](#run-the-worker-as-a-service)). A worker that ended by drain therefore comes back by itself, after the restart delay of about ten seconds (`ThrottleInterval`, `RestartSec`), on the version installed at that moment. Install first, drain second; a worker that restarts before the install finished starts the old version again. The restart is far inside the claim lease of a Run (10 minutes), so the Runs it hands over keep their claims.

```sh
hmu worker drain                  # wait until the worker is gone
hmu worker drain --timeout 600    # give up waiting after 600 seconds
hmu worker drain --no-wait        # leave the request and return
hmu worker drain --full           # first wait for the Runs, up to drain_timeout_minutes
```

### What a drain does

A drain (the default, without `--full`; see [Full drain](#full-drain---full) for the waiting one) is a handover of everything: nothing waits for an agent. From the drain request on, the worker claims nothing of any kind: no new Run, no replay of a claim it made earlier, no Queue pass, no review, no chat answer, no connection check or project intake. It starts no new lane and no new agent. What is in flight at that moment is handled at once:

- **A Run whose agent runs detached** (the agents of the stream-json and plain drivers: `claude -p --output-format stream-json`, `codex --json`, any other program) is **handed over**: the worker stops waiting for its agent, which runs on in the Run's folder with its input, output, error and exit status in files there. The Run's kept record stays, with no end, and its handover record names the agent. The worker renews the Run's claim one last time and ends the lane without an end. This holds for every purpose: build, shape, lead, coordinator job, Ticket review, plan review and question review.
- **A Run whose agent cannot be adopted** (an ACP session, which lives in the worker's pipes) is **preserved**: its agent's process group is stopped, its folder stays as the agent left it (the checkout, the report and every file it wrote), a resume record with the manifest of the saved work is written, and no end is sent.
- **A Queue pass** is **stopped**: it leaves its recoverable claim and its recovery refs as they are and sends nothing. The next worker replays the claim and lands the candidate once, with the landing commit the stopped pass already made.
- **A chat answer** is **stopped** as a stop stops it: nothing is posted, and the message is answered again later.
- **A Run whose agent has not started yet** (the drain came while its checkout or its prompt was made, or right after its claim, while its first renewal was still on its way) starts no agent and does not wait for that renewal. It is **preserved** as far as it got: with a resume record when its checkout was made, so the next worker continues it in its folder; with no saved work otherwise, and then its kept record is marked so the next worker renews its claim and begins it again with the same end key, instead of ending it as interrupted.

The check for the drain sits right before each claim request and each agent start, so a lane that was waiting (to sign in, for the server) when the drain came still sends no claim and starts no agent. After it lets an agent go, a lane takes at most about 5 seconds for the agent's last activity and the last renewal together (a coordinator job too); when the server gives no answer in that time, the kept and handover records stay and the next worker renews the claim first. The weekly-limit reading that follows a managed agent (the Codex quota probe) is not done for an agent let go or a Run preserved: the worker that goes on with the Run does it when the agent ends.

The worker exits as soon as every lane has done so; a pass of its own that waits for the server when the drain comes is not waited for. The worker's own lanes that are not Runs (connection checks, intakes, issue polls, CI and main checks, the sweep, group runs and deploys) take nothing new and end the step they are in; a running group release gets a bounded grace first (see [A group release during a drain](#a-group-release-during-a-drain)). The connection-check lane takes no further check and starts no further probe; a probe that runs is ended at once and not reported, and a check it took but did not answer is ended unanswered by the server. An intake lane stops as a stop stops it: its agent is ended and the intake it took is handed back, to be taken again after the restart.

The new worker finds each kept Run in its state folder and renews its claim first. A handed-over Run's agent is adopted: the worker waits for it with its original time limit, keeps the claim renewed for as long as it runs, and does the rest of the Run as usual (checks, push, end) with the Run's own end key and fence. A preserved Run continues in the same folder: the folder is checked against the resume record's manifest and the agent starts again with a continue prompt that names the report file and the saved files (or is skipped when its work was complete). A Queue pass replays its claim.

### A group release during a drain

A release agent is a chat run in the worker's pipes, so it cannot be handed over or adopted, and a release has effects outside (tag, GitHub Release, binaries). The `group-releases` lane therefore gets a bounded wait instead of the at-once stop of the other group lanes:

- From the drain on, the lane starts no new group and sends no new claim.
- The agent that runs gets a **grace of 2 minutes**. If it ends inside the grace, its answer is reported as usual.
- When the grace ends, the agent is cancelled and waited for at most **10 seconds**. Then the lane sends one **interrupted report** for its attempt (not ok, `interrupted`, no steps), bounded by **10 seconds**, with no retry. The worker log says `group release PROJECT GROUP: the release of PROJECT GROUP was interrupted by the drain and will continue after the restart`.
- A drain that comes while the claim, the rules fetch or a report is on its way is bounded the same way. If the claim has not been answered, the lane does not wait for it: it sends the interrupted report for the attempt at once.
- Every wait after the drain began is bounded, so the lane is gone after 2 minutes 20 seconds at the latest, whatever hangs. A hung agent is let go, and a report that fails is only logged.
- A stop (SIGTERM, SIGINT) cancels the release agent at once and sends the interrupted report within the same 10 + 10 seconds.

**The record.** Before each claim the lane writes a record in the worker's state folder (`release-records.json`): the project, the group, the attempt the job list showed, and the time. The write is atomic. The record is deleted only when the server has answered one of three things: the Run's final report, its interrupted report, or the claim with `applied: false`. A hard kill, a claim lost in flight, and an unanswered or refused report all leave it. At its start the lane sends every saved record as an interrupted report, before it lists groups. A 2xx answer (applied or not) or `address.not_found` deletes the record. Any other answer (a server error, a refusal, a transport failure) keeps it and logs a line, and the next pass sends it again; until then the lane does not claim that group. A record older than 24 hours is dropped with a log line, and the server's own expiry of the release (its time limit plus grace, then waiting for a person) covers the group from there. The server's expiry also covers a record lost with the state folder or kept on another machine.

**The claim fence.** The claim names the attempt of the job (`{"attempt": N}`), and the server applies it only while that attempt is still the next one. The interrupted report names the same attempt, so it is safe whether the claim reached the server or not. If the claim arrived first, the report frees the claim it holds. If not, the report consumes the attempt, and a late claim of it is refused (`applied: false`). Either way the group stays `releasing` with a free claim. The next worker lists it with the next attempt and claims it without a person's retry.

**Resume with checks.** A release Run of attempt 2 or more is told that an earlier Run was cut off or failed midway and may have done steps that are not recorded. Before each step it checks the outside state (git tag, GitHub Release, uploaded binaries, bumped version) and does only what is missing, so a tag or a Release is never made twice.

While the lane holds a group, `hmu worker drain` shows it as `still running: group-releases PROJECT GROUP`, and the lane in `hmu worker status` has the same name.

### Output

`hmu worker drain` talks to the worker through files in the worker's state folder, not through signals. The worker notices the request within about a second. A worker is running exactly when it holds the lock in that folder; leftover files with no worker are ignored and cleared.

- By default the command waits. It prints one line per Run the worker handled, as it happens: `handed over: RUN (role agent)`, `preserved: RUN (role agent)` or `stopped: ... (role agent)` (a Queue pass names its Ticket, a chat answer `answer MESSAGE`, a coordinator job `coordinator job MESSAGE`). It prints `still running: ...` (each lane with its role, agent address, and Run or Ticket) whenever that changes, then `the worker has ended` and exits 0. The worker keeps what it did with each Run in `drained.json` of its state folder after it exits, so the command prints every Run even when the worker was gone before it looked. It also ends with 0 when a new worker (another pid) has already taken the old one's place.
- `--timeout SECONDS` (a number above 0) stops the waiting after that time, prints what is still running and exits 6. The worker keeps draining; nothing is killed.
- `--no-wait` only leaves the request and returns 0.
- A second `hmu worker drain` while a drain is on changes nothing and says the worker is already draining (except that a plain one ends the wait of a `--full` drain).

Exit codes of `hmu worker drain`:

| Code | Meaning |
|---|---|
| 0 | The worker ended (or, with `--no-wait`, the request is left). |
| 2 | `--timeout` is not a number above 0. |
| 5 | No worker is running on this machine; no request was written. |
| 6 | `--timeout` ran out; the worker is still draining. |

During a drain the worker log (`worker.log`, or the terminal of a worker you started yourself) gets one line when it starts, `draining: N Runs in flight are handed over, preserved or stopped; nothing more is claimed`, one line per Run (`handed over: RUN (build shop/builder)` and so on), and one when it ends, `draining ended: N Runs handed over, preserved or stopped; the worker exits`. `hmu worker status` adds `"draining": true` and a `drain` object while a drain is on: `runs_left` (the Run lanes not yet handed over), `lanes` (role, agent address, Run or Ticket of each lane still running), and `handed_over`, `preserved` and `stopped` (each Run with its id, role and agent address). `hmu worker status --text` prints the same Runs as lines.

The Board shows what holds a draining worker. No pass runs during a drain, so the worker resends its last full machine report to the server with `draining.holds`, one hold per lane still running (a lane named `group-releases PROJECT GROUP` gives lane, project and id; an unnamed lane gives its lane and role). It sends at the drain start, whenever the set of running lanes or their names changes, and every 30 seconds while any remain, and one last report without `draining` once the lanes have settled. The Board then lists a `worker_draining` blocker naming the worker and its holds, and drops it after the last report. These reports are best effort: the worker opens its own session, each request is bounded to about 5 seconds, nothing is retried, each report carries a rising `seq` and the server keeps a report only when its `seq` is above the stored one's (so a request that reaches the server late cannot restore a hold the final report cleared), and a failing or hanging server never delays the exit or changes the drain's output. They claim, install and start nothing. A worker that is not draining never sends `draining`.

A drain is not a stop. SIGTERM and SIGINT keep their meaning: the worker stops at once and stops the process groups of its agents, and the Runs it stopped end failed. Stopping the service with launchd or systemd sends SIGTERM, and launchd kills the worker after `ExitTimeOut` (30 seconds), so it is not a way to update without losing work. Use `hmu worker drain`.

### Full drain: `--full`

```sh
hmu worker drain --full                # wait for the Runs, up to drain_timeout_minutes
hmu worker drain --full --timeout 300  # the command's own wait still gives up after 300 s (exit 6)
```

`hmu worker drain --full` first waits for the Runs in flight, but only up to the worker's own limit, `drain_timeout_minutes` in `routing.json` (minutes, an integer; default 10, 1..1440; a value outside that range is a config error). The limit is read when the worker notices the request.

During the wait the work is split by role, in one place (`shortRole` in `worker-lane-drain.ts`):

- **Short work goes on.** The review role (Ticket review, plan review and question review Runs, including the replay of a review claim made before the request) and the Queue role (Queue passes) claim as always, with plain claims, and finish their work (a lane that kept a claim from before the request replays it as a plain claim, not in recovery mode, where a new line of that role would be admitted at that moment: not blocked, not paused, no limit wait, no deploy quiet window, a free agent place; where it would not, the lane still only replays its claim and takes no fresh work; the mode is chosen when the lane makes its claim, also for a lane that began in recovery mode before the request and was still signing in): a Ticket that waits for review gets its review Run and its verdict while a build still runs, and a ready candidate is landed.
- **Long work claims nothing.** The build role (build Runs), the shape role (shape, lead, plan lead and coordinator jobs) and the chat role (chat answers) claim nothing of any kind, not even the replay of a claim made earlier, and start no agent; a kept Run of theirs is left for the next worker. The Run or answer such a lane does when the request comes runs to its end and is delivered as usual, never handed over during the wait. A long Run whose agent has not started yet when the wait begins (the answer to a claim sent just before the request, or a Run still making its checkout) starts none: it is kept for the next worker as a drain keeps it, listed as `preserved`, not waited for, and its claim is renewed as usual until the worker drains (a coordinator job too). A hold that comes while the Run is still preparing (a checkout or fetch that stalls) ends that Git command at once, so the lane is not counted as long work until the limit. A chat answer whose take returns during the wait is not run (the lane stops as a stopped one does, nothing is posted). Such a lane runs no agent, so it takes no agent place: the reviews and the Queue can use that place during the wait.
- The worker's own lanes (connection checks, intakes, issue polls, CI and main checks, group runs, deploys, the Queue's prune-only pass) start nothing new.

The wait ends in one of two ways, and then the worker drains exactly as the default drain does (see [What a drain does](#what-a-drain-does)): it claims nothing of any kind, hands over, preserves or stops every lane still in flight, and exits. The claims close the moment the wait is over: a review or Queue lane that reaches its claim then (after signing in, say) sends none, and no new lane starts, even before the worker's next look ends the wait.

- **No long lane is left** to wait for. Short work never prolongs the wait: a review or a Queue pass still running then is handed over, preserved or stopped like any other lane, and the worker exits within seconds. The log says `drain wait over: no long Run is left to wait for`.
- **The limit is reached.** No claim of any kind starts from then on, every remaining lane (long or short) is handed over, preserved or stopped, and the worker logs exactly one line, `drain limit reached: M minutes (drain_timeout_minutes) passed; N Runs still in flight are handed over, preserved or stopped and the worker exits`, and exits.

While the wait lasts, the worker log has `draining (--full): N Runs in flight; the worker waits for its long Runs up to M minutes, reviews and the Queue go on, nothing long is claimed`, `hmu worker status` shows `"draining": true`, and `hmu worker drain` lists every lane as running, the reviews and Queue passes too (`still running: build shop/builder RUN; review shop/reviewer RUN`). The command prints the limit line when the worker reaches it, and exits 0 once the worker has ended. Its `--timeout` keeps its meaning: the command stops waiting and exits 6, and the worker keeps draining. A plain `hmu worker drain` during the wait turns it into the default drain at once; a `--full` one during a drain changes nothing.

Restarting the service from `drain` (so that one command ends the old worker and starts the new one) belongs to the separate `service` request and is not done here. Today the service restarts the worker only because it restarts it after any exit.

### The format rule

A handover record has a frozen envelope: its format number, the Run id, the pid and process group of the agent's wrapper, and the process's start identity (which tells a pid that was reused from the process the record names). Every format keeps the envelope readable, so a format change never needs a drain:

- A record of the current format is adopted as above.
- A record of another format whose envelope is readable is not left alone and does not fail the Run: the worker checks the process identity, stops the agent's process group only if the pid is still that process, turns the Run into a preserved Run (a resume record is written from its folder) and resumes it in the same folder with the continue prompt.
- A record whose envelope cannot be read, or a resume record that cannot be read or is of an unknown format, signals nothing and deletes nothing: the folder becomes a carry-over (below) and the Run ends failed with a text naming the salvage folder.

### The lost claim

When the server answers that a Run is gone (its lease ran out, for example during a server outage longer than the lease, and the Run was retired, its Ticket Ready again), no end is sent: a retired Run must not deliver. An adopted agent is stopped, a preserved Run stays stopped, and the Run's folder, with every file and the result commit, becomes a carry-over. A server that cannot be reached is never a lost claim: the renewal is tried again, with no deadline, while the agent runs on.

### Saved work, carry-overs and the salvage folder

A Run whose saved work cannot continue is copied to `salvage/` beside the configured `worktrees` directory. For example, `/Volumes/disk/hitmeup` puts salvage in `/Volumes/disk/salvage`. Configure an existing directory within the mounted volume so its parent and the salvage sibling are on the same filesystem. An unset, missing, unmounted or inaccessible destination counts as a failed attempt. Existing entries in `<config>/worker/salvage/` stay available for carry-over and status, without migration or automatic removal.

The worker remembers the mount for the configured path in `<config>/worker/salvage-volume.json`. After a planned change to the mount location, stop the worker, verify that `worktrees` and its parent are on the intended volume, remove that file, and restart the worker. The next salvage operation records the new mount. Paths under `/Volumes`, `/mnt`, `/media` or `/run/media` must be on a mounted volume. Choose a path outside those directories to use the system volume intentionally.

Each entry contains `folder/` and a `note.json` with the Run ID, purpose, subject, start commit, reason and time. The worker skips sockets, FIFOs and devices. It copies ordinary files and preserves symbolic links without reading their targets. One file error still lets the worker try the other files. File copying runs asynchronously so other lanes can keep renewing their leases. The worker publishes the entry only after the complete copy and removes the original after publication. A failed copy removes its staging directory. The next pass on the volume can clear staging directories left by an interrupted process. Incomplete copies are unavailable to carry-over and status.

The worker uses this recovery path when a saved Run is gone, its folder no longer matches the resume manifest, or its resume or handover record cannot be used. A Run that cannot continue ends failed and names the salvage entry when one was saved. Carry-overs are keyed by Run purpose and subject.

The machine owner's `<config>/worker/routing.json` controls salvage.

| Setting | Default | Effect |
| --- | ---: | --- |
| `salvage_retry_minutes` | 5 | Minimum time between failed attempts and the next attempt |
| `salvage_max_attempts` | 5 | Total attempts per transfer, including the first |
| `salvage_keep_days` | 30 | Maximum age for eligible entries |
| `salvage_max_gib` | 10 | Maximum total size of saved payloads in GiB |
| `salvage_warn_entries` | 3 | Alert when a Run crosses this many successful entries in a rolling hour |
| `free_space_floor_gb` | 10 | Free space to leave on the destination volume, in GiB |

The worker persists attempt counts, retry times and alert state across restarts. When attempts run out, it retains the original folder in place, clears the local Run record, and gives the reason and folder path in the worker log and on the board. The exhausted transfer's `<config>/worker/salvage-run-<hash>.json` record tells the worktrees sweep to skip the retained original. The owner can recover or remove the folder manually. Its transfer record may remain afterward. If a coordinator claims the same question again, the worker renames any retained folder beside the question's usual folder with a `.retained-<transfer-id>` suffix, keeps it protected from the sweep, and logs the new path.

If the volume becomes unavailable after publication was recorded, the Run waits for the volume before finishing recovery. This wait uses no additional copy attempts. The worker queues board messages during an outage and retries delivery with the same message key.

Retention runs before copies and during the worktrees sweep. It removes the oldest eligible entries first and can remove an unused carry-over. It protects a copy being published and a carry-over held by a running or restarting Run. The worker checks whether the payload fits the ceiling and whether the destination has enough space above its free-space floor. If it still cannot fit after pruning, the original remains in place.

A saved Run folder has a resume record, `resume.json`: its format number, the reason, the time, the purpose and subject, the start commit, the HEAD commit of its checkout, and a manifest of the saved work, which lists the changed and untracked files with SHA-256 hashes plus the report file. For a purpose without a checkout, the manifest lists the files the Run wrote. Before saved work is used, the folder is checked against this manifest. A record of an unknown format or one that cannot be read is left as it is.

The entry is a carry-over for the next Run of the same purpose and subject on the same worker state. That Run takes it once, and the note records the Run that took it (`used_by`):

- If the start commit is the same and the folder matches its manifest, the saved folder becomes the new Run's folder. The agent starts again with a continue prompt that names the report file and the saved files. When the earlier agent had already committed and written its report, the agent is not started and the saved work is delivered as it is.
- If the base moved, the record is unreadable or of an unknown format, or the folder does not match the manifest, the Run starts from a fresh checkout. Its `carried` folder (beside the checkout) gets the saved files under `files/` and a patch of the saved changes, `saved.patch`, and the prompt names both paths. The saved folder stays in the salvage folder.

In either case the delivery belongs to the new Run, under its own end key and fence. If the Ticket already got a delivery from another Run, the carry-over is not used: it stays in the salvage folder with a note (`superseded_by`).

A copy of the saved folder is used, so the entry in the salvage folder stays whole while the Run works. If the worker dies after a Run took a carry-over but before that Run's end was kept, the next worker does not end the Run as interrupted. It renews the Run's claim and runs it again with the same carry-over; during a drain the record is left for the next worker. When the server answers that the Run is gone, the Run never delivers and the carry-over it took stays used: it is not handed back to the next Run of the Ticket. The worker records the reason (the Run is gone) in the salvage note, in its `notes`, and the saved work stays in the salvage folder. A server that cannot be reached leaves both the record and the carry-over as they are.

`hmu worker status` lists `carry_overs` (entries not yet taken) and `salvaged` (every entry, with its note) in its JSON. `hmu worker status --text` prints the same as lines of text.

Build, shape, lead, coordinator, Ticket review, plan review and question review Runs take carry-overs. The subject is the Ticket for a build, lead or Ticket review Run, the Request for a shape, plan review or question review Run, and the question for a coordinator job. A plan review and a question review of the same Request keep separate carry-overs (purposes `plan_review` and `question_review`). A Ticket review starts from the commit it checks out. A plan or question review starts from a digest of the draft or question round it reviews. For these purposes the saved work is the files the Run wrote in its scope folder: the verdict, decision or answer file and the reviewer's notes. A checkout the review only reads is left out, because the start recreates it.

## Already done, carry-over and conflicts

### A Ticket that is already done

Sometimes what a Ticket asks for is already on the head of main. The build agent then changes no file. It writes a file named `already-done` in its Run folder, beside its report. The text of that file is the evidence: the file and place in the code, a test that checks it, or the output of a test run the agent made. The evidence is at most 8000 characters.

- The Run ends as "already done". It carries the head of the base branch as the worker saw it, and the evidence. There is no snapshot, no checks and no push.
- Only a build Run may leave the marker. A marker with no evidence, with more than 8000 characters, or written by an agent that also changed files is refused, and the Run fails.
- A build that changes nothing and leaves no marker still fails.
- The Ticket goes to review. The reviewer's folder is the head of main. The reviewer reads the files and tests the evidence names, runs a test when it needs to, and judges each criterion on that commit. There is no diff and no check output for this candidate. A criterion the evidence does not satisfy is `not_met`.
- When the reviewer accepts, the Queue confirms the claim under its landing lock, against the head of main as it is then. If the head moved on since the review, the Queue's check catches it.

An agent leaves the marker only when it can prove the claim. When anything is missing, it builds the change.

### A conflict with the base

While a build Run works, the base branch can move. When the Run ends and its result does not merge with the base as it is now, the Run no longer fails. It resolves the conflict in the same Run:

1. The worker makes the conflicted merge of the current base and the result, and it becomes the agent's folder, as for a fix Run.
2. The agent runs again in that Run and resolves the conflict.
3. The worker takes the resolution as a merge commit with both parents, and only when no conflict marker is left. The checks then run on the resolved result before it is handed in.
4. The Run report says that the base moved, which paths conflicted, and how it ended.

When the resolution fails, the Run fails as it did before, with the reason that its result does not merge with the base branch.

The Queue can find a conflict too, when it lands a result that was already reviewed and the base has moved on since. In that case it starts a short rebase Run on the saved result. The agent is told only to resolve the conflict with the base, keep the saved result and add nothing else. This Run is not counted as a fix round. When it fails, or the conflict comes back, the Ticket goes on to an ordinary, counted fix.

### Carry-over and saved folders

When a Run is cut off (a drain, a lost claim, a worker that died), its work is not thrown away. It is kept in a saved folder, and the next Run of the same Ticket takes it. See [Saved work, carry-overs and the salvage folder](#saved-work-carry-overs-and-the-salvage-folder) and [Update without losing work](#update-without-losing-work).
