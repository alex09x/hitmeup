/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The grammar of `hmu worker` (crates/hmu/src/cli_worker.rs).

import type { Command } from "commander";
import type { Env } from "./env.ts";
import type { Context } from "./program.ts";
import * as w from "./worker-cmd.ts";
import { workerTrustDeploy } from "./worker-deploy-cmd.ts";
import { workerDrain } from "./worker-drain-cmd.ts";
import { workerPrune } from "./worker-prune.ts";
import { workerServiceCommands } from "./worker-service.ts";
import { workerWorkspaceCommands } from "./worker-workspaces-cmd.ts";

const many = (v: string, all: string[] = []) => [...all, v];

/** Add `hmu worker` to `root`. */
export function workerCommands(root: Command, env: Env, context: () => Context): void {
  const worker = root
    .command("worker")
    .description(
      "this machine as an account's worker: it runs the roles of the teams it is granted",
    );
  worker
    .command("enroll")
    .description("enroll once with the current login; a retry keeps the same key")
    .requiredOption("--name <name>", "the machine's name")
    .action((o: { name: string }) => w.workerEnroll(env, o.name));
  worker
    .command("status")
    .description(
      "the machine's public identity, local recipe names (never secrets), carry-overs and salvaged folders",
    )
    .option("--text", "lines of text instead of JSON")
    .action((o: { text?: boolean }) => w.workerStatus(env, o.text === true));
  worker
    .command("import")
    .description("import a local role policy, without reading or copying provider credentials")
    .requiredOption("--role <role>", "shape, build, review, queue or chat")
    .option("--from <project/agent>", "the enrolled local agent whose policy it is")
    .option("--file <file>", "a policy file")
    .option("--name <name>", "a named recipe for this role; without it the default")
    .requiredOption("--tool <tool>", "the provider label")
    .requiredOption("--model <model>", "the model label")
    .requiredOption("--family <family>", "the model family")
    .action((o: w.ImportOptions) => w.workerImport(env, o));
  worker
    .command("adopt <project>")
    .description("provision or adopt this worker's team in a project, as the person signed in")
    .requiredOption("--repo <repo>", "the repository")
    .requiredOption("--template <template>", "the trusted check template")
    .requiredOption("--group <group>", "the team's group")
    .option("--adopt <role=agent>", "an existing principal by name (repeatable)", many, [])
    .option("--recipe <role=name>", "an imported named recipe (repeatable)", many, [])
    .option("--override <role>", "replace an authorized role binding (repeatable)", many, [])
    .option("--rebind-template", "move this team to the named check template")
    .action(
      (
        project: string,
        o: {
          repo: string;
          template: string;
          group: string;
          adopt: string[];
          recipe: string[];
          override: string[];
          rebindTemplate?: boolean;
        },
      ) =>
        w.workerAdopt(env, project, {
          repo: o.repo,
          template: o.template,
          group: o.group,
          adopt: o.adopt,
          recipe: o.recipe,
          overrides: o.override,
          rebindTemplate: o.rebindTemplate === true,
        }),
    );
  const trust = worker
    .command("trust")
    .description(
      "trust a repository folder, a Git host namespace, a check template, a catalog agent's command, or a project's deploy commands",
    );
  trust.command("folder <path>").action((path: string) => w.workerTrustFolder(env, path));
  trust
    .command("namespace <host> <namespace>")
    .action((host: string, ns: string) => w.workerTrustNamespace(env, host, ns));
  trust
    .command("template <name>")
    .requiredOption("--file <file>", "the template: checks and timeout_s")
    .action((name: string, o: { file: string }) => w.workerTrustTemplate(env, name, o.file));
  trust
    .command("agent <name>")
    .description(
      "allow the exact command of the catalog agent NAME on this machine, after it is shown",
    )
    .option("--yes", "allow it without asking")
    .action((name: string, o: { yes?: boolean }) => w.workerTrustAgent(env, name, o.yes === true));
  trust
    .command("deploy <project>")
    .description(
      "approve the commands of the project's deploy rule on this machine, after they are shown",
    )
    .option("--yes", "approve them without asking")
    .action((project: string, o: { yes?: boolean }) =>
      workerTrustDeploy(env, project, o.yes === true),
    );
  worker
    .command("check <name>")
    .description("start the catalog agent NAME over ACP in an empty folder and show what it offers")
    .action((name: string) => w.workerCheck(env, name));
  worker
    .command("teams")
    .description("the server's team grants and local eligibility")
    .action(() => w.workerTeams(env));
  worker
    .command("report")
    .description("publish local capabilities with exactly one slot")
    .action(() => w.workerReport(env));
  worker
    .command("run")
    .description("serve the granted roles, side by side; --once makes one pass")
    .option("--once", "one scheduling pass, then its lanes to their end")
    .option("--delegated", "legacy option: linked execution waits for the machine owner's consent")
    .action((o: { once?: boolean; delegated?: boolean }) =>
      w.workerRun(env, o.once === true, o.delegated === true),
    );
  worker
    .command("drain")
    .description(
      "claim nothing more, hand over or preserve every Run in flight and stop the Queue's passes, then the worker exits at once; one line per Run (exit 5: no worker running; 6: --timeout)",
    )
    .option("--no-wait", "only leave the request and return")
    .option("--timeout <seconds>", "give up waiting after this long; the worker keeps draining")
    .option(
      "--full",
      "first wait for the Runs in flight, up to the worker's drain_timeout_minutes, while reviews and the Queue go on; then hand over the rest",
    )
    .action((o: { wait: boolean; timeout?: string; full?: boolean }) =>
      workerDrain(env, { wait: o.wait, timeout: o.timeout, full: o.full === true }),
    );
  worker
    .command("prune")
    .description(
      "delete the Run branches of closed Requests, in the Queue role of each project on this machine; --project P (the global option) names one",
    )
    .action(() => workerPrune(env, context().project));
  workerServiceCommands(worker, env);
  workerWorkspaceCommands(worker, env);
}
