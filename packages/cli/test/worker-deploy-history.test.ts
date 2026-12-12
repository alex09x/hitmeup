/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rollout guard of the limit history: a deploy command that deletes or
// overwrites the worker's limits-history.json (and the stand deploy step of
// `hmu pace-verify`) leaves every earlier sample in place.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { standDeploy } from "../src/pace-verify-stand.ts";
import { HISTORY_FILE, history, save } from "../src/route-quota.ts";
import { type Stand, stand } from "./worker-deploy-support.ts";

setDefaultTimeout(120_000);

const NOW = Date.parse("2026-12-10T12:00:00Z");
const H = 3600 * 1000;
const week = (left: number, at: number) => ({
  weekly_left: left,
  resets_at: NOW / 1000 + 86400,
  at,
});

/** Several samples per provider, as a worker that ran for a day has. */
function accumulate(config: string): void {
  for (let i = 0; i < 5; i++) {
    save(config, "claude", week(0.9 - i * 0.05, NOW - (10 - i) * H));
    save(config, "codex", week(0.8 - i * 0.02, NOW - (10 - i) * H + 1));
  }
}

const left = (config: string, tool: string) => history(config, tool).map((s) => s.weekly_left);
const file = (config: string) => join(config, "worker", HISTORY_FILE);

/** A deploy command (argv) that runs `js` in the test process's own executable. */
const node = (js: string) => [process.execPath, "-e", js];
const remove = (config: string) =>
  node(`require("node:fs").rmSync(${JSON.stringify(file(config))}, { force: true })`);
const garbage = (config: string) =>
  node(`require("node:fs").writeFileSync(${JSON.stringify(file(config))}, "\\u0000 not json {")`);
const keep = (config: string) =>
  node(`require("node:fs").readFileSync(${JSON.stringify(file(config))}, "utf8")`);

async function rollout(s: Stand, deploy: string[]) {
  await s.rule({ deploy });
  await s.approve();
  await s.ci(s.sha, "green");
  return s.lane();
}

test("c4: a deploy command that deletes limits-history.json leaves every earlier sample", async () => {
  const s = await stand();
  accumulate(s.config);
  const claude = left(s.config, "claude");
  const codex = left(s.config, "codex");
  expect(claude).toHaveLength(5);
  const r = await rollout(s, remove(s.config));
  expect(r.n).toBe(1);
  // The deploy itself is no worse for it.
  expect((await s.journal())[0]?.state).toBe("deployed");
  expect(left(s.config, "claude")).toEqual(claude);
  expect(left(s.config, "codex")).toEqual(codex);
  expect(r.said.some((l) => l.includes("limit history: 10 samples"))).toBe(true);
});

test("c4: a deploy command that overwrites it with garbage leaves every earlier sample", async () => {
  const s = await stand();
  accumulate(s.config);
  const claude = left(s.config, "claude");
  const r = await rollout(s, garbage(s.config));
  expect((await s.journal())[0]?.state).toBe("deployed");
  expect(left(s.config, "claude")).toEqual(claude);
  expect(history(s.config, "codex")).toHaveLength(5);
  expect(readFileSync(`${file(s.config)}.bad`, "utf8")).toContain("not json");
  expect(r.said.some((l) => l.includes("limit history"))).toBe(true);
});

test("c4: a deploy that leaves the history alone adds nothing and says nothing", async () => {
  const s = await stand();
  accumulate(s.config);
  const before = readFileSync(file(s.config), "utf8");
  const r = await rollout(s, keep(s.config));
  expect(readFileSync(file(s.config), "utf8")).toBe(before);
  expect(r.said.some((l) => l.includes("limit history"))).toBe(false);
});

test("c4: a deploy that fails after deleting the file still gets its history back, and still fails", async () => {
  const s = await stand();
  accumulate(s.config);
  const claude = left(s.config, "claude");
  const r = await rollout(
    s,
    node(`require("node:fs").rmSync(${JSON.stringify(file(s.config))}); process.exit(5)`),
  );
  expect((await s.journal())[0]?.state).not.toBe("deployed");
  expect(left(s.config, "claude")).toEqual(claude);
  expect(r.said.some((l) => l.includes("limit history"))).toBe(true);
});

/** The stand deploy step of `hmu pace-verify` with deploy command `deploy`. */
async function standStep(s: Stand, deploy: string[]): Promise<{ err: string }> {
  await s.rule({ deploy });
  await s.approve();
  const errs: string[] = [];
  const step = await standDeploy({ ...s.env, err: (t: string) => errs.push(t) }, "shop");
  await step();
  return { err: errs.join("") };
}

test("c5: the stand deploy step restores the samples a deploy command removed", async () => {
  const s = await stand();
  accumulate(s.config);
  const claude = left(s.config, "claude");
  const { err } = await standStep(s, remove(s.env.configDir));
  expect(existsSync(file(s.config))).toBe(true);
  expect(left(s.config, "claude")).toEqual(claude);
  expect(history(s.config, "codex")).toHaveLength(5);
  expect(err).toContain("limit history: 10 samples");
});

test("c5: a stand deploy that leaves the history alone neither adds nor duplicates samples", async () => {
  const s = await stand();
  accumulate(s.config);
  const before = readFileSync(file(s.config), "utf8");
  const { err } = await standStep(s, keep(s.env.configDir));
  expect(readFileSync(file(s.config), "utf8")).toBe(before);
  expect(history(s.config, "claude")).toHaveLength(5);
  expect(err).toBe("");
});
