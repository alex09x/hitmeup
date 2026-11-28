/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where a browser's work stream is (hitmeup-server routes/work_stream/
// position.rs, chat.rs, limit.rs): the account's grants in each project,
// the board setup it saw, each project's event position, and the machines'
// catalog revisions. The cursor (`Last-Event-ID`) binds the positions to a
// stamp of the rest: a cursor from other grants resumes as a reset.

import { createHash } from "node:crypto";
import { ApiError } from "@hitmeup/proto";
import { A2A_SELECTORS } from "@hitmeup/store/src/project/a2a-task-states.ts";
import { lastEventSeq } from "@hitmeup/store/src/project/events.ts";
import { webChatGrants } from "@hitmeup/store/src/project/groups.ts";
import { writerChanges } from "@hitmeup/store/src/project/index.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { workRequests } from "@hitmeup/store/src/project/work.ts";
import { existingPlanners, workWebDirectory } from "@hitmeup/store/src/project/work-places.ts";
import { workSetupEpoch } from "@hitmeup/store/src/project/work-sources.ts";
import { listMemberships, membership } from "@hitmeup/store/src/server/projects.ts";
import type { AccountCaller, Credential } from "../auth.ts";
import { canRead, chatOf } from "../messaging/chat.ts";
import { type Cursor, decode, encode } from "../messaging/stream.ts";
import { getProjectDb, type InProject, resolveMember } from "../projects.ts";
import { hash } from "../secret.ts";
import type { AppState } from "../state.ts";
import { by, seen } from "../work/core.ts";

/** About 110 project positions fit in this header; a larger cursor is sent as "reset". */
const MAX_CURSOR = 6144;

const sorted = (m: Map<string, unknown>) =>
  Object.fromEntries([...m].sort(([a], [b]) => Number(a > b) - Number(a < b)));
const b64 = (s: string) => Buffer.from(hash(s)).toString("base64url");

export class Position {
  grants = new Map<string, string>();
  setup = new Map<string, string>();
  epochs = new Map<string, string>();
  seq: Cursor = {};
  checked = new Map<string, string>();
  /** Catalog revision of each machine the account sees: a cursor from before a catalog change resumes as a reset. */
  machines = new Map<string, number>();
  /** What each of the account's machines last reported (not part of the cursor). */
  reports = new Map<string, string>();

  private stamp(account: string): string {
    const v = JSON.stringify([
      account,
      sorted(this.grants),
      sorted(this.setup),
      sorted(this.machines),
    ]);
    return createHash("sha256").update(v).digest("base64url");
  }

  id(account: string): string {
    const id = `${this.stamp(account)}.${encode(this.seq)}`;
    return id.length > MAX_CURSOR ? "reset" : id;
  }

  /** Take the positions of cursor `id` when it was made under the same grants and none is ahead. */
  resume(id: string, account: string): boolean {
    const dot = id.indexOf(".");
    if (dot < 0 || id.length > MAX_CURSOR || id.slice(0, dot) !== this.stamp(account)) return false;
    let seq: Cursor;
    try {
      seq = decode(id.slice(dot + 1));
    } catch {
      return false;
    }
    const have = Object.keys(this.seq).sort();
    const got = Object.keys(seq).sort();
    if (have.length !== got.length || have.some((k, i) => k !== got[i])) return false;
    if (Object.entries(seq).some(([k, v]) => v < 0 || v > (this.seq[k] ?? -1))) return false;
    this.seq = seq;
    return true;
  }

  forget(id: string): void {
    for (const m of [this.grants, this.checked, this.setup, this.epochs]) m.delete(id);
    delete this.seq[id];
  }
}

/** Keep only this person's active seats in the signature (`only`: one project). */
export function inspect(
  st: AppState,
  who: AccountCaller,
  only: string | null,
  pos: Position,
): void {
  const account = who.account_id;
  let memberships = listMemberships(st.db, account);
  if (only !== null) {
    const m = membership(st.db, account, only);
    if (m === null) {
      pos.forget(only);
      return;
    }
    memberships = [m];
  } else {
    const ids = new Set(memberships.map((m) => m.project_id));
    for (const id of [
      ...pos.grants.keys(),
      ...Object.keys(pos.seq),
      ...pos.checked.keys(),
      ...pos.setup.keys(),
    ]) {
      if (!ids.has(id)) pos.forget(id);
    }
  }
  for (const m of memberships) {
    const id = m.project_id;
    // Sample the writer's counter before reading grants, so a concurrent write is checked again next time.
    const version = `${m.principal_id}\0${writerChanges(getProjectDb(st.projects, id))}`;
    if (pos.checked.get(id) === version) continue;
    pos.checked.set(id, version);
    const ip = resolveMember(st.db, st.projects, account, id);
    if (ip === null) {
      pos.forget(id);
      pos.checked.set(id, version);
      continue;
    }
    const seats = webChatGrants(ip.db, ip.me.id, ip.me.audit);
    const epoch = workSetupEpoch(ip.db);
    const epochKey = `${epoch.public_rev}.${epoch.rights_rev}`;
    if (pos.epochs.get(id) !== epochKey) {
      const visible = workWebDirectory(ip.db, id, by(ip, 0)).map((p) => [
        p.name,
        p.coordinator,
        p.writable,
      ]);
      const eligible = workRequests(ip.db, ["inbox", "shaping"])
        .filter((r) => r.origin === null)
        .map((r) => seen(ip, r))
        .filter((s) => s !== null)
        .map(([r]) => [r.id, r.chat_id, r.created_seq] as const);
      const planners = [...existingPlanners(ip.db, eligible)].sort();
      pos.setup.set(id, b64(JSON.stringify([epoch.public_rev, visible, planners])));
      pos.epochs.set(id, epochKey);
    }
    const grants = JSON.stringify([
      who.device_id,
      ip.me.id,
      ip.me.role,
      ip.me.roles,
      ip.me.audit,
      seats,
    ]);
    pos.grants.set(id, b64(grants));
    if (!(id in pos.seq)) pos.seq[id] = lastEventSeq(ip.db);
  }
}

/** Content-free chat invalidation: whether event `kind` on `id` is a message the caller reads. */
export function chatChanged(ip: InProject, kind: string, id: string, payload: string): boolean {
  const delivery = kind === "delivery.updated" || kind === "delivery.available";
  const messageKinds = [
    "message.created",
    "message.edited",
    "message.deleted",
    "message.pinned",
    "message.updated",
  ];
  if (!delivery && !messageKinds.includes(kind)) return false;
  let mid = id;
  if (delivery) {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      data = {};
    }
    if (data.recipient !== ip.me.id) return false;
    mid = typeof data.message_id === "string" ? data.message_id : "";
  }
  const m = message(ip.db, mid);
  // Device-only handoff traffic must not leak even as activity timing.
  if (m === null || m.selectors === A2A_SELECTORS) return false;
  try {
    return canRead(ip, chatOf(ip, m), m);
  } catch (e) {
    if (e instanceof ApiError && e.code === "address.not_found") return false;
    throw e;
  }
}

/** Allow independent tabs while bounding the streams of one authenticated session. */
const PER_SESSION = 4;
const open = new Map<string, number>();

/** A permit for one more stream of `credential`, or null; the permit's release. */
export function enter(credential: Credential): (() => void) | null {
  const k = Buffer.from(credential.hash).toString("hex");
  const n = open.get(k) ?? 0;
  if (n >= PER_SESSION) return null;
  open.set(k, n + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (open.get(k) ?? 1) - 1;
    if (left <= 0) open.delete(k);
    else open.set(k, left);
  };
}
