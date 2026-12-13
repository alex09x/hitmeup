/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The work settings over HTTP: global defaults (`/v1/settings`), a
// project's effective values with their source (`/v1/projects/{p}/settings`)
// and the fix rounds route that reads and writes the escalation override.

import { expect, test } from "bun:test";
import { settings } from "@hitmeup/proto";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const ESC = "review_failures_before_escalation";

const globals = (t: Team, who: string) => ok(call(t.srv, "GET", "/v1/settings", who));
const setGlobal = (t: Team, who: string, key: string, value: unknown) =>
  call(t.srv, "PUT", `/v1/settings/${key}`, who, { value });
const resetGlobal = (t: Team, who: string, key: string) =>
  call(t.srv, "DELETE", `/v1/settings/${key}`, who);

const rows = (t: Team, who: string, p = "shop") =>
  ok(call(t.srv, "GET", `/v1/projects/${p}/settings`, who));
const setOwn = (t: Team, who: string, key: string, value: unknown, p = "shop") =>
  call(t.srv, "PUT", `/v1/projects/${p}/settings/${key}`, who, { value });
const resetOwn = (t: Team, who: string, key: string, p = "shop") =>
  call(t.srv, "DELETE", `/v1/projects/${p}/settings/${key}`, who);

const row = (v: Json, key: string) => (v.items ?? []).find((r) => r.key === key);

test("a project without overrides reports every documented default from the global layer", async () => {
  const t = await team();
  const v = await rows(t, t.bob);
  expect(v.may_edit).toBe(false);
  expect((v.items ?? []).map((r) => [r.key, r.value, r.source])).toEqual([
    ["github_poll_interval_s", 7200, "global"],
    ["ci_watch_interval_s", 300, "global"],
    ["grouping", true, "global"],
    ["group_max_issues", 6, "global"],
    ["ticket_test_scope", "affected", "global"],
    ["group_full_test", true, "global"],
    [ESC, 3, "global"],
    ["groups_need_approval", false, "global"],
    ["run_limit_planner_s", 3600, "global"],
    ["run_limit_builder_s", 3600, "global"],
    ["run_limit_reviewer_s", 3600, "global"],
    ["run_limit_grouper_s", 3600, "global"],
    ["run_limit_release_s", 3600, "global"],
    ["release_after_group_merge", false, "global"],
    ["release_rules_keys", [], "global"],
    ["chain_rules", [], "global"],
    ["chain_depth_max", 5, "global"],
    ["plan_approval", "auto", "global"],
    ["plan_review_rounds", 3, "global"],
    ["agent_tool_hints", "", "global"],
    ["deploy_rule", null, "global"],
    ["main_check", null, "global"],
    ["lead_rounds_max", 2, "global"],
    ["max_review_rounds", 3, "global"],
    ["group_reopens_max", 3, "global"],
    ["lead_model", "", "global"],
    ["queue_batch_max", 4, "global"],
    ["release_train_hours", 6, "global"],
    ["release_train_groups", 4, "global"],
  ]);
  expect((await rows(t, t.alex)).may_edit).toBe(true);
  const g = await globals(t, t.bob);
  expect(g.may_edit).toBe(false);
  expect((g.items ?? []).map((r) => r.key)).toEqual(settings.KEYS);
  expect((await globals(t, t.alex)).may_edit).toBe(true);
});

test("a global change reaches inheriting projects and leaves overriding ones", async () => {
  const t = await team();
  // bob's own project, beside alex's shop.
  await ok(call(t.srv, "POST", "/v1/projects", t.bob, { name: "lab" }));
  await ok(setOwn(t, t.alex, "github_poll_interval_s", 600));
  const g = await ok(setGlobal(t, t.alex, "github_poll_interval_s", 3600));
  expect(row(g, "github_poll_interval_s")).toEqual({
    key: "github_poll_interval_s",
    value: 3600,
    default: 7200,
    set: true,
  });
  expect(row(await rows(t, t.bob, "lab"), "github_poll_interval_s")).toEqual({
    key: "github_poll_interval_s",
    value: 3600,
    source: "global",
    global: 3600,
  });
  expect(row(await rows(t, t.alex), "github_poll_interval_s")).toEqual({
    key: "github_poll_interval_s",
    value: 600,
    source: "project",
    global: 3600,
  });
  const back = await ok(resetGlobal(t, t.alex, "github_poll_interval_s"));
  expect(row(back, "github_poll_interval_s")).toMatchObject({ value: 7200, set: false });
  expect(row(await rows(t, t.bob, "lab"), "github_poll_interval_s")?.value).toBe(7200);
});

test("an override has the project as its source; a reset returns the row to the global value", async () => {
  const t = await team();
  const set = await ok(setOwn(t, t.alex, "groups_need_approval", true));
  expect(row(set, "groups_need_approval")).toMatchObject({ value: true, source: "project" });
  await ok(setGlobal(t, t.alex, "groups_need_approval", false));
  const reset = await ok(resetOwn(t, t.alex, "groups_need_approval"));
  expect(row(reset, "groups_need_approval")).toEqual({
    key: "groups_need_approval",
    value: false,
    source: "global",
    global: false,
  });
});

test("agent_tool_hints: a project value overrides the global one, a long one is refused", async () => {
  const t = await team();
  await ok(call(t.srv, "POST", "/v1/projects", t.bob, { name: "lab" }));
  await ok(setGlobal(t, t.alex, "agent_tool_hints", "Use the shared build host."));
  await ok(setOwn(t, t.alex, "agent_tool_hints", "Build in /srv/a."));
  expect(row(await rows(t, t.alex), "agent_tool_hints")).toEqual({
    key: "agent_tool_hints",
    value: "Build in /srv/a.",
    source: "project",
    global: "Use the shared build host.",
  });
  expect(row(await rows(t, t.bob, "lab"), "agent_tool_hints")).toMatchObject({
    value: "Use the shared build host.",
    source: "global",
  });
  const long = "x".repeat(settings.AGENT_TOOL_HINTS_MAX + 1);
  await expectError(await setOwn(t, t.alex, "agent_tool_hints", long), 400, "request.invalid");
  await expectError(await setGlobal(t, t.alex, "agent_tool_hints", long), 400, "request.invalid");
  await ok(setOwn(t, t.alex, "agent_tool_hints", "x".repeat(settings.AGENT_TOOL_HINTS_MAX)));
});

test("deploy_rule: off by default, a valid rule round-trips, an invalid one is refused", async () => {
  const t = await team();
  expect(row(await rows(t, t.alex), "deploy_rule")).toMatchObject({
    value: null,
    source: "global",
  });
  const rule = {
    deploy: ["prog", "--commit", "{commit}"],
    trigger: "schedule",
    schedule_minutes: 30,
    healthcheck: ["prog", "ping"],
    quiet_threshold: 1,
    quiet_limit_s: 300,
    quiet_hold_last_s: 60,
  };
  const set = await ok(setOwn(t, t.alex, "deploy_rule", rule));
  expect(row(set, "deploy_rule")).toMatchObject({ value: rule, source: "project" });
  expect(row(await rows(t, t.alex), "deploy_rule")?.value).toEqual(rule);
  await expectError(
    await setOwn(t, t.alex, "deploy_rule", {
      ...rule,
      trigger: "schedule",
      schedule_minutes: undefined,
    }),
    400,
    "request.invalid",
  );
  await expectError(
    await setOwn(t, t.alex, "deploy_rule", { ...rule, deploy: [] }),
    400,
    "request.invalid",
  );
  const back = await ok(resetOwn(t, t.alex, "deploy_rule"));
  expect(row(back, "deploy_rule")).toMatchObject({ value: null, source: "global" });
});

test("main_check: off by default, a valid check round-trips, an invalid one is refused", async () => {
  const t = await team();
  expect(row(await rows(t, t.alex), "main_check")).toMatchObject({ value: null, source: "global" });
  const check = {
    argv: ["prog", "check", "--full"],
    profile: "check",
    min_interval_minutes: 30,
    timeout_s: 1200,
    also_with_github: true,
    repo: "web",
  };
  const set = await ok(setOwn(t, t.alex, "main_check", check));
  expect(row(set, "main_check")).toMatchObject({ value: check, source: "project" });
  expect(row(await rows(t, t.alex), "main_check")?.value).toEqual(check);
  for (const bad of [
    { ...check, argv: [] },
    { ...check, min_interval_minutes: 0 },
    { ...check, min_interval_minutes: 10_081 },
    { ...check, timeout_s: 0 },
    { ...check, timeout_s: 86_401 },
    { ...check, unknown: true },
  ]) {
    await expectError(await setOwn(t, t.alex, "main_check", bad), 400, "request.invalid");
  }
  await expectError(
    await setGlobal(t, t.alex, "main_check", { ...check, argv: [] }),
    400,
    "request.invalid",
  );
  const back = await ok(resetOwn(t, t.alex, "main_check"));
  expect(row(back, "main_check")).toMatchObject({ value: null, source: "global" });
});

test("wrong types and values out of range are invalid requests", async () => {
  const t = await team();
  for (const [key, value] of [
    ["group_max_issues", 0],
    ["group_max_issues", 51],
    ["group_max_issues", "5"],
    ["grouping", 1],
    ["ticket_test_scope", "most"],
    [ESC, 11],
    ["max_review_rounds", 0],
    ["max_review_rounds", 11],
    ["max_review_rounds", 2.5],
    ["max_review_rounds", "3"],
    ["group_reopens_max", 0],
    ["group_reopens_max", 11],
    ["group_reopens_max", 2.5],
    ["run_limit_reviewer_s", 0.5],
    ["run_limit_reviewer_s", null],
  ] as const) {
    await expectError(await setOwn(t, t.alex, key, value), 400, "request.invalid");
    await expectError(await setGlobal(t, t.alex, key, value), 400, "request.invalid");
  }
  const noValue = await call(t.srv, "PUT", "/v1/projects/shop/settings/grouping", t.alex, {});
  await expectError(noValue, 400, "request.invalid");
  const extra = { value: true, other: 1 };
  const strict = await call(t.srv, "PUT", "/v1/settings/grouping", t.alex, extra);
  await expectError(strict, 400, "request.invalid");
  await expectError(await setOwn(t, t.alex, "colour", "red"), 404, "address.not_found");
  await expectError(await resetGlobal(t, t.alex, "colour"), 404, "address.not_found");
  expect((await rows(t, t.alex)).items?.every((r) => r.source === "global")).toBe(true);
  expect((await globals(t, t.alex)).items?.every((r) => r.set === false)).toBe(true);
});

test("max_review_rounds accepts both project bounds and resets to the default", async () => {
  const t = await team();
  for (const value of [1, 10]) {
    expect(
      row(await ok(setOwn(t, t.alex, "max_review_rounds", value)), "max_review_rounds"),
    ).toMatchObject({ value, source: "project" });
  }
  expect(
    row(await ok(resetOwn(t, t.alex, "max_review_rounds")), "max_review_rounds"),
  ).toMatchObject({ value: 3, source: "global" });
});

test("group_reopens_max: 3 by default, a project value from 1 to 10 round-trips", async () => {
  const t = await team();
  expect(row(await rows(t, t.alex), "group_reopens_max")).toEqual({
    key: "group_reopens_max",
    value: 3,
    source: "global",
    global: 3,
  });
  for (const v of [1, 10]) {
    const set = await ok(setOwn(t, t.alex, "group_reopens_max", v));
    expect(row(set, "group_reopens_max")).toMatchObject({ value: v, source: "project" });
  }
  const g = await ok(setGlobal(t, t.alex, "group_reopens_max", 4));
  expect(row(g, "group_reopens_max")).toEqual({
    key: "group_reopens_max",
    value: 4,
    default: 3,
    set: true,
  });
  const back = await ok(resetOwn(t, t.alex, "group_reopens_max"));
  expect(row(back, "group_reopens_max")).toMatchObject({ value: 4, source: "global" });
});

test("only the server's owner writes globals; only project owners and admins write overrides", async () => {
  const t = await team();
  await expectError(await setGlobal(t, t.bob, "grouping", false), 403, "scope.forbidden");
  await ok(setGlobal(t, t.alex, "grouping", false));
  await expectError(await resetGlobal(t, t.bob, "grouping"), 403, "scope.forbidden");
  await expectError(await setOwn(t, t.bob, "grouping", true), 403, "scope.forbidden");
  await ok(setOwn(t, t.alex, "grouping", true));
  await expectError(await resetOwn(t, t.bob, "grouping"), 403, "scope.forbidden");
  // An admin of the project may, as its owner.
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/carol", t.alex, { role: "admin" }));
  await ok(resetOwn(t, t.carol, "grouping"));
  expect(row(await rows(t, t.bob), "grouping")).toMatchObject({ value: false, source: "global" });
  // A non-member does not see the project at all.
  await ok(call(t.srv, "POST", "/v1/projects", t.dave, { name: "lab" }));
  await expectError(await setOwn(t, t.alex, "grouping", true, "lab"), 404, "address.not_found");
});

test("the fix rounds route reads and writes the escalation override", async () => {
  const t = await team();
  const fixRounds = (who: string) => ok(call(t.srv, "GET", "/v1/projects/shop/fix-rounds", who));
  const put = (who: string, n: number) =>
    call(t.srv, "PUT", "/v1/projects/shop/fix-rounds", who, { max_fix_rounds: n });
  expect(await fixRounds(t.bob)).toEqual({ max_fix_rounds: 2, default: 2, max: 9 });
  expect(await ok(put(t.alex, 4))).toEqual({ max_fix_rounds: 4, default: 2, max: 9 });
  expect(row(await rows(t, t.bob), ESC)).toEqual({
    key: ESC,
    value: 5,
    source: "project",
    global: 3,
  });
  expect((await put(t.bob, 3)).ok).toBe(false);
  expect((await put(t.alex, 10)).ok).toBe(false);
  expect((await put(t.alex, -1)).ok).toBe(false);
  await ok(setOwn(t, t.alex, ESC, 2));
  expect((await fixRounds(t.bob)).max_fix_rounds).toBe(1);
  // Every value GET reports is one PUT takes back, at both ends of the range.
  for (const esc of [1, 7, 10]) {
    await ok(setOwn(t, t.alex, ESC, esc));
    const shown = (await fixRounds(t.bob)) as { max_fix_rounds: number; max: number };
    expect(shown.max_fix_rounds).toBe(esc - 1);
    expect(shown.max_fix_rounds).toBeLessThanOrEqual(shown.max);
    expect((await ok(put(t.alex, shown.max_fix_rounds))).max_fix_rounds).toBe(esc - 1);
    expect(row(await rows(t, t.bob), ESC)).toMatchObject({ value: esc, source: "project" });
  }
  await ok(resetOwn(t, t.alex, ESC));
  await ok(setGlobal(t, t.alex, ESC, 6));
  expect(await fixRounds(t.bob)).toEqual({ max_fix_rounds: 5, default: 5, max: 9 });
});
