/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the deploy lane's tests share: project shop with its repository `web`
// (a bare remote made in the test folder, linked to a made-up GitHub name), an
// enrolled machine, a deploy rule whose every command is one harmless script run
// by the test process's own executable, and the calls a test makes as the owner
// and as the machine. The script appends one line per step to a log file, and
// fails a step when a marker file for it exists.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client, deploys } from "@hitmeup/client";
import { Stop } from "../src/host-stop.ts";
import type { Env } from "../src/index.ts";
import { login, machine } from "../src/worker-auth.ts";
import { type DeployOptions, runDeploys } from "../src/worker-deploy.ts";
import { Lanes } from "../src/worker-schedule.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { shopRepo } from "./runner-support.ts";
import { ANY_OS, web } from "./worker-team-support.ts";

export type Json = Record<string, unknown>;

const SCRIPT = `const fs = require("node:fs");
const [log, step, commit] = process.argv.slice(2);
const here = fs.existsSync("README.md") ? "files" : "empty";
fs.appendFileSync(log, [step, commit, process.env.HMU_DEPLOY_COMMIT, process.env.HMU_DEPLOY_REPO, process.env.HMU_DEPLOY_PROJECT, here, process.cwd()].join(" ") + "\\n");
if (fs.existsSync(log + ".fail." + step)) {
  console.error(step + " broke");
  process.exit(3);
}
console.log(step + " done");
`;

/** The quiet window and the rest of a rule a test changes. */
export type RuleOptions = Partial<{
  quiet_threshold: number;
  quiet_limit_s: number;
  quiet_hold_last_s: number;
  migrations: boolean;
  liveness: boolean;
  rollback: boolean;
  /** The deploy command (argv) instead of the harmless script. */
  deploy: string[];
}>;

export interface Stand {
  h: Harness;
  config: string;
  env: Env;
  /** The machine's own client. */
  client: Client;
  /** The head of the remote's `main`. */
  sha: string;
  /** The steps the fake commands ran, one line each: step, commit, env commit, repo, project, files, folder. */
  ran: () => string[][];
  /** Make step `step` fail from now on (`undefined`: stop failing). */
  fail: (step: string, on?: boolean) => void;
  /** Set the project's rule, with the commands made from the script. */
  rule: (o?: RuleOptions) => Promise<Json>;
  /** Approve the rule on this machine. */
  approve: () => Promise<void>;
  /** The CI watcher's report of the base branch. */
  ci: (head: string, state: "green" | "red") => Promise<void>;
  /** The journal, newest first. */
  journal: () => Promise<deploys.Deploy[]>;
  /** The "Fix the deploy" Requests of the board. */
  fixes: () => Promise<Json[]>;
  /** One run of the deploy lane: how many deploys were held, and what it said. */
  lane: (
    lanes?: Lanes,
    stop?: Stop,
    opts?: DeployOptions,
  ) => Promise<{ n: number; said: string[]; lanes: Lanes }>;
}

/** A stand: the project, the machine, the remote, the fake commands. */
export async function stand(): Promise<Stand> {
  const h = await Harness.start();
  h.vars = { ...h.vars, ...ANY_OS };
  // Nothing here runs an agent or a check; both name the test process's own executable.
  await shopRepo(h, process.execPath, [[process.execPath, "--version"]]);
  await ok(h, ["worker", "enroll", "--name", "box"]);
  await web(h, "PUT", "/v1/projects/shop/repos/web/link", {
    github: "https://github.com/acme/shop",
  });
  const origin = join(h.dir, "origin.git");
  const sha = Bun.spawnSync(["git", "--git-dir", origin, "rev-parse", "HEAD"])
    .stdout.toString()
    .trim();
  const script = join(h.dir, "step.js");
  const log = join(h.dir, "steps.log");
  writeFileSync(script, SCRIPT);
  const env = h.env(h.vars);
  const [client] = await login(machine(env));
  const cmd = (step: string) => [process.execPath, script, log, step, "{commit}"];
  const s: Stand = {
    h,
    config: h.configDir(),
    env,
    client,
    sha,
    ran: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((l) => l !== "")
            .map((l) => l.split(" "))
        : [],
    fail: (step, on = true) => {
      const marker = `${log}.fail.${step}`;
      if (on) writeFileSync(marker, "");
      else Bun.spawnSync(["rm", "-f", marker]);
    },
    rule: async (o = {}) => {
      const rule: Json = {
        deploy: o.deploy ?? cmd("deploy"),
        trigger: "landing",
        quiet_threshold: o.quiet_threshold ?? 0,
        quiet_limit_s: o.quiet_limit_s ?? 600,
        quiet_hold_last_s: o.quiet_hold_last_s ?? 0,
      };
      if (o.migrations !== false) rule.migrations_check = cmd("migrations");
      if (o.liveness !== false) rule.healthcheck = cmd("liveness");
      if (o.rollback !== false) rule.rollback = cmd("rollback");
      await web(h, "PUT", "/v1/projects/shop/settings/deploy_rule", { value: rule });
      return rule;
    },
    approve: async () => {
      await ok(h, ["worker", "trust", "deploy", "shop", "--yes"]);
    },
    ci: async (head, state) => {
      await client.call("POST", "/v1/worker/projects/shop/repos/web/ci/base", {
        body: {
          branch: "main",
          state,
          head_sha: head,
          ...(state === "red"
            ? {
                run_url: "https://github.com/acme/shop/actions/runs/9",
                excerpt: "FAIL: expected 1",
              }
            : {}),
        },
      });
    },
    journal: () => journalOf(h),
    fixes: async () =>
      (((await web(h, "GET", "/v1/projects/shop/requests")).items as Json[]) ?? []).filter(
        (r) => r.title === "Fix the deploy",
      ),
    lane: async (lanes = new Lanes(), stop = new Stop(false), opts = {}) => {
      const said: string[] = [];
      const n = await runDeploys(client, s.config, stop, (l) => said.push(l), lanes, {
        pollMs: 10,
        ...opts,
      });
      return { n, said, lanes };
    },
  };
  return s;
}

/** The journal as the owner reads it on the web. */
async function journalOf(h: Harness): Promise<deploys.Deploy[]> {
  return (await web(h, "GET", "/v1/projects/shop/deploys")).items as unknown as deploys.Deploy[];
}

/** A lane that counts as an agent Run until `release` is called. */
export function agentRun(lanes: Lanes, name = "other/build"): () => void {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  lanes.spawn(`${name}\u00000`, "*", () => gate);
  return release;
}

/** A clock a test moves: `sleep` moves it, and each sleep is seen by `seen`. */
export function fakeClock(seen: (elapsedMs: number) => void = () => {}) {
  let t = 1_000_000;
  const start = t;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      seen(t - start);
      t += ms;
      // A moment of real time, so a lane that ended during this look has left the set.
      await Bun.sleep(1);
    },
  };
}

/** Wait until `cond` holds. */
export async function until(
  what: string,
  cond: () => boolean | Promise<boolean>,
  ms = 8000,
): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await Bun.sleep(10);
  }
}
