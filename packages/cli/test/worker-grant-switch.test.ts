/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A grant the server changed rewrites the installed role file on the next
// pass, with no adopt; a Coordinator with unfinished work waits; a file edited
// by hand under an unchanged grant is still refused.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type InstallSlot,
  install,
  installedSlots,
  Profile,
  policyPath,
  WAITING,
} from "../src/worker-install.ts";
import { loadPolicy } from "../src/worker-policy.ts";
import { loadMachine } from "../src/worker-state.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { setup, step, team, web } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

type Json = Record<string, unknown>;

/** A ready team on template `web`, and the trusted template `web-2` beside it. */
async function ready(): Promise<{ h: Harness; origin: string }> {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, false);
  await step(h);
  const file = join(h.dir, "checks-2.json");
  writeFileSync(
    file,
    JSON.stringify({ checks: [["/usr/bin/true"], ["/usr/bin/true"]], timeout_s: 600 }),
  );
  await ok(h, ["worker", "trust", "template", "web-2", "--file", file]);
  await ok(h, ["worker", "report"]);
  return { h, origin };
}

/** The owner's save in the web UI: the team moves to template `web-2`. */
async function moveTeam(h: Harness, origin: string, template = "web-2"): Promise<Json> {
  const machine = JSON.parse(readFileSync(join(h.configDir(), "worker/machine.json"), "utf8"));
  return web(h, "PUT", "/v1/projects/shop/worker-team", {
    worker_id: machine.worker_id,
    group: "dev",
    repo: { name: "web", url: origin, base: "main" },
    template,
    adopt: {},
    rebind_template: true,
  });
}

/** A trusted local template `name` with these checks. */
async function trust(h: Harness, name: string, checks: string[][]): Promise<void> {
  const file = join(h.dir, `checks-${name}.json`);
  writeFileSync(file, JSON.stringify({ checks, timeout_s: 600 }));
  await ok(h, ["worker", "trust", "template", name, "--file", file]);
  await ok(h, ["worker", "report"]);
}

const slotOf = (h: Harness, role: string) =>
  installedSlots(h.configDir()).find((s) => s.role.role === role) as InstallSlot;

const profilesOf = (path: string) =>
  Object.keys((JSON.parse(readFileSync(path, "utf8")) as { profiles: Json }).profiles).sort();

test("template web to web-2 switches the role files on the next pass, the old file kept beside", async () => {
  const { h, origin } = await ready();
  const build = policyPath(h.configDir(), slotOf(h, "build"));
  const shape = policyPath(h.configDir(), slotOf(h, "shape"));
  expect(profilesOf(shape)).toEqual(["web"]);
  await moveTeam(h, origin);
  await step(h);
  // The Coordinator takes only the new template; the builder keeps the old one for planned work.
  expect(profilesOf(shape)).toEqual(["web-2"]);
  expect(profilesOf(build)).toEqual(["web", "web-2"]);
  expect(readdirSync(dirname(shape)).filter((n) => n.includes(".replaced-")).length).toBe(1);
  expect(slotOf(h, "shape").grant.profile.name).toBe("web-2");
});

test("a Coordinator with unfinished work waits for it, then switches", async () => {
  const { h, origin } = await ready();
  const prior = slotOf(h, "shape");
  const team2 = await moveTeam(h, origin);
  const profile = Profile.parse(team2.profile);
  const next: InstallSlot = { ...prior, grant: { ...prior.grant, profile } };
  const dir = join(
    h.configDir(),
    "worker-state/shop/shape",
    prior.role.agent_id,
    prior.role.device_id,
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claim.json"), JSON.stringify({ key: "before-post" }));
  const m = loadMachine(h.configDir()) as NonNullable<ReturnType<typeof loadMachine>>;
  const p = loadPolicy(h.configDir());
  const path = policyPath(h.configDir(), prior);
  expect(() => install(h.configDir(), m, p, next)).toThrow(WAITING);
  expect(profilesOf(path)).toEqual(["web"]);
  // The worker's pass installs the other roles, leaves this one out and says what it waits for.
  const out = await ok(h, ["worker", "run", "--once"]);
  expect(out).toContain(`unavailable: ${WAITING}`);
  expect(out).not.toContain("takes no new work");
  expect(profilesOf(path)).toEqual(["web"]);
  expect(slotOf(h, "shape").grant.profile.name).toBe("web");
  expect(slotOf(h, "build").grant.profile.name).toBe("web-2");
  rmSync(join(dir, "claim.json"));
  await step(h);
  expect(profilesOf(path)).toEqual(["web-2"]);
  expect(slotOf(h, "shape").grant.profile.name).toBe("web-2");
});

test("a Coordinator whose agent changes with the template still waits for the old journals", async () => {
  const { h, origin } = await ready();
  const prior = slotOf(h, "shape");
  const profile = Profile.parse((await moveTeam(h, origin)).profile);
  const next: InstallSlot = {
    ...prior,
    role: { ...prior.role, agent_id: `${prior.role.agent_id}-new` },
    grant: { ...prior.grant, profile },
  };
  const dir = join(
    h.configDir(),
    "worker-state/shop/shape",
    prior.role.agent_id,
    prior.role.device_id,
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claim.json"), JSON.stringify({ key: "before-post" }));
  const m = loadMachine(h.configDir()) as NonNullable<ReturnType<typeof loadMachine>>;
  const p = loadPolicy(h.configDir());
  expect(() => install(h.configDir(), m, p, next)).toThrow(WAITING);
  expect(profilesOf(policyPath(h.configDir(), prior))).toEqual(["web"]);
  // Once the old work ended, the role with its new agent is installed in a file of its own.
  rmSync(join(dir, "claim.json"));
  install(h.configDir(), m, p, next);
  expect(profilesOf(policyPath(h.configDir(), next))).toEqual(["web-2"]);
  expect(profilesOf(policyPath(h.configDir(), prior))).toEqual(["web"]);
});

test("a hand-edited file under an unchanged grant is still refused", async () => {
  const { h } = await ready();
  const path = policyPath(h.configDir(), slotOf(h, "build"));
  const edited = JSON.parse(readFileSync(path, "utf8")) as Json;
  edited.note_by_hand = true;
  writeFileSync(path, JSON.stringify(edited, null, 2));
  const before = readFileSync(path, "utf8");
  const out = await ok(h, ["worker", "run", "--once"]);
  expect(out).toContain("differs from the recipe");
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(readdirSync(dirname(path)).filter((n) => n.includes(".replaced-")).length).toBe(0);
});

const BINDING = ["agent_id", "repos", "repo", "url", "base", "profiles", "state_dir"];

/** The role file as an older recipe shape wrote it: one field the current code adds is absent. */
function oldShape(path: string): string {
  const v = JSON.parse(readFileSync(path, "utf8")) as Json;
  const field = Object.keys(v).find((k) => !BINDING.includes(k)) as string;
  delete v[field];
  writeFileSync(path, JSON.stringify(v, null, 2));
  return field;
}

test("a file in the old recipe shape under an unchanged grant is rewritten, not refused", async () => {
  const { h } = await ready();
  const path = policyPath(h.configDir(), slotOf(h, "build"));
  const whole = readFileSync(path, "utf8");
  const field = oldShape(path);
  expect(Object.keys(JSON.parse(readFileSync(path, "utf8")) as Json)).not.toContain(field);
  const out = await ok(h, ["worker", "run", "--once"]);
  expect(out).not.toContain("differs from the recipe");
  expect(readFileSync(path, "utf8")).toBe(whole);
});

test("old shape plus another binding is still refused under an unchanged grant", async () => {
  const { h } = await ready();
  const path = policyPath(h.configDir(), slotOf(h, "build"));
  oldShape(path);
  const v = JSON.parse(readFileSync(path, "utf8")) as { repos: Record<string, Json> } & Json;
  const name = Object.keys(v.repos)[0] as string;
  (v.repos[name] as Json).base = "other-branch";
  writeFileSync(path, JSON.stringify(v, null, 2));
  const before = readFileSync(path, "utf8");
  expect(await ok(h, ["worker", "run", "--once"])).toContain("differs from the recipe");
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("old shape with another agent_id or state_dir is still refused", async () => {
  const { h } = await ready();
  const path = policyPath(h.configDir(), slotOf(h, "build"));
  const whole = readFileSync(path, "utf8");
  for (const key of ["agent_id", "state_dir"]) {
    writeFileSync(path, whole);
    oldShape(path);
    const v = JSON.parse(readFileSync(path, "utf8")) as Json;
    v[key] = `${String(v[key])}-other`;
    writeFileSync(path, JSON.stringify(v, null, 2));
    const before = readFileSync(path, "utf8");
    expect(await ok(h, ["worker", "run", "--once"])).toContain("differs from the recipe");
    expect(readFileSync(path, "utf8")).toBe(before);
  }
});

test("template none to rust switches the role files on the next pass without adopt", async () => {
  const { h, origin } = await ready();
  await trust(h, "none", []);
  await trust(h, "rust", [["/usr/bin/true"]]);
  await moveTeam(h, origin, "none");
  await step(h);
  const shape = policyPath(h.configDir(), slotOf(h, "shape"));
  const build = policyPath(h.configDir(), slotOf(h, "build"));
  expect(profilesOf(shape)).toEqual(["none"]);
  await moveTeam(h, origin, "rust");
  await step(h);
  expect(profilesOf(shape)).toEqual(["rust"]);
  expect(profilesOf(build)).toEqual(["none", "rust", "web"]);
  expect(readdirSync(dirname(shape)).filter((n) => n.includes(".replaced-")).length).toBe(2);
  expect(slotOf(h, "shape").grant.profile.name).toBe("rust");
});
