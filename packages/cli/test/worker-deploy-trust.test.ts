/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The machine owner's approval of a deploy rule: an approved rule is
// recognised, a rule with any argv element changed is not, an unapproved rule
// runs no command, and the policy file keeps a digest and nothing else.

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploy } from "@hitmeup/proto";
import { runDeployStep } from "../src/worker-deploy-exec.ts";
import {
  approveDeploy,
  approvedDeploy,
  deployDigest,
  forgetDeploy,
  whenApproved,
} from "../src/worker-deploy-trust.ts";
import { loadPolicy, updatePolicy } from "../src/worker-policy.ts";
import { stateDir } from "../src/worker-state.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-deploy-trust-"));
const vars = { commit: "c0ffee", repo: "web", project: "shop" };

const rule = (patch: Record<string, unknown> = {}) =>
  deploy.DeployRule.parse({
    deploy: ["prog", "ship", "--to", "{project}"],
    trigger: "landing",
    migrations_check: ["prog", "migrate", "--dry-run"],
    healthcheck: ["prog", "alive"],
    rollback: ["prog", "undo", "{commit}"],
    ...patch,
  });

const fresh = () => loadPolicy(tmp()).trust;

test("an approved rule is recognised, also after the policy is saved and read again", async () => {
  const config = tmp();
  expect(approvedDeploy(loadPolicy(config).trust, "shop", rule())).toBe(false);
  const digest = await updatePolicy(config, (p) => approveDeploy(p.trust, "shop", rule()));
  expect(digest).toBe(deployDigest(rule()));
  const back = loadPolicy(config).trust;
  expect(approvedDeploy(back, "shop", rule())).toBe(true);
  // Project names do not differ by case; another project is not approved by it.
  expect(approvedDeploy(back, "Shop", rule())).toBe(true);
  expect(approvedDeploy(back, "other", rule())).toBe(false);
  // What the rule says besides its commands is not what was approved.
  expect(
    approvedDeploy(
      back,
      "shop",
      rule({ trigger: "schedule", schedule_minutes: 5, quiet_limit_s: 9 }),
    ),
  ).toBe(true);
  await updatePolicy(config, (p) => forgetDeploy(p.trust, "shop"));
  expect(approvedDeploy(loadPolicy(config).trust, "shop", rule())).toBe(false);
});

test("a rule with any changed argv element is not approved", () => {
  const t = fresh();
  approveDeploy(t, "shop", rule());
  const changed: Record<string, unknown>[] = [
    { deploy: ["prog", "ship", "--to", "{repo}"] },
    { deploy: ["prog2", "ship", "--to", "{project}"] },
    { deploy: ["prog", "ship", "--to", "{project}", "extra"] },
    { deploy: ["prog", "ship", "--to"] },
    { migrations_check: ["prog", "migrate", "--dry-run", "x"] },
    { migrations_check: undefined },
    { healthcheck: ["prog", "alive "] },
    { healthcheck: undefined },
    { rollback: ["prog", "undo", "{commit}", "--force"] },
    { rollback: undefined },
    // The same argv under another step is another set.
    { healthcheck: ["prog", "undo", "{commit}"], rollback: ["prog", "alive"] },
  ];
  for (const patch of changed) {
    expect(approvedDeploy(t, "shop", rule(patch))).toBe(false);
  }
  expect(approvedDeploy(t, "shop", rule())).toBe(true);
});

test("an unapproved or changed rule runs no command; an approved one runs", async () => {
  const d = tmp();
  const mark = join(d, "ran");
  const script = join(d, "touch.js");
  writeFileSync(script, `require("node:fs").writeFileSync(process.argv[2], "x");`);
  const touching = rule({ deploy: [process.execPath, script, mark] });
  const run = () => runDeployStep(touching.deploy, vars, { cwd: d });
  const t = fresh();

  const never = await whenApproved(t, "shop", touching, run);
  expect(never.ran).toBe(false);
  expect(never.ran === false && never.reason).toContain("not approved");
  expect(existsSync(mark)).toBe(false);

  approveDeploy(t, "shop", touching);
  const changed = rule({ deploy: [process.execPath, script, `${mark}2`] });
  const stale = await whenApproved(t, "shop", changed, () =>
    runDeployStep(changed.deploy, vars, { cwd: d }),
  );
  expect(stale.ran).toBe(false);
  expect(stale.ran === false && stale.reason).toContain("changed since it was approved");
  expect(stale.ran === false && stale.reason).toContain("hmu worker trust deploy shop");
  expect(existsSync(`${mark}2`)).toBe(false);
  expect(existsSync(mark)).toBe(false);

  const done = await whenApproved(t, "shop", touching, run);
  expect(done.ran).toBe(true);
  expect(done.ran && done.value.outcome).toBe("ok");
  expect(existsSync(mark)).toBe(true);
});

test("the policy file keeps the digest and no argument, placeholder or other value of the rule", async () => {
  const config = tmp();
  const secret = "s3cr3t-token-value";
  const r = rule({
    deploy: ["prog", "ship", `--token=${secret}`, "{commit}"],
    rollback: ["prog", "undo", secret],
    quiet_limit_s: 86399,
    repo: "web-repo-name",
  });
  await updatePolicy(config, (p) => approveDeploy(p.trust, "shop", r));
  const text = readFileSync(join(stateDir(config), "policy.json"), "utf8");
  expect(JSON.parse(text).trust.deploy).toEqual({ shop: deployDigest(r) });
  for (const leaked of [secret, "prog", "ship", "{commit}", "web-repo-name", "86399", "landing"]) {
    expect(text).not.toContain(leaked);
  }
});
