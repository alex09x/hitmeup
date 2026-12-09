/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's installed roles: one entry for each role in installed.json,
// and a role with a journal does not stop the pass when its grant changed.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InstallSlot } from "../src/worker-install.ts";
import { sameWork } from "../src/worker-slot-compare.ts";
import { sayLost } from "../src/worker-slot-lost.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { read, setup, step, team } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Json = Record<string, unknown>;

const installedOf = (h: Harness) =>
  JSON.parse(read(h, "worker/installed.json").toString()) as {
    grant: Json & { project_id: string; repo: Json };
    role: Json & { role: string; agent_id: string; device_id: string };
  }[];

test("grant changed twice, role has a journal", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, false);
  await step(h);
  // The grant changes twice: the file holds the role as an older grant had
  // it, and the pass installs the current one.
  for (const landing of ["old-1", "old-2"]) {
    const all = installedOf(h);
    const i = all.findIndex((s) => s.role.role === "build");
    all[i] = {
      ...all[i],
      grant: { ...all[i]?.grant, repo: { ...all[i]?.grant.repo, landing } },
    } as never;
    writeFileSync(join(h.configDir(), "worker/installed.json"), JSON.stringify(all));
    await step(h);
  }
  const build = installedOf(h).filter((s) => s.role.role === "build");
  expect(build.length).toBe(1);
  expect(build[0]?.grant.repo.landing ?? null).toBe(null);
  const role = build[0]?.role as { agent_id: string; device_id: string };
  // The role now has unsettled work.
  const dir = join(h.configDir(), "worker-state/shop/build", role.agent_id, role.device_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claim.json"), JSON.stringify({ key: "before-post" }));
  await step(h);
  const all = installedOf(h);
  const mine = all.filter(
    (s) => s.role.agent_id === role.agent_id && s.role.device_id === role.device_id,
  );
  expect(mine.length).toBe(1);
  expect(all.length).toBe(5);
  // The file holds several entries equal to the current grant: one stays.
  const i = all.findIndex((s) => s.role.role === "build");
  const copies = [...all.slice(0, i + 1), all[i], all[i], ...all.slice(i + 1)];
  writeFileSync(join(h.configDir(), "worker/installed.json"), JSON.stringify(copies));
  await step(h);
  const after = installedOf(h);
  expect(
    after.filter((s) => s.role.agent_id === role.agent_id && s.role.device_id === role.device_id)
      .length,
  ).toBe(1);
  expect(after.length).toBe(5);
});

/** The Queue has unsettled work (claim.json) while its stored grant differs in `repo`. */
async function queueWithClaim(repo: Json): Promise<void> {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, false);
  await step(h);
  const all = installedOf(h);
  const i = all.findIndex((s) => s.role.role === "queue");
  const role = all[i]?.role as { agent_id: string; device_id: string };
  const dir = join(h.configDir(), "worker-state/shop/queue", role.agent_id, role.device_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claim.json"), JSON.stringify({ key: "before-post" }));
  all[i] = {
    ...all[i],
    grant: { ...all[i]?.grant, repo: { ...all[i]?.grant.repo, ...repo } },
  } as never;
  writeFileSync(join(h.configDir(), "worker/installed.json"), JSON.stringify(all));
  // The pass does not throw: the worker keeps working.
  await step(h);
  const mine = installedOf(h).filter((s) => s.role.role === "queue");
  expect(mine.length).toBe(1);
  for (const k of Object.keys(repo)) expect(mine[0]?.grant.repo[k] ?? null).toBe(null);
}

test("Queue with claim.json, only issues intake changes: the worker keeps working", async () => {
  await queueWithClaim({ issues_intake: true });
});

test("Queue with claim.json, only github, folder or landing changes: the worker keeps working", async () => {
  await queueWithClaim({ github: "acme/web", folder: "/tmp/old", landing: "pr" });
});

test("Queue with claim.json, repository URL changes: one line, other roles work", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, false);
  await step(h);
  const all = installedOf(h);
  const i = all.findIndex((s) => s.role.role === "queue");
  const role = all[i]?.role as { agent_id: string; device_id: string };
  const dir = join(h.configDir(), "worker-state/shop/queue", role.agent_id, role.device_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claim.json"), JSON.stringify({ key: "before-post" }));
  // The stored grant has another repository URL than the current one.
  all[i] = {
    ...all[i],
    grant: {
      ...all[i]?.grant,
      repo: { ...all[i]?.grant.repo, url: "https://example.test/old.git" },
    },
  } as never;
  writeFileSync(join(h.configDir(), "worker/installed.json"), JSON.stringify(all));
  const out = await ok(h, ["worker", "run", "--once"]);
  expect(out.split("\n").filter((l) => l.includes("takes no new work")).length).toBe(1);
  // The Queue's journal is untouched, and the other roles are still installed.
  expect(existsSync(join(dir, "claim.json"))).toBe(true);
  const after = installedOf(h);
  expect(after.length).toBe(all.length);
  expect(after.filter((s) => s.role.role !== "queue").length).toBe(all.length - 1);
});

test("Queue with claim.json, device changed: the new Queue job waits, other roles work", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, false);
  await step(h);
  const all = installedOf(h);
  const i = all.findIndex((s) => s.role.role === "queue");
  const role = all[i]?.role as { agent_id: string; device_id: string };
  // The stored Queue ran on another device and has unsettled work there.
  const dir = join(h.configDir(), "worker-state/shop/queue", role.agent_id, "old-device");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claim.json"), JSON.stringify({ key: "before-post" }));
  all[i] = { ...all[i], role: { ...all[i]?.role, device_id: "old-device" } } as never;
  writeFileSync(join(h.configDir(), "worker/installed.json"), JSON.stringify(all));
  const out = await ok(h, ["worker", "run", "--once"]);
  expect(out.split("\n").filter((l) => l.includes("takes no new work")).length).toBe(1);
  expect(existsSync(join(dir, "claim.json"))).toBe(true);
  // The new Queue job was not installed; the old entry and the other roles stay.
  const after = installedOf(h);
  const queues = after.filter((s) => s.role.role === "queue");
  expect(queues.length).toBe(1);
  expect(queues[0]?.role.device_id).toBe("old-device");
  expect(after.length).toBe(all.length);
});

test("a role said lost is not said again for the same cause", () => {
  const said = new Map<string, string>();
  const lines: string[] = [];
  const s = {
    grant: { project: "shop", project_id: "p1", repo: { url: "u" } },
    role: { role: "queue", agent: "lander", agent_id: "a1", device_id: "d1" },
  } as unknown as InstallSlot;
  sayLost(said, [s], (l) => lines.push(l));
  sayLost(said, [s], (l) => lines.push(l));
  expect(lines.length).toBe(1);
  sayLost(said, [], (l) => lines.push(l));
  sayLost(said, [s], (l) => lines.push(l));
  expect(lines.length).toBe(2);
});

test("sameWork sets the repo link fields aside and nothing else", () => {
  const slot = {
    grant: {
      project: "shop",
      project_id: "p1",
      group: "dev",
      repo: { name: "web", url: "u", base: "main" },
      profile: "web",
      roles: [],
    },
    role: {
      role: "queue",
      recipe: "r",
      agent: "lander",
      agent_id: "a1",
      device_id: "d1",
      family: "f",
    },
  } as unknown as InstallSlot;
  const variant = (grant: Json, role: Json = {}) =>
    ({
      grant: { ...slot.grant, ...grant },
      role: { ...slot.role, ...role },
    }) as unknown as InstallSlot;
  const repo = (r: Json) => variant({ repo: { ...slot.grant.repo, ...r } });
  for (const r of [{ issues_intake: true }, { github: "x/y" }, { folder: "/f" }, { landing: "pr" }])
    expect(sameWork(slot, repo(r))).toBe(true);
  for (const r of [{ url: "other" }, { base: "dev" }, { name: "api" }])
    expect(sameWork(slot, repo(r))).toBe(false);
  expect(sameWork(slot, variant({ profile: "cli" }))).toBe(false);
  for (const r of [{ agent: "x" }, { agent_id: "x" }, { device_id: "x" }])
    expect(sameWork(slot, variant({}, r))).toBe(false);
});
