/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Saving a project's team settings that name no recipes keeps each role's
// recipe; it never falls back to the machine's default (the web form no
// longer has recipe fields).

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalJson } from "@hitmeup/proto";
import { testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";
import { project, setup, teamMachine } from "./worker.ts";

const PATH = "/v1/projects/alpha/worker-team";

test("a save with no recipes keeps the role's recipe, not the machine's default", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  await project(s, owner, "alpha");
  const [id, token] = await teamMachine(s, owner, 41);
  // The machine also reports a second build recipe besides the default one.
  const checks = [["mitts", "test"]];
  const digest = createHash("sha256")
    .update(canonicalJson({ checks, timeout_s: 600 }))
    .digest("hex");
  const recipes = ["shape", "build", "review", "queue", "chat"].map((role) => ({
    role,
    recipe: role,
    family: "gpt",
    tool: "codex",
    model: "gpt-6",
  }));
  recipes.push({
    role: "build",
    recipe: "claude-builds",
    family: "claude",
    tool: "claude",
    model: "sonnet",
  });
  const report = { recipes, templates: [{ name: "rust", checks, timeout_s: 600, digest }] };
  expect(
    (await call(s, "PUT", "/v1/worker/report", token, { ...report, slot: 1, active: null })).status,
  ).toBe(204);
  const build = (x: Json) => ((x.roles as Json[]).find((r) => r.role === "build") ?? {}) as Json;
  const first = await ok(
    call(s, "PUT", PATH, owner, { ...setup(id), overrides: { build: "claude-builds" } }),
  );
  expect(build(first).recipe).toBe("claude-builds");
  // Saved again from the form, which sends no recipes: the same recipe and the same device.
  const again = await ok(call(s, "PUT", PATH, owner, { ...setup(id), group: "dev" }));
  expect(build(again).recipe).toBe("claude-builds");
  expect(build(again).device_id).toBe(build(first).device_id);
});

test("the team view gives the reason on a role the machine reported unavailable, and on no other", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const pid = await project(s, owner, "alpha");
  const [id, token] = await teamMachine(s, owner, 43);
  const checks = [["mitts", "test"]];
  const digest = createHash("sha256")
    .update(canonicalJson({ checks, timeout_s: 600 }))
    .digest("hex");
  const recipes = ["shape", "build", "review", "queue", "chat"].map((role) => ({
    role,
    recipe: role,
    family: "gpt",
    tool: "codex",
    model: "gpt-6",
  }));
  const report = { recipes, templates: [{ name: "rust", checks, timeout_s: 600, digest }] };
  const put = async (extra: Json) =>
    (
      await call(s, "PUT", "/v1/worker/report", token, {
        ...report,
        slot: 1,
        active: null,
        ...extra,
      })
    ).status;
  expect(await put({})).toBe(204);
  await ok(call(s, "PUT", PATH, owner, setup(id)));
  const roles = async () => (await ok(call(s, "GET", PATH, owner))).roles as Json[];
  expect((await roles()).some((r) => "unavailable" in r)).toBe(false);
  const why = "Existing policy differs from the recipe";
  expect(await put({ unavailable: [{ project_id: pid, repo: "main", role: "build", why }] })).toBe(
    204,
  );
  const after = await roles();
  expect(after.find((r) => r.role === "build")?.unavailable).toBe(why);
  expect(after.filter((r) => r.role !== "build").some((r) => "unavailable" in r)).toBe(false);
  // Another repo's entry is not this team's.
  expect(await put({ unavailable: [{ project_id: pid, repo: "other", role: "build", why }] })).toBe(
    204,
  );
  expect((await roles()).some((r) => "unavailable" in r)).toBe(false);
});

test("the team view carries the machine's missing settings for an admin, and omits them otherwise and when none is missing", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  await project(s, owner, "alpha");
  const [id, token] = await teamMachine(s, owner, 44);
  const checks = [["mitts", "test"]];
  const digest = createHash("sha256")
    .update(canonicalJson({ checks, timeout_s: 600 }))
    .digest("hex");
  const recipes = ["shape", "build", "review", "queue", "chat"].map((role) => ({
    role,
    recipe: role,
    family: "gpt",
    tool: "codex",
    model: "gpt-6",
  }));
  const report = { recipes, templates: [{ name: "rust", checks, timeout_s: 600, digest }] };
  const put = async (extra: Json) =>
    (
      await call(s, "PUT", "/v1/worker/report", token, {
        ...report,
        slot: 1,
        active: null,
        ...extra,
      })
    ).status;
  const missing = [
    {
      key: "end_of_run",
      effect: "Copies of finished Runs are not cleaned up.",
      example: 'end_of_run = "cleanup-tool {run}"',
    },
  ];
  expect(await put({})).toBe(204);
  await ok(call(s, "PUT", PATH, owner, setup(id)));
  const view = async () => await ok(call(s, "GET", PATH, owner));
  expect("missing" in (await view())).toBe(false);
  expect(await put({ missing })).toBe(204);
  expect((await view()).missing).toEqual(missing);
  // A reader of the project does not see the machine's diagnostics.
  const [other] = login(s, "reader");
  const seen = await call(s, "GET", PATH, other);
  if (seen.status === 200) expect("missing" in ((await seen.json()) as Json)).toBe(false);
  expect(await put({ missing: [] })).toBe(204);
  expect("missing" in (await view())).toBe(false);
});

test("a team set up with no template has no checks; a later save keeps the team's own", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  await project(s, owner, "alpha");
  const [id] = await teamMachine(s, owner, 42);
  const { template: _t, ...noTemplate } = setup(id);
  const first = await ok(call(s, "PUT", PATH, owner, noTemplate));
  expect((first.profile as Json).name).toBe("none");
  expect((first.profile as Json).checks).toEqual([]);
  // With the machine's template, then saved again with none: the template's checks stay.
  const withChecks = await ok(call(s, "PUT", PATH, owner, { ...setup(id), rebind_template: true }));
  expect((withChecks.profile as Json).name).toBe("rust");
  const again = await ok(call(s, "PUT", PATH, owner, noTemplate));
  expect((again.profile as Json).name).toBe("rust");
  expect((again.profile as Json).checks).toEqual([["mitts", "test"]]);
});
