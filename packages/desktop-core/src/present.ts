/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What the desktop's screens draw (crates/hitmeup-desktop-core/src/
// present.rs): the sidebar's sections from the chat list, a message as a
// transcript row, and the composer's rules. Plain data, so it is tested
// without a display; the views only lay it out.

// The one file, not the package: the window bundles this (view.ts).
import { preview } from "@hitmeup/proto/src/preview.ts";
import { short } from "./agent-panel.ts";
import type { ChatKey } from "./live.ts";
import { at, type Json, rfc3339Ms, s } from "./live-rows.ts";

/** One sidebar row: a chat. */
export interface ChatRow {
  /** The chat (project, `kind:id`). */
  key: ChatKey;
  /** What `chats/{chat}/messages` and a send take (`#ops`, a DM id). */
  reference: string;
  /** The label: `# ops`, or the other participants' names. */
  label: string;
  /** For a DM: the first other participant's kind (`human`, `agent`, …). */
  kind: string | null;
  /** Work for the caller in it; `more` past the server's cap. */
  for_you: number;
  more: boolean;
  /** The newest visible message's one-line preview, if any. */
  last: string | null;
  /** When it was written (ms), if any. */
  last_at: number | null;
  /**
   * For a DM proven one-to-one: the other participant (id, name), only when
   * `peers` names exactly one other and that one is shown. The name is as
   * shown, never an address.
   */
  peer: [string, string] | null;
  /**
   * What reaches that participant by name (`carol`, `vendor/carol`): the
   * only thing a `dm:@…` route to this DM is made from. Null for a remote
   * member nothing reaches.
   */
  address: string | null;
}

/**
 * The address of DM participant `w` (an entry of a chat's `with`): the
 * server's `address`; from a server that says none, a local member's name
 * (it is its address), and nothing for a remote one.
 */
function address(w: unknown): string | null {
  const a = at(w, "address");
  if (typeof a === "string" && a !== "") return a;
  // Said, and null, empty or no text: nothing reaches it (never the shown name in its place).
  const said = w !== null && typeof w === "object" && "address" in w;
  if (said || at(w, "kind") === "remote") return null;
  const name = at(w, "name");
  return typeof name === "string" && name !== "" ? name : null;
}

/** The sidebar of one project: `GROUPS` (`#all` and the seated groups) and `DIRECT`, newest activity first. */
export interface Sidebar {
  groups: ChatRow[];
  direct: ChatRow[];
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const count = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0);
const text = (v: unknown) => (typeof v === "string" ? v : null);

/** The label of chat `c` of kind `kind` with its other participants `with`. */
function labelOf(kind: string, c: unknown, withs: unknown[]): string {
  if (kind !== "dm") return `# ${s(at(c, "name"))}`;
  const names = withs.map((w) => s(at(w, "name")));
  return names.length === 0 ? "only you" : names.join(", ");
}

/** From `GET /v1/projects/{p}/chats` of project `projectId` (its order is kept: newest activity first). */
export function sidebarOf(projectId: string, page: unknown): Sidebar {
  const out: Sidebar = { groups: [], direct: [] };
  for (const c of list(at(page, "items"))) {
    const kind = s(at(c, "kind"));
    const withs = list(at(c, "with"));
    const peers = list(at(c, "peers")).filter((p): p is string => typeof p === "string");
    const w = withs[0];
    let peer: [string, string] | null = null;
    const one = kind === "dm" && peers.length === 1 && withs.length === 1;
    if (one && at(w, "id") === peers[0] && typeof at(w, "name") === "string") {
      peer = [peers[0] as string, s(at(w, "name"))];
    }
    const lastAt = text(at(at(c, "last"), "at"));
    const row: ChatRow = {
      key: [projectId, `${kind}:${s(at(c, "id"))}`],
      reference: s(at(c, "ref")),
      label: labelOf(kind, c, withs),
      kind: w === undefined ? null : s(at(w, "kind")),
      for_you: count(at(c, "for_you")),
      more: at(c, "for_you_more") === true,
      last: text(at(at(c, "last"), "preview")),
      last_at: lastAt === null ? null : rfc3339Ms(lastAt),
      peer,
      address: peer !== null && w !== undefined ? address(w) : null,
    };
    if (kind === "dm") out.direct.push(row);
    else out.groups.push(row);
  }
  return out;
}

/** The badge text of row `r`: the count, `100+` past the cap, or none. */
export function badge(r: ChatRow): string | undefined {
  if (r.more) return `${r.for_you}+`;
  return r.for_you === 0 ? undefined : String(r.for_you);
}

/** How a sender's avatar looks: people round, agents and services square. */
export type Shape = "round" | "square";

/** One message in the transcript. */
export interface MessageRow {
  id: string;
  /** The avatar's letter (upper case) and shape. */
  initial: string;
  shape: Shape;
  sender: string;
  /** `agent` or `service` (shown as a badge), none for a person. */
  badge: string | null;
  /** `HH:MM` in the viewer's time zone. */
  time: string;
  /** The text; for a deleted message, what the tombstone says. */
  body: string;
  deleted: boolean;
  /** Files: (name, size as shown, whether still kept). */
  files: [string, string, boolean][];
  /** Work for the viewer (the pink row with Reply / Done for me). */
  for_you: boolean;
  pinned: boolean;
  /** Where it came from, when the server says: `session 01J9…Q4 · hop 1`; empty otherwise. */
  trail: string;
  /** The message it answers, if any (its id), and what that one says in a line. */
  reply_to: string | null;
  reply: string | null;
}

const UNITS = ["KB", "MB", "GB"];

/** `bytes` as shown: `512 B`, `2.1 KB`, `2.1 MB`, `1.0 GB`. */
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  let v = bytes / 1024;
  let unit = 0;
  while (v >= 1024 && unit < UNITS.length - 1) {
    v /= 1024;
    unit += 1;
  }
  return `${v.toFixed(1)} ${UNITS[unit]}`;
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

/** `HH:MM` of `ms` (UTC) in a zone `offsetMin` minutes east of UTC. */
export function hhmm(ms: number, offsetMin: number): string {
  const minutes = mod(Math.floor((ms + offsetMin * 60_000) / 60_000), 24 * 60);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(Math.trunc(minutes / 60))}:${two(minutes % 60)}`;
}

/** `HH:MM` of RFC 3339 time `t` in a zone `offsetMin` minutes east of UTC. */
export const clock = (t: string, offsetMin: number) => hhmm(rfc3339Ms(t), offsetMin);

/** What a deleted message's tombstone says. */
function tombstone(by: unknown): string {
  // The server's mark for a message past its retention.
  if (by === "retention") {
    return "Removed by retention: its place in the thread stays; the text and files are gone.";
  }
  return typeof by === "string" ? `Deleted by ${by}` : "Deleted";
}

/** Message view `m` (as the API gives it), for a viewer `offsetMin` minutes east of UTC; `forYou`: it is work for the viewer. */
export function messageRow(m: Json, offsetMin: number, forYou: boolean): MessageRow {
  const name = at(m.from, "name");
  const sender = typeof name === "string" ? name : "someone";
  const kind = s(at(m.from, "kind"));
  const deleted = (m.deleted ?? null) !== null;
  const files = list(m.attachments).map((a): [string, string, boolean] => {
    // Expired, or listed from another project but not here.
    const kept = at(a, "expired") !== true && at(a, "available") !== false;
    return [preview(s(at(a, "name"))), size(count(at(a, "size"))), kept];
  });
  const trail: string[] = [];
  if (typeof m.session === "string") trail.push(`session ${short(m.session)}`);
  if (Number.isSafeInteger(m.hops)) trail.push(`hop ${m.hops}`);
  return {
    id: s(m.id),
    initial: ([...sender][0] ?? "?").toUpperCase(),
    shape: kind === "human" ? "round" : "square",
    badge: kind === "agent" || kind === "service" ? kind : null,
    time: clock(s(m.created_at), offsetMin),
    body: deleted ? tombstone(at(m.deleted, "by")) : s(m.body),
    deleted,
    files,
    for_you: forYou && !deleted,
    pinned: m.pinned === true,
    trail: trail.join(" · "),
    reply_to: text(m.reply_to),
    reply: null,
    sender,
  };
}

/** The composer's placeholder for chat row `r`. */
export function placeholder(r: ChatRow): string {
  // `new:` is a direct message not made yet (desk-newdm.ts): a DM all the same.
  if (r.key[1].startsWith("dm:") || r.key[1].startsWith("new:")) return `Message ${r.label}`;
  return `Message #${r.label.replace(/^(# )+/, "")}`;
}

/** What the composer sends for `text` to chat `reference` (the request the outbox keeps): undefined when there is nothing to send. */
export function compose(
  reference: string,
  typed: string,
): { chat: string; body: string } | undefined {
  const body = typed.trim();
  return body === "" ? undefined : { chat: reference, body };
}
