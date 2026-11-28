/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A message menu's actions and a group's members on the network side
// (crates/hitmeup-desktop src/bridge_menu.rs and bridge_groups.rs): pin or
// unpin, one message's changes in the order asked, the open chat read again
// after; a request's results, a page at a time under their typed wait; read a
// group, or add a project member to it (one group's changes in the order
// asked), the group as the server has it after, whether the add was done.

import { admin } from "@hitmeup/client";
import { type Cmd, no, ok, type Res } from "../protocol.ts";
import type { Net } from "./net.ts";
import { said, seg, waited } from "./said.ts";

/** Respondents per page of results. */
const PAGE = 50;

/** What a refused (403) results read says. */
export const NOT_YOURS = "You can't see these results.";

export function handleMenu(net: Net, c: Cmd): void {
  if (c.c === "pin") {
    net.queues.run(`pin:${c.project}:${c.message}`, async () => {
      const path = `/v1/projects/${seg(c.project)}/messages/${seg(c.message)}/pin`;
      let result: Res<null>;
      try {
        await (c.on ? admin.putJson(net.client, path, {}) : admin.deleteJson(net.client, path));
        result = ok(null);
      } catch (e) {
        result = no(said(net, e));
      }
      net.mark(["open"]);
      net.send({ e: "pinned", generation: c.generation, result });
    });
  } else if (c.c === "results") {
    void (async () => {
      let path = `/v1/projects/${seg(c.project)}/collections/${seg(c.key)}?limit=${PAGE}`;
      if (c.after !== undefined) path += `&after=${seg(c.after)}`;
      const result = await waited(net, ["collection", c.project, c.key], path, NOT_YOURS);
      net.send({ e: "results", generation: c.generation, result });
    })();
  }
}

export function handleGroups(net: Net, c: Cmd): void {
  if (c.c !== "group" && c.c !== "group_add") return;
  const { project, group } = c;
  net.queues.run(`group:${project}:${group}`, async () => {
    let added: Res<string> | undefined;
    if (c.c === "group_add") {
      // Only an add: a seat set meanwhile keeps its role, in the server's own transaction.
      const path = `/v1/projects/${seg(project)}/groups/${seg(group)}/members/${seg(c.member)}`;
      try {
        await admin.putJson(net.client, path, { if_absent: true });
        added = ok(c.name);
      } catch (e) {
        added = no(said(net, e));
      }
      // The group's chat list entry may change (its members).
      net.mark(["list", project]);
    }
    const path = `/v1/projects/${seg(project)}/groups/${seg(group)}`;
    const result = await waited(net, ["group", project, group], path, "You can't read this group.");
    net.send({
      e: "group",
      project,
      group,
      generation: c.generation,
      result,
      ...(added === undefined ? {} : { added }),
    });
  });
}
