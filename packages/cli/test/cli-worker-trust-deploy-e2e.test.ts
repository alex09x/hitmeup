/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker trust deploy PROJECT`: the rule is read from the project's
// settings, each argv is shown, `yes` (or --yes) approves it on this machine,
// and the policy file keeps the digest of the argv set and nothing else.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deploy } from "@hitmeup/proto";
import { EXIT_OK } from "../src/index.ts";
import { session } from "../src/io.ts";
import { approvedDeploy, deployDigest } from "../src/worker-deploy-trust.ts";
import { loadPolicy } from "../src/worker-policy.ts";
import { stateDir } from "../src/worker-state.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

const SECRET = "hunter2-token-value";

const body = (patch: Record<string, unknown> = {}) => ({
  deploy: ["prog", "ship", `--token=${SECRET}`, "{commit}"],
  trigger: "landing",
  healthcheck: ["prog", "alive", "{project}"],
  rollback: ["prog", "undo"],
  ...patch,
});

async function setRule(h: Harness, rule: unknown): Promise<void> {
  await session(h.env()).client.call("PUT", "/v1/projects/shop/settings/deploy_rule", {
    body: { value: rule },
  });
}

const trust = (h: Harness) => loadPolicy(h.configDir()).trust;
const policyText = (h: Harness) =>
  readFileSync(join(stateDir(h.configDir()), "policy.json"), "utf8");

test("trust deploy shows each argv, asks, and keeps only the digest", async () => {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  await ok(h, ["project", "new", "shop"]);

  // A project without a rule has nothing to approve.
  expect(await h.run(["worker", "trust", "deploy", "shop", "--yes"])).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("no deploy rule");
  expect(Object.keys(trust(h).deploy)).toEqual([]);

  await setRule(h, body());
  const rule = deploy.DeployRule.parse(body());

  // Anything but `yes` writes nothing.
  const asked: string[] = [];
  h.answer = (q) => {
    asked.push(q);
    return "no";
  };
  expect(await h.run(["worker", "trust", "deploy", "shop"])).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("Not approved");
  const shown = h.out.take();
  expect(asked).toHaveLength(1);
  for (const part of [
    "deploy:",
    "liveness check:",
    "rollback:",
    "ship",
    `--token=${SECRET}`,
    "{commit}",
  ]) {
    expect(shown).toContain(part);
  }
  expect(approvedDeploy(trust(h), "shop", rule)).toBe(false);

  // `yes` approves; the file holds the digest of the argv set only.
  h.answer = () => "yes";
  expect(await h.run(["worker", "trust", "deploy", "shop"])).toBe(EXIT_OK);
  expect(h.out.take()).toContain(deployDigest(rule));
  expect(trust(h).deploy).toEqual({ shop: deployDigest(rule) });
  expect(approvedDeploy(trust(h), "shop", rule)).toBe(true);
  const text = policyText(h);
  expect(JSON.parse(text).trust.deploy).toEqual({ shop: deployDigest(rule) });
  for (const leaked of [SECRET, "ship", "prog", "alive", "{commit}", "landing"]) {
    expect(text).not.toContain(leaked);
  }

  // Approved already: no question, nothing changes.
  h.answer = () => {
    throw new Error("must not ask again");
  };
  expect(await h.run(["worker", "trust", "deploy", "shop"])).toBe(EXIT_OK);
  expect(h.out.take()).toContain("already approved");

  // The rule changed on the server: not approved until it is approved again, with --yes.
  await setRule(h, body({ rollback: ["prog", "undo", "--hard"] }));
  const changed = deploy.DeployRule.parse(body({ rollback: ["prog", "undo", "--hard"] }));
  expect(approvedDeploy(trust(h), "shop", changed)).toBe(false);
  expect(await h.run(["worker", "trust", "deploy", "shop", "--yes"])).toBe(EXIT_OK);
  expect(approvedDeploy(trust(h), "shop", changed)).toBe(true);
  expect(approvedDeploy(trust(h), "shop", rule)).toBe(false);
  expect(policyText(h)).not.toContain(SECRET);
});
