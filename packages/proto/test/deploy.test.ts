/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { deploy, settings } from "../src/index.ts";

const full = {
  deploy: ["prog", "ship", "{commit}"],
  trigger: "schedule",
  schedule_minutes: 15,
  repo: "main-repo",
  migrations_check: ["prog", "check"],
  healthcheck: ["prog", "ping"],
  rollback: ["prog", "back", "{commit}"],
  quiet_threshold: 2,
  quiet_limit_s: 600,
  quiet_hold_last_s: 120,
};
const bad = (patch: Record<string, unknown>) =>
  deploy.DeployRule.safeParse({ ...full, ...patch }).success;

test("a full valid rule is accepted", () => {
  expect(deploy.DeployRule.parse(full)).toEqual(full as never);
});

test("defaults: threshold 0, a limit, no hold", () => {
  const r = deploy.DeployRule.parse({ deploy: ["prog"], trigger: "landing" });
  expect(r.quiet_threshold).toBe(0);
  expect(r.quiet_limit_s).toBe(600);
  expect(r.quiet_hold_last_s).toBe(0);
});

test("refusals", () => {
  expect(bad({ deploy: [] })).toBe(false);
  expect(bad({ deploy: [""] })).toBe(false);
  expect(bad({ deploy: ["prog", ""] })).toBe(false);
  expect(bad({ trigger: "schedule", schedule_minutes: undefined })).toBe(false);
  expect(bad({ trigger: "landing" })).toBe(false); // schedule_minutes only for schedule
  expect(bad({ quiet_threshold: -1 })).toBe(false);
  expect(bad({ quiet_threshold: 65 })).toBe(false);
  expect(bad({ quiet_hold_last_s: 601 })).toBe(false);
  expect(bad({ trigger: "hourly" })).toBe(false);
  expect(bad({ extra: 1 })).toBe(false);
});

test("deploy_rule is a setting, off by default", () => {
  expect(settings.defaults().deploy_rule).toBeNull();
  expect(settings.check("deploy_rule", full).ok).toBe(true);
  expect(settings.check("deploy_rule", { ...full, deploy: [] }).ok).toBe(false);
});
