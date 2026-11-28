/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A team with no checks runs no command on the machine, so it needs no
// trusted local template; a team with checks still must match one exactly.

import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { eligible, type Grant, type RoleGrant } from "../src/worker-install.ts";
import { Policy } from "../src/worker-policy.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hmu-nochecks-")));
const policy = Policy.parse({
  recipes: { build: { family: "anthropic", source: "/x/build.json", address: "p/builder" } },
  trust: { folders: [root] },
  templates: { ts: { checks: [["bun", "test"]], timeout_s: 600 } },
});

function grant(profile: string, checks: string[][]): [Grant, RoleGrant] {
  const r: RoleGrant = {
    role: "build",
    recipe: "build",
    agent: "builder",
    agent_id: "A1",
    device_id: "D1",
    family: "anthropic",
  };
  const sha256 = work.profileDigest(profile, 1, "work", checks, 600);
  const g: Grant = {
    project: "notes",
    project_id: "P1",
    group: "dev",
    repo: { name: "work", url: root, base: "main" },
    profile: { name: profile, repo: "work", rev: 1, sha256, checks, timeout_s: 600 },
    roles: [r],
  };
  return [g, r];
}

test("a team with no checks needs no local template", () => {
  const [g, r] = grant("none", []);
  expect(() => eligible(policy, g, r)).not.toThrow();
});

test("a team with checks still needs the owner's trusted template, check for check", () => {
  const [ok, r] = grant("ts", [["bun", "test"]]);
  expect(() => eligible(policy, ok, r)).not.toThrow();
  const [unknown] = grant("other", [["bun", "test"]]);
  expect(() => eligible(policy, unknown, r)).toThrow("No trusted local check template");
  const [changed] = grant("ts", [["rm", "-rf", "/"]]);
  expect(() => eligible(policy, changed, r)).toThrow("differs from the independently trusted");
  // A digest that does not match the profile is refused before anything else.
  const [g] = grant("none", []);
  g.profile.sha256 = "0".repeat(64);
  expect(() => eligible(policy, g, r)).toThrow("does not match its own digest");
});
