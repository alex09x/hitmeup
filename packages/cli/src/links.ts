/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu -p <project> link invite|accept|ls|revoke|seats|waiting|approve`:
// links between projects, and seats of a linked project's people in a group
// we share with it (crates/hmu/src/links_cmd.rs and links_seats.rs).

import { admin, messages, segment } from "@hitmeup/client";
import type { Ctx } from "./admin.ts";
import type { Env } from "./env.ts";
import { call, fail } from "./failure.ts";
import { printJson } from "./io.ts";
import { at, type Json, list, str } from "./json.ts";
import { project } from "./messages.ts";
import { line } from "./msgfmt.ts";

const names = (v: Json) => {
  const n = (Array.isArray(v) ? v : [])
    .map((g) => at(g, "name"))
    .filter((x) => typeof x === "string")
    .map((x) => `#${line(x as string, 64)}`);
  return n.length === 0 ? "-" : n.join(", ");
};

/** The link's alias here, and the peer's own name when it differs. */
function who(l: Json): string {
  const peer = line(str(at(l, "peer"), "name") || "?", 64);
  const alias = str(l, "alias");
  return alias !== "" && alias !== peer ? `${line(alias, 64)} (${peer})` : peer;
}

const linkLine = (l: Json) =>
  `${who(l)}  ${str(l, "state") || "?"}  ${line(str(at(l, "peer"), "url"), 200)}  shares out: ${names(at(l, "share_out"))}  in: ${names(at(l, "share_in"))}${at(l, "allow_dm") === true ? "  DMs allowed" : ""}\n`;

/** `#review` or `review`, as a path segment. */
const group = (g: string) => g.replace(/^#+/, "");

/** A project alias, id or group name, checked before it goes into a URL path. */
function name(what: string, s: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(s))
    throw fail("client.usage", `${what} ${JSON.stringify(s)} is not a name`);
}

/**
 * The waiting seat `wanted` names: its exact id first, else the one seat with
 * that name; two with that name: none, ask for the id.
 */
export function pick(items: readonly Json[], wanted: string): Json {
  const byId = items.find((i) => at(i, "principal") === wanted);
  if (byId) return byId;
  const named = items.filter((i) => at(i, "name") === wanted);
  if (named.length === 1) return named[0];
  if (named.length === 0) throw new Error(`no seat of ${wanted} waits`);
  const ids = named.map((i) => at(i, "principal")).filter((p) => typeof p === "string");
  throw new Error(
    `${named.length} seats named ${wanted} wait; approve one by its id: ${ids.join(", ")}`,
  );
}

/**
 * Where the approval of a seat of listing `list` goes: to the link the
 * listing is of, by its id, never by the alias again (the link revoked and
 * made again in between, the alias would name the new one).
 */
export function approvePath(base: string, list: Json, g: string): string {
  const link = at(list, "link");
  if (typeof link === "string" && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(link)) {
    return `${base}/${link}/seats/${group(g)}/approve`;
  }
  throw new Error("the server did not say which link the seats wait on");
}

async function seatsWaiting(
  c: Ctx,
  base: string,
  peer: string,
  g: string,
): Promise<[Json, string]> {
  name("the link", peer);
  name("the group", group(g));
  const v = await call(messages.getJson(c.client, `${base}/${peer}/seats/${group(g)}`));
  const items = list(v, "items");
  const text =
    items.length === 0
      ? `no seats wait in #${group(g)}\n`
      : items
          .map((i) => `${line(str(i, "name") || "?", 64)}  (${line(str(i, "principal"), 64)})\n`)
          .join("");
  return [v, text];
}

export type LinkAction =
  | { kind: "invite"; share: string[]; allowDm: boolean }
  | { kind: "accept"; code: string; share: string[]; allowDm: boolean }
  | { kind: "ls" }
  | { kind: "revoke"; peer: string }
  | { kind: "seats"; peer: string; group: string; max: number; approveEach: boolean }
  | { kind: "waiting"; peer: string; group: string }
  | { kind: "approve"; peer: string; group: string; name: string };

async function act(c: Ctx, base: string, a: LinkAction): Promise<[Json, string]> {
  switch (a.kind) {
    case "invite": {
      const v = await call(
        admin.postJson(c.client, `${base}/invites`, { share: a.share, allow_dm: a.allowDm }),
      );
      return [
        v,
        `Give this code to the other project's admin (one use, until ${str(v, "expires_at") || "?"}):\n${str(v, "code")}\nThey run: hmu -p <their project> link accept '<code>'\n`,
      ];
    }
    case "accept": {
      const v = await call(
        admin.postJson(c.client, base, { code: a.code, share: a.share, allow_dm: a.allowDm }),
      );
      return [v, `linked: ${linkLine(v)}`];
    }
    case "ls": {
      const v = await call(messages.getJson(c.client, base));
      const items = list(v, "items");
      return [v, items.length === 0 ? "no links\n" : items.map(linkLine).join("")];
    }
    case "revoke": {
      if (a.peer === "") throw fail("client.usage", "which link? `hmu link revoke <project name>`");
      const v = await call(admin.deleteJson(c.client, `${base}/${segment(a.peer)}`));
      const told =
        at(v, "peer_told") === true
          ? "they were told"
          : "they could not be told; traffic stops anyway";
      return [
        v,
        `revoked the link with ${line(str(at(v, "peer"), "name") || "?", 64)} (${told})\n`,
      ];
    }
    case "seats": {
      name("the link", a.peer);
      name("the group", group(a.group));
      const approval = a.approveEach ? "owner" : "delegated";
      const body = { group: a.group, max_seats: a.max, approval };
      const v = await call(admin.postJson(c.client, `${base}/${a.peer}/seats`, body));
      const w = line(a.peer, 64);
      const g = group(a.group);
      const text =
        a.max === 0
          ? `${w} holds no seats in #${g} now\n`
          : a.approveEach
            ? `${w} may seat up to ${a.max} of its people in #${g}; each waits for you: hmu link waiting ${w} '#${g}'\n`
            : `${w} may seat up to ${a.max} of its people in #${g}; they post as soon as they are seated\n`;
      return [v, text];
    }
    case "waiting":
      return seatsWaiting(c, base, a.peer, a.group);
    case "approve": {
      const [listing] = await seatsWaiting(c, base, a.peer, a.group);
      const wanted = a.name.replace(/^@+/, "");
      let item: Json;
      let path: string;
      try {
        item = pick(list(listing, "items"), wanted);
      } catch (e) {
        throw fail("client.usage", `${(e as Error).message} in #${group(a.group)}`);
      }
      try {
        path = approvePath(base, listing, a.group);
      } catch (e) {
        throw fail("client.protocol", (e as Error).message);
      }
      const body = {
        principal: at(item, "principal") ?? null,
        grant_epoch: at(item, "grant_epoch") ?? null,
        approval_gen: at(item, "approval_gen") ?? null,
      };
      const v = await call(admin.postJson(c.client, path, body));
      return [v, `approved: ${wanted} may post in #${group(a.group)}\n`];
    }
  }
}

/** Run `link …` in the project. */
export async function link(env: Env, c: Ctx, a: LinkAction): Promise<void> {
  const p = project({ client: c.client, project: c.project, as: undefined, json: c.json }, env);
  const [v, text] = await act(c, `/v1/projects/${segment(p)}/links`, a);
  if (c.json) printJson(env, v);
  else env.out(text);
}
