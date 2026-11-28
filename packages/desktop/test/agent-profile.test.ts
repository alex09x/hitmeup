/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent's profile on the desk without a display (crates/hitmeup-desktop
// tests/agent_profile.rs): opened from the DM's panel, it asks the agent and
// its devices; anyone may message it; its owner or a project admin (whom the
// server shows the devices) pauses or resumes it and revokes a device, asked
// once, then done; it says how the agent runs, last known after a failed
// read or a reconnect until read again.

import { expect, test } from "bun:test";
import { mayAct, profile as profileOf, profileRuns } from "../src/ui/desk-profile.ts";
import {
  acts,
  agentView,
  builderDm,
  devicesOf,
  profile,
  viewAs,
  viewGens,
} from "./agent-support.ts";
import { boardsRig } from "./boards-support.ts";

const only = (a: ReturnType<typeof acts>) => a.map(([x]) => x);

test("a member sees the profile and messages the agent", () => {
  const [r] = boardsRig([builderDm()]);
  const denied = "Only the agent's owner or a project admin sees its devices.";
  profile(r, agentView("bob", false), { ok: false, why: denied });
  const p = profileOf(r.desk);
  expect(p?.ok === true && p.value.line).toBe(
    "Builds for shop · owned by bob · member since 2 Nov",
  );
  expect(mayAct(r.desk)).toBe(false);
  expect(r.find("Pause")).toBeNull();
  expect(r.find("profile-devices-why")?.textContent).toBe(denied);
  // Message: back to the DM with it.
  r.click("Message");
  const pane = r.desk.pane;
  expect(pane.pane === "chat" && pane.row.key[1]).toBe("dm:D5");
});

test("its owner pauses it and revokes a device asked once", () => {
  const [r] = boardsRig([builderDm()]);
  profile(r, agentView("alex", false), { ok: true, value: devicesOf(["ram7", "mac"]) });
  expect(mayAct(r.desk)).toBe(true);
  r.click("Pause");
  const asked = acts(r);
  expect(only(asked)).toEqual([{ act: "pause" }]);
  // Its view comes again (the action's own read), paused: Resume now.
  viewAs(r, asked[0]?.[1] ?? 0, { ok: true, value: agentView("alex", true) });
  expect(r.find("profile-paused")).not.toBeNull();
  r.click("Resume");
  expect(only(acts(r))).toEqual([{ act: "resume" }]);
  // Revoke asks first; Keep takes it back; asked again and confirmed, it is done.
  r.click("revoke-D0");
  expect(acts(r)).toEqual([]);
  expect(r.desk.boards.profile?.confirm).toBe("D0");
  expect(r.find("revoke-D0")?.textContent).toBe("Revoke now");
  r.click("cancel-revoke");
  expect(r.desk.boards.profile?.confirm).toBeUndefined();
  r.click("revoke-D0");
  r.click("revoke-D0");
  expect(only(acts(r))).toEqual([{ act: "revoke", device: "D0" }]);
});

test("a project admin acts as the owner does", () => {
  const [r] = boardsRig([builderDm()]);
  // bob owns it; the server shows alex its devices: alex is an admin.
  profile(r, agentView("bob", false), { ok: true, value: devicesOf(["ram7"]) });
  expect(mayAct(r.desk)).toBe(true);
  r.click("Pause");
  expect(only(acts(r))).toEqual([{ act: "pause" }]);
});

const runner = (state: string, more: Record<string, unknown> = {}) => ({
  mode: "hosted",
  state,
  machine: "studio",
  heartbeat_s: 60,
  reported_at: "2026-11-19T17:43:00Z",
  ...more,
});

test("the profile says how the agent runs", () => {
  const [r] = boardsRig([builderDm()]);
  const one = runner("running", {
    program: "claude",
    cwd: "/work/kyb",
    timeout_s: 600,
    runs_per_hour: 10,
    runs_last_hour: 2,
    wake_from: ["alex"],
  });
  const v = {
    ...agentView("alex", false),
    runtime: { present: true, state: "running", runners: [one], last: one },
  };
  profile(r, v, { ok: true, value: devicesOf(["studio"]) });
  let h = profileRuns(r.desk);
  expect(h?.live).toBe(true);
  expect(h?.state).toStartWith("Working on a message since");
  expect(h?.details).toContainEqual(["Folder", "/work/kyb"]);
  expect(h?.details).toContainEqual(["Program", "claude"]);
  expect(h?.wake).toBe("@alex");
  expect(r.find("runs-state")).not.toBeNull();
  // A refresh fails: last known, never shown live.
  r.desk.refresh();
  viewAs(r, viewGens(r.asked())[0] ?? 0, { ok: false, why: "503 Service Unavailable" });
  h = profileRuns(r.desk);
  expect(h?.live).toBe(false);
  expect(h?.state).toStartWith("Last known, not up to date: Working");
  expect(r.find("profile-stale")?.textContent).toBe(
    "Not up to date; trying again. 503 Service Unavailable",
  );
});

test("a reconnect shows the runtime last known until read again", () => {
  const [r] = boardsRig([builderDm()]);
  const one = runner("idle");
  const v = {
    ...agentView("alex", false),
    runtime: { present: true, state: "idle", runners: [one], last: one },
  };
  profile(r, v, { ok: true, value: devicesOf(["studio"]) });
  expect(profileRuns(r.desk)?.live).toBe(true);
  // A routine refresh is asked and held; then offline: last known.
  r.desk.refresh();
  const before = Math.max(...viewGens(r.asked()));
  r.event({ e: "connection", offline: { until: r.shell.now() + 60_000, why: "down" } });
  let h = profileRuns(r.desk);
  expect(h?.live).toBe(false);
  expect(h?.state).toStartWith("Last known");
  // That read, asked before the disconnect, answers late: still last known.
  viewAs(r, before, { ok: true, value: v });
  expect(profileRuns(r.desk)?.live).toBe(false);
  // Back, the projects found again: the read is asked and held.
  r.event({ e: "connection" });
  r.event({ e: "projects", projects: [["P", "shop"]] });
  expect(profileRuns(r.desk)?.live).toBe(false);
  // The read comes (the newest asked): current again.
  viewAs(r, Math.max(...viewGens(r.asked())), { ok: true, value: v });
  h = profileRuns(r.desk);
  expect(h?.live).toBe(true);
});
