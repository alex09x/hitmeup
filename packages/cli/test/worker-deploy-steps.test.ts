/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The steps of a deploy where the worker's shared clone lacks the commit: it
// landed upstream after the clone's last fetch. With the configured upstream
// the commit is fetched before the migrations check; without it the check
// cannot be made and the deploy fails.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploy } from "@hitmeup/proto";
import { Git } from "../src/runner-git.ts";
import { runSteps, type StepPlace } from "../src/worker-deploy-steps.ts";
import { git } from "./runner-support.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-deploy-steps-"));

const argv = (code: string) => [process.execPath, "-e", code];

/** The migrations check passes only in a checkout whose a.txt says "two". */
const rule = () =>
  deploy.DeployRule.parse({
    deploy: argv("0"),
    trigger: "landing",
    migrations_check: argv(
      'process.exit(require("node:fs").readFileSync("a.txt", "utf8") === "two\\n" ? 0 : 4)',
    ),
    quiet_threshold: 0,
    quiet_limit_s: 60,
    quiet_hold_last_s: 0,
  });

/** An upstream with commit one, a clone of it, then commit two pushed to the upstream only. */
function landed(d: string): { origin: string; store: string; two: string } {
  const seed = join(d, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, ["add", "--all"]);
  git(seed, ["commit", "--quiet", "-m", "first"]);
  const origin = join(d, "origin.git");
  git(d, ["clone", "--quiet", "--bare", "--", seed, origin]);
  const folder = join(d, "folder");
  git(d, ["clone", "--quiet", "--", origin, folder]);
  writeFileSync(join(seed, "a.txt"), "two\n");
  git(seed, ["commit", "--quiet", "-a", "-m", "second"]);
  git(seed, ["push", "--quiet", origin, "HEAD:main"]);
  return { origin, store: join(folder, ".git"), two: git(seed, ["rev-parse", "HEAD"]) };
}

const place = (d: string, store: string, upstream?: StepPlace["upstream"]): StepPlace => ({
  store,
  cwd: d,
  git: new Git(["PATH", "HOME"]),
  checkoutRoot: d,
  ...(upstream === undefined ? {} : { upstream }),
});

test("a commit not in the clone yet is fetched from the configured upstream before the migrations check", async () => {
  const d = tmp();
  const { origin, store, two } = landed(d);
  const vars = { commit: two, repo: "web", project: "shop" };
  const ended = await runSteps(rule(), vars, place(d, store, { url: origin, base: "main" }));
  expect(ended.outcome).toBe("deployed");
  expect(ended.steps.map((s) => [s.step, s.outcome])).toEqual([
    ["migrations_check", "ok"],
    ["deploy", "ok"],
    ["liveness_check", "skipped"],
  ]);
});

test("without an upstream the missing commit fails the migrations check and the deploy command does not run", async () => {
  const d = tmp();
  const { store, two } = landed(d);
  const vars = { commit: two, repo: "web", project: "shop" };
  const ended = await runSteps(rule(), vars, place(d, store));
  expect(ended.outcome).toBe("failed");
  expect(ended.steps.map((s) => s.step)).toEqual(["migrations_check", "rollback"]);
  expect(ended.steps[0]?.log).toContain(`no checkout of commit ${two} could be made`);
});
