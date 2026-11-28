/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The profile's fences (crates/hitmeup-desktop tests/
// agent_profile_fences.rs): only its newest read counts, and an action's
// own read supersedes everything asked before it; reopening never lets an
// earlier visit's answer in; a profile of a project the person left goes,
// late answers too; after the projects are found again its devices are
// hidden until read again; a shown profile is read again on each refresh,
// so a failed read recovers in place.

import { expect, test } from "bun:test";
import { agentOfOpen } from "../src/ui/desk-agent.ts";
import { profile as profileOf, shownDevices } from "../src/ui/desk-profile.ts";
import {
  acts,
  agentView,
  builderDm,
  deviceGens,
  devicesAs,
  devicesOf,
  openDm,
  profile,
  viewAs,
  viewGens,
} from "./agent-support.ts";
import { boardsRig } from "./boards-support.ts";
import type { Rig } from "./support.ts";

function names(r: Rig): string[] | undefined {
  const v = shownDevices(r.desk);
  return v?.ok === true ? v.value.map((x) => x.name) : undefined;
}

function paused(r: Rig): boolean | undefined {
  const p = profileOf(r.desk);
  return p?.ok === true ? p.value.paused : undefined;
}

test("an action supersedes every read asked before it", () => {
  const [r] = boardsRig([builderDm()]);
  const [dm, [gv]] = profile(r, agentView("alex", false), {
    ok: true,
    value: devicesOf(["ram7", "mac"]),
  });
  // Revoke ram7 (D0); the action's read: mac only, and paused.
  r.click("revoke-D0");
  r.click("revoke-D0");
  const g = acts(r)[0]?.[1] ?? 0;
  devicesAs(r, g, { ok: true, value: devicesOf(["mac"]) });
  viewAs(r, g, { ok: true, value: agentView("alex", true) });
  // The DM's slow devices read and the profile's first view come late.
  devicesAs(r, dm, { ok: true, value: devicesOf(["ram7", "mac"]) });
  viewAs(r, gv, { ok: true, value: agentView("alex", false) });
  expect(names(r)).toEqual(["mac"]);
  expect(paused(r)).toBe(true);
});

test("an earlier visit's answer never counts", () => {
  const [r] = boardsRig([builderDm()]);
  const [, [gv1, gd1]] = profile(r, agentView("alex", false), { ok: true, value: devicesOf([]) });
  // Back to the DM and to the profile again, unanswered this time.
  r.click("Message");
  r.click("Profile");
  const asked = r.asked();
  // (The DM's own reads come first; the profile's are the last.)
  const gv2 = viewGens(asked).at(-1) ?? 0;
  const gd2 = deviceGens(asked).at(-1) ?? 0;
  expect(gv2).toBeGreaterThan(gv1);
  expect(gd2).toBeGreaterThan(gd1);
  viewAs(r, gv1, { ok: true, value: agentView("alex", true) });
  devicesAs(r, gd1, { ok: true, value: devicesOf(["old"]) });
  expect(profileOf(r.desk)).toBeUndefined();
  expect(r.find("profile-loading")).not.toBeNull();
  viewAs(r, gv2, { ok: true, value: agentView("alex", false) });
  devicesAs(r, gd2, { ok: true, value: devicesOf(["new"]) });
  expect(paused(r)).toBe(false);
  expect(names(r)).toEqual(["new"]);
});

test("a profile goes with its project and hides devices on a resync", () => {
  const [r] = boardsRig([builderDm()]);
  profile(r, agentView("alex", false), { ok: true, value: devicesOf(["ram7"]) });
  // Found again, still a member: the devices hide until read again.
  r.event({ e: "projects", projects: [["P", "shop"]] });
  expect(names(r)).toBeUndefined();
  const asked = r.asked();
  const gd = deviceGens(asked).at(-1) ?? 0;
  devicesAs(r, gd, { ok: true, value: devicesOf(["ram7"]) });
  expect(names(r)).toEqual(["ram7"]);
  // No longer a member: the profile and its pane go; late answers too.
  const gv = viewGens(asked).at(-1) ?? 0;
  r.event({ e: "projects", projects: [] });
  expect(r.desk.pane).toEqual({ pane: "for_you" });
  viewAs(r, gv, { ok: true, value: agentView("alex", false) });
  devicesAs(r, gd, { ok: true, value: devicesOf(["ram7"]) });
  expect(profileOf(r.desk)).toBeUndefined();
  expect(agentOfOpen(r.desk)).toBeUndefined();
});

test("a failed read recovers in place", () => {
  const [r] = boardsRig([builderDm()]);
  profile(r, agentView("alex", false), { ok: true, value: devicesOf([]) });
  // Asked again on a refresh; this time the view fails: the last one stays, marked not up to date.
  r.desk.refresh();
  viewAs(r, viewGens(r.asked())[0] ?? 0, { ok: false, why: "503 Service Unavailable" });
  expect(paused(r)).toBe(false);
  expect(r.desk.boards.profile?.stale).toBe("503 Service Unavailable");
  // The next refresh succeeds, the pane never left: up to date again.
  r.desk.refresh();
  viewAs(r, viewGens(r.asked())[0] ?? 0, { ok: true, value: agentView("alex", true) });
  expect(paused(r)).toBe(true);
  expect(r.desk.boards.profile?.stale).toBeUndefined();
  expect(r.desk.pane).toEqual({ pane: "profile" });
});

test("a first read that failed is asked again", () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  r.click("Profile");
  viewAs(r, viewGens(r.asked()).at(-1) ?? 0, { ok: false, why: "503 Service Unavailable" });
  expect(profileOf(r.desk)?.ok).toBe(false);
  expect(r.find("profile-why")?.textContent).toBe("503 Service Unavailable");
  r.desk.refresh();
  viewAs(r, viewGens(r.asked())[0] ?? 0, { ok: true, value: agentView("alex", false) });
  expect(paused(r)).toBe(false);
});
