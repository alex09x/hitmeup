/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The agent commands of the network side (crates/hitmeup-desktop
// src/bridge_agent.rs; the AgentDM and AgentProfile boards): a request's
// trace, an agent's view and devices, and the actions of its owner or a
// project admin (pause, resume, revoke a device), after which its view and
// devices are asked again. Each runs on its own, never behind another
// request. Every answer comes back, failed or not.

import { admin } from "@hitmeup/client";
import type { AgentAct, Cmd } from "../protocol.ts";
import type { Net } from "./net.ts";
import { seg, shown, waited } from "./said.ts";

/** Who may see an agent's devices and act on it (the server's rule). */
export const OWNER_OR_ADMIN = "Only the agent's owner or a project admin";

const view = (net: Net, p: string, a: string) =>
  waited(
    net,
    ["agent", p, a],
    `/v1/projects/${seg(p)}/agents/${seg(a)}`,
    "You can't see this agent.",
  );

const devices = (net: Net, p: string, a: string) =>
  waited(
    net,
    ["devices", p, a],
    `/v1/projects/${seg(p)}/agents/${seg(a)}/devices`,
    `${OWNER_OR_ADMIN} sees its devices.`,
  );

async function act(net: Net, p: string, a: string, x: AgentAct): Promise<void> {
  if (x.act === "pause" || x.act === "resume")
    await admin.pauseAgent(net.client, p, a, x.act === "pause");
  else
    await admin.deleteJson(
      net.client,
      `/v1/projects/${seg(p)}/agents/${seg(a)}/devices/${seg(x.device)}`,
    );
}

/** Run agent command `c` on its own. */
export async function handleAgent(net: Net, c: Cmd): Promise<void> {
  if (c.c === "trace") {
    const path = `/v1/projects/${seg(c.project)}/messages/${seg(c.message)}/trace`;
    const trace = await waited(
      net,
      ["trace", c.project, c.message],
      path,
      "You can't trace this message.",
    );
    net.send({
      e: "trace",
      project: c.project,
      message: c.message,
      generation: c.generation,
      trace,
    });
  } else if (c.c === "agent_devices") {
    const d = await devices(net, c.project, c.agent);
    net.send({
      e: "agent_devices",
      project: c.project,
      agent: c.agent,
      generation: c.generation,
      devices: d,
    });
  } else if (c.c === "agent") {
    const v = await view(net, c.project, c.agent);
    net.send({ e: "agent", project: c.project, agent: c.agent, generation: c.generation, view: v });
  } else if (c.c === "agent_act") {
    try {
      await act(net, c.project, c.agent, c.act);
    } catch (e) {
      net.send({ e: "status", line: shown(net, e, `${OWNER_OR_ADMIN} can do that.`) });
    }
    // As the server has it now, done or not: read after the action.
    const v = await view(net, c.project, c.agent);
    const d = await devices(net, c.project, c.agent);
    net.send({ e: "agent", project: c.project, agent: c.agent, generation: c.generation, view: v });
    net.send({
      e: "agent_devices",
      project: c.project,
      agent: c.agent,
      generation: c.generation,
      devices: d,
    });
  }
}
