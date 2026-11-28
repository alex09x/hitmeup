/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A DM with an agent on the desk without a display (crates/hitmeup-desktop
// tests/agent_dm.rs): opening it asks for the agent's devices and the trace
// of the viewer's newest message there; the panel shows them; a new request
// is traced at once, and a shown panel is asked again on its own (the
// delivery changes with no message in the chat); another chat has no panel;
// a paused agent is said, with Resume for its owner.

import { expect, test } from "bun:test";
import type { Cmd } from "../src/protocol.ts";
import { agentOfOpen, dmDevices, requestPanel } from "../src/ui/desk-agent.ts";
import { open } from "../src/ui/desk-newdm.ts";
import {
  acts,
  agentView,
  builderDm,
  deviceGens,
  devicesAs,
  inDm,
  load,
  openDm,
  trace,
  traced,
  tracedAs,
  traces,
  viewAs,
  viewGens,
} from "./agent-support.ts";
import { boardsRig } from "./boards-support.ts";
import { dm, group, type Rig } from "./support.ts";

const OWNER = "Only the agent's owner or a project admin sees its devices.";

/** The one trace asked of `message`: its generation. */
function one(asked: Cmd[], message: string): number {
  expect(traced(asked)).toEqual([message]);
  return traces(asked)[0]?.[1] ?? 0;
}

function openOps(r: Rig): void {
  const ops = r.desk.sidebar()?.groups[0];
  if (ops === undefined) throw new Error("no group");
  open(r.desk, ops);
  r.desk.draw();
}

test("an agent DM shows the newest request and the devices", () => {
  const [r] = boardsRig([group("G", "ops"), builderDm()]);
  load(r, [
    inDm("M1", 1, ["alex", "human"], "rebuild arm64"),
    inDm("M2", 2, ["builder", "agent"], "on it"),
  ]);
  openDm(r);
  const asked = r.asked();
  expect(deviceGens(asked).length).toBe(1);
  const g = one(asked, "M1");
  // Its trace on its way: loading, never "nothing traced".
  expect(r.find("request-loading")?.textContent).toBe("Loading…");
  expect(r.find("no-request")).toBeNull();
  tracedAs(r, "M1", g, { ok: true, value: trace("M1", "acked") });
  devicesAs(r, deviceGens(asked)[0] ?? 0, { ok: false, why: OWNER });
  expect(r.find("request-loading")).toBeNull();
  const panel = requestPanel(r.desk);
  expect(panel?.lines[1]).toEqual(["State", "acknowledged 10:21"]);
  expect(panel?.lines[2]).toEqual(["Lease", "released"]);
  expect(dmDevices(r.desk)).toEqual({ ok: false, why: OWNER });
  expect(r.find("agent-panel")).not.toBeNull();
  expect(r.find("dm-devices-why")?.textContent).toBe(OWNER);
  // A new request: traced at once.
  load(r, [
    inDm("M1", 1, ["alex", "human"], "rebuild arm64"),
    inDm("M2", 2, ["builder", "agent"], "on it"),
    inDm("M3", 3, ["alex", "human"], "and x86 too"),
  ]);
  one(r.asked(), "M3");
  expect(requestPanel(r.desk)).toBeUndefined();
  // Another chat: no panel, nothing asked on a refresh.
  openOps(r);
  expect(agentOfOpen(r.desk)).toBeUndefined();
  expect(r.find("agent-panel")).toBeNull();
  r.asked();
  r.desk.refresh();
  expect(
    r.asked().filter((c) => c.c === "trace" || c.c === "agent_devices" || c.c === "agent"),
  ).toEqual([]);
  // Opened again: its devices are asked again (a grant may have changed).
  openDm(r);
  expect(deviceGens(r.asked()).length).toBe(1);
});

test("a shown panel follows the delivery with no new message", () => {
  const [r] = boardsRig([builderDm()]);
  load(r, [inDm("M1", 1, ["alex", "human"], "rebuild")]);
  openDm(r);
  let g = one(r.asked(), "M1");
  // A refresh while the first trace is on its way asks no other, nor devices.
  r.desk.refresh();
  let asked = r.asked();
  expect(traced(asked)).toEqual([]);
  expect(deviceGens(asked)).toEqual([]);
  tracedAs(r, "M1", g, { ok: true, value: trace("M1", "delivered", "01JS1SSSSSSSSSSSSSSSSSSSS1") });
  const lease = () => requestPanel(r.desk)?.lines[2]?.[1] ?? "";
  expect(lease()).toStartWith("held by 01JS…S1");
  // The agent finishes; nothing new is said in the chat. The next refresh shows it.
  r.desk.refresh();
  g = one(r.asked(), "M1");
  tracedAs(r, "M1", g, { ok: true, value: trace("M1", "acked") });
  expect(lease()).toBe("released");
  // A failed read is asked again on the next refresh; the last known state stays meanwhile.
  r.desk.refresh();
  g = one(r.asked(), "M1");
  tracedAs(r, "M1", g, { ok: false, why: "503 Service Unavailable" });
  expect(lease()).toBe("released");
  r.desk.refresh();
  asked = r.asked();
  one(asked, "M1");
});

test("a DM with a person has no agent panel", () => {
  const [r] = boardsRig([dm("D5", "bob")]);
  openDm(r);
  expect(r.asked().some((c) => c.c === "agent_devices" || c.c === "trace" || c.c === "agent")).toBe(
    false,
  );
  expect(agentOfOpen(r.desk)).toBeUndefined();
});

test("a paused agent is said, and its owner resumes it from the DM", () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  const asked = r.asked();
  viewAs(r, viewGens(asked)[0] ?? 0, { ok: true, value: agentView("alex", true) });
  expect(r.find("agent-paused")?.textContent).toContain("builder · paused");
  r.click("resume-agent");
  const [a] = acts(r);
  expect(a?.[0]).toEqual({ act: "resume" });
  // A failed read keeps the pause, said only last known.
  viewAs(r, a?.[1] ?? 0, { ok: false, why: "503" });
  expect(r.find("agent-paused-stale")?.textContent).toBe(
    "Not confirmed now: 503 Reading it again.",
  );
  // Not the owner, no devices shown: no Resume.
  const [r2] = boardsRig([builderDm()]);
  openDm(r2);
  viewAs(r2, viewGens(r2.asked())[0] ?? 0, { ok: true, value: agentView("bob", true) });
  expect(r2.find("agent-paused")).not.toBeNull();
  expect(r2.find("resume-agent")).toBeNull();
});
