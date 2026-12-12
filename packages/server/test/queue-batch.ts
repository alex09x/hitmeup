/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Batch claims of the landing Queue in tests (the merge train, no Rust
// counterpart): a stand of accepted pr_green Tickets, a batch claim, the
// steps that land one member, and the rows of the queue.

import { read } from "@hitmeup/store/src/conn.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, go, post, send, ticket } from "./board.ts";
import { intent, queueDevice, step } from "./queue.ts";
import { allowed, claim, end, ready, runner } from "./runs.ts";
import { type Json, ok, type Team, team } from "./team.ts";

export interface Stand {
  t: Team;
  /** The Queue device that claims. */
  lander: string;
  builder: string;
  /** What the builder allows: profiles `web` and `web2`. */
  list: Json[];
  db: ProjectDb;
}

/**
 * Request `site` with Tickets 1..`n` built and accepted in order, repository `web` landing
 * `pr_green`, and Queue device `lander` enrolled. Ticket `i` uses the profile `profiles[i]`
 * names (`web` by default; `web2` is another profile of `web`).
 */
export async function stand(n: number, profiles: Record<number, string> = {}): Promise<Stand> {
  const t = await team();
  const web = await ready(t);
  await ok(send(t, "PUT", t.alex, "/repos/web/link", { landing: "pr_green" }));
  const web2 = await ok(
    send(t, "PUT", t.alex, "/profiles/web2", { repo: "web", checks: [["true"]] }),
  );
  const list = [...allowed(web), ...allowed(web2)];
  const [builder] = await runner(t, "builder", 1);
  for (let i = 1; i <= n; i++) {
    if (i > 1) {
      const profile = profiles[i] ?? "web";
      await ticket(t, { title: `Change ${i}`, criteria: ["it opens"], profile });
      if ((await get(t, t.alex, `/requests/site/tickets/${i}`)).state !== "ready")
        await ok(go(t, t.alex, i, "ready"));
    }
    const h = await ok(claim(t, builder, `build-${i}`, list));
    await ok(end(t, builder, h.run as Json, `end-${i}`, 0));
    await ok(go(t, t.alex, i, "accepted"));
  }
  const lander = await queueDevice(t, "lander", 2);
  return { t, lander, builder, list, db: getProjectDb(t.srv.state.projects, t.pid) };
}

/** A claim of `web` as `who` with key `k` that asks for a batch (allowing the newest `web` profile). */
export async function takeBatch(t: Team, who: string, k: string, query = ""): Promise<Json> {
  const profile = await get(t, t.alex, "/profiles/web");
  const body = { repo: "web", key: k, allowed: allowed(profile), batch: true };
  return ok(post(t, who, `/queue/claim${query}`, body));
}

/** The entries of a claim's reply: `entry` first, then `batch`. */
export const all = (r: Json): Json[] =>
  r.entry === null ? [] : [r.entry as Json, ...(r.batch as Json[])];

/** Set the project's `queue_batch_max` to `value`. */
export const batchMax = (t: Team, value: number) =>
  ok(send(t, "PUT", t.alex, "/settings/queue_batch_max", { value }));

const sha = (c: string) => c.repeat(40);

/** Land member `q` (at chain position `pos`) through GitHub: intent, waiting on a PR, merged. */
export async function land(t: Team, who: string, q: Json, pos: number): Promise<Json> {
  const [old, head] = ["abcdef"[pos] ?? "a", "abcdef"[pos + 1] ?? "b"];
  await ok(step(t, who, q, `intent-${q.id}`, intent(old, head, 0)));
  const pr = {
    pr_number: 7,
    pr_url: "https://github.com/acme/web/pull/7",
    branch: "hitmeup/batch-1",
  };
  await ok(step(t, who, q, `wait-${q.id}`, { action: "github_waiting", ...pr }));
  return ok(step(t, who, q, `merged-${q.id}`, { action: "github_merged", base: sha(head) }));
}

/** The rows of the queue a claim changes, by id. */
export const rows = (db: ProjectDb) =>
  read(db, (c) =>
    c
      .query(
        `SELECT id,phase,fence,device_id,lease_until,batch_id,batch_pos,old_sha,head_sha
           FROM work_queue ORDER BY id`,
      )
      .all(),
  );

/** One row of the queue. */
export const row = (db: ProjectDb, id: unknown) =>
  read(db, (c) =>
    c
      .query<Json, [number]>(
        "SELECT phase,fence,device_id,lease_until,batch_id,batch_pos FROM work_queue WHERE id=?1",
      )
      .get(Number(id)),
  );

/** The id of the open queue entry of Ticket `n` of `site`. */
export async function entryOf(s: Stand, n: number): Promise<number> {
  const id = (await get(s.t, s.t.alex, `/requests/site/tickets/${n}`)).id;
  const r = read(s.db, (c) =>
    c
      .query<{ id: number }, [string]>(
        "SELECT id FROM work_queue WHERE ticket_id=?1 AND phase IN ('waiting','checking','landing','unknown')",
      )
      .get(String(id)),
  );
  if (r === null) throw new Error(`no open entry of site#${n}`);
  return r.id;
}
