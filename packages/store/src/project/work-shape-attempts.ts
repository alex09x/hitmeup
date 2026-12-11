/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shape Runs: a Coordinator's claim of a Request to shape, its renewal and
// its expiry (hitmeup-store project/work_shape/attempts.rs). A claim is
// bound to the repository and the approved profiles it saw; it counts only
// while that binding still holds.

import type { Database } from "bun:sqlite";
import { delegation, type Provider } from "@hitmeup/proto";
import { read, write } from "../conn.ts";
import { isKind, StoreError } from "../error.ts";
import { sameBytes } from "../ops.ts";
import { immediate, transaction } from "../tx.ts";
import { now as clock, type ProjectDb } from "./index.ts";
import { projectPauseTx } from "./pause.ts";
import { atRev, type By, type Post, type Request, requestTx } from "./work.ts";
import { bind } from "./work-comment-outcomes.ts";
import { inbound, peerWriting } from "./work-delegate.ts";
import { lineTx } from "./work-run-end.ts";
import { deviceTx } from "./work-runs.ts";
import { senderTx } from "./work-sender.ts";
import { repoTx, runnerTx } from "./work-setup.ts";
import { getShape, ROLE, record, type Shape } from "./work-shape.ts";
import { journal, saveSource } from "./work-sources.ts";

export const LEASE_MS = 600_000;

export interface ShapeRun {
  id: string;
  request_id: string;
  request_rev: number;
  agent_id: string;
  device_id: string;
  lease_until: number;
  state: string;
  repo: string;
  url: string;
  base: string;
  profiles: string;
}

/** The request and input state checked at the claim's linearization point. */
export interface ClaimedShape {
  run: ShapeRun;
  request: Request;
  shape: Shape;
}

export interface Binding {
  repo: string;
  url: string;
  base: string;
  /** Snapshot of approved profile names, revisions and digests (JSON). */
  profiles: string;
}

export interface ShapeClaim {
  machine: string | null;
  provider: Provider | null;
  id: string;
  key: string;
  digest: Uint8Array;
  session: string;
  binding: Binding;
  contained: boolean;
}

const gone = () => new StoreError({ kind: "run_gone" });
const forbidden = () => new StoreError({ kind: "forbidden" });

function snapshot(c: Database, run: ShapeRun, request: Request): ClaimedShape {
  const shape = getShape(c, request.id);
  if (shape === null) throw gone();
  return { run, request, shape };
}

export function findShapeRun(c: Database, id: string): ShapeRun | null {
  return c
    .query<ShapeRun, [string]>(
      `SELECT id,request_id,request_rev,agent_id,device_id,lease_until,state,repo,url,base,profiles
         FROM work_shape_runs WHERE id=?1`,
    )
    .get(id);
}

function coordinatorDevice(c: Database, by: By, session: string): string {
  const device = deviceTx(c, by.actor, session, by.now);
  if (device === null) throw forbidden();
  const role = c
    .query<{ x: number }, [string, string]>(
      "SELECT EXISTS(SELECT 1 FROM functional_roles WHERE principal_id=?1 AND role=?2) AS x",
    )
    .get(by.actor, ROLE)?.x;
  if (role !== 1 || runnerTx(c, by.actor, device) === null) throw forbidden();
  return device;
}

/** The caller is a live session of the device that holds `run`. */
export function sameDevice(c: Database, by: By, session: string, run: ShapeRun): void {
  if (run.agent_id !== by.actor || deviceTx(c, by.actor, session, by.now) !== run.device_id)
    throw gone();
}

/** Whether binding `b` still holds: the same repository (the only one, when `onlyRepo`) and the newest approved profiles. */
export function bound(c: Database, b: Binding, onlyRepo: boolean): boolean {
  if (onlyRepo) {
    const many = c.query<{ x: number }, []>("SELECT count(*)<>1 AS x FROM work_repos").get()?.x;
    if (many === 1) return false;
  }
  const repo = repoTx(c, b.repo);
  if (repo === null || repo.url !== b.url || repo.base !== b.base) return false;
  return (
    c
      .query<{ x: number }, [string, string]>(
        `SELECT json_array_length(?1)>0 AND NOT EXISTS(
        SELECT 1 FROM json_each(?1) j WHERE NOT EXISTS (
            SELECT 1 FROM work_profiles p WHERE p.name=j.value->>'name' COLLATE BINARY
                AND p.rev=j.value->>'rev' AND p.sha256=j.value->>'sha256' AND p.repo=?2
                AND p.rev=(SELECT max(rev) FROM work_profiles WHERE name=p.name)
        )) AS x`,
      )
      .get(b.profiles, b.repo)?.x === 1
  );
}

export function authorized(c: Database, db: ProjectDb, r: Request, by: By): void {
  authorizedPlace(c, db, r.chat_id, r.created_seq, by);
}

/** Whether `by` may shape in chat `chat` (as of message `made`): it may post there, as a Coordinator. */
export function authorizedPlace(
  c: Database,
  db: ProjectDb,
  chat: string,
  made: number | null,
  by: By,
): void {
  const capability = chat === db.projectId ? "broadcast" : "post";
  const can = c
    .query<{ x: number }, [string, string]>(
      "SELECT EXISTS(SELECT 1 FROM capabilities WHERE principal_id=?1 AND capability=?2) AS x",
    )
    .get(by.actor, capability)?.x;
  if (can !== 1) throw forbidden();
  senderTx(c, db.projectId, chat, { ...by, role: ROLE }, made);
}

/** A refusal of the agent's right: the Run is lost. */
function lost<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (isKind(e, "forbidden") || isKind(e, "work_rule")) throw gone();
    throw e;
  }
}

/** The Request of Shape Run `run` while the Run is live at fence `fence`. */
export function liveShape(
  c: Database,
  db: ProjectDb,
  run: ShapeRun,
  fence: number,
  by: By,
  session: string,
): Request {
  sameDevice(c, by, session, run);
  const r = requestTx(c, run.request_id);
  if (r === null) throw gone();
  const b = { repo: run.repo, url: run.url, base: run.base, profiles: run.profiles };
  if (
    fence !== run.request_rev ||
    run.state !== "running" ||
    run.lease_until <= by.now ||
    r.rev !== fence ||
    r.state !== "shaping" ||
    r.cancel_pending ||
    r.origin !== null ||
    !bound(c, b, r.origin === null)
  ) {
    throw gone();
  }
  lost(() => coordinatorDevice(c, by, session));
  lost(() => authorized(c, db, r, by));
  return r;
}

function replay(
  c: Database,
  db: ProjectDb,
  by: By,
  session: string,
  key: string,
  digest: Uint8Array,
): ClaimedShape | null {
  const device = deviceTx(c, by.actor, session, by.now);
  if (device === null) throw forbidden();
  const saved = c
    .query<{ id: string; claim_digest: Uint8Array }, [string, string]>(
      "SELECT id,claim_digest FROM work_shape_runs WHERE device_id=?1 AND claim_key=?2",
    )
    .get(device, key);
  if (saved === null) return null;
  if (!sameBytes(saved.claim_digest, digest)) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  const run = findShapeRun(c, saved.id);
  if (run === null) throw gone();
  const request = liveShape(c, db, run, run.request_rev, by, session);
  return snapshot(c, run, request);
}

/** Validate even an empty poll before advertising Coordinator availability. */
export function workShapeRunner(db: ProjectDb, by: By, session: string): void {
  read(db, (c) => {
    coordinatorDevice(c, by, session);
  });
}

export function workShapeRun(db: ProjectDb, id: string): ShapeRun | null {
  return read(db, (c) => findShapeRun(c, id));
}

export function workShapeClaimAgain(
  db: ProjectDb,
  by: By,
  session: string,
  key: string,
  digest: Uint8Array,
): ClaimedShape | null {
  return read(db, (c) =>
    transaction(c, "DEFERRED", (tx) =>
      replay(tx, db, { ...by, now: clock(db) }, session, key, digest),
    ),
  );
}

/** Claim Request `req` (at revision `rev`) to shape, as `ask` says; null when it is not offered to this claim. */
export function workShapeClaim(
  db: ProjectDb,
  req: string,
  rev: number,
  asked: By,
  ask: ShapeClaim,
  post: Post,
): ClaimedShape | null {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const again = replay(tx, db, by, ask.session, ask.key, ask.digest);
      if (again !== null || projectPauseTx(tx) !== null) return again;
      // A device may shape several Requests at once: its machine's limit
      // bounds how many (one Request is shaped by one Run).
      const device = coordinatorDevice(tx, by, ask.session);
      const r = requestTx(tx, req);
      if (r === null) throw new StoreError({ kind: "not_found" });
      const b = ask.binding;
      if (!bound(tx, b, r.origin === null)) return null;
      if (r.origin !== null)
        throw new StoreError({ kind: "work_rule", message: delegation.CONSENT_REQUIRED });
      peerWriting(tx, r.id);
      const d = inbound(tx, r.id);
      if (d !== null) {
        const onlyProfile = tx
          .query<{ x: number | null }, [string, string | null]>(
            "SELECT json_array_length(?1)=1 AND json_extract(?1,'$[0].name')=?2 AS x",
          )
          .get(b.profiles, d.profile)?.x;
        if (d.repo !== b.repo || d.url !== b.url || d.branch !== b.base || onlyProfile !== 1)
          return null;
      }
      atRev(r.rev, rev);
      authorized(tx, db, r, by);
      const pending = getShape(tx, req);
      let offered: boolean;
      if (pending !== null) offered = r.state === "shaping" && pending.status === "ready";
      else if (r.state === "shaping" && r.spec_rev === 0) {
        offered =
          tx
            .query<{ x: number }, [string, number]>(
              `SELECT EXISTS(SELECT 1 FROM work_tickets WHERE request_id=?1
                        AND (?2 OR state NOT IN ('cancelled','superseded'))) AS x`,
            )
            .get(r.id, r.origin === null ? 1 : 0)?.x !== 1;
      } else offered = r.state === "inbox";
      // A Request that waits for approval is never offered: no agent reads it before a person does.
      if (!offered || r.cancel_pending || r.approval === "pending") return null;
      tx.query(
        `INSERT INTO work_shapes(request_id,status) VALUES (?1,'running')
                ON CONFLICT(request_id) DO UPDATE SET status='running'`,
      ).run(r.id);
      tx.query(
        `INSERT INTO work_shape_runs(id,request_id,request_rev,agent_id,device_id,lease_until,
                 state,repo,url,base,profiles,claim_key,claim_digest)
                 VALUES (?1,?2,?3,?4,?5,?6,'running',?7,?8,?9,?10,?11,?12)`,
      ).run(
        ask.id,
        r.id,
        r.rev + 1,
        by.actor,
        device,
        by.now + LEASE_MS,
        b.repo,
        b.url,
        b.base,
        b.profiles,
        ask.key,
        ask.digest,
      );
      const line = lineTx(db, tx, post, null, [...post.msg.body].length);
      record(tx, r, "shaping", by, "shape_claim", null, line);
      const runner = runnerTx(tx, by.actor, device);
      if (runner === null) throw gone();
      saveSource(tx, {
        run: ask.id,
        kind: "request",
        item: r.id,
        agent: by.actor,
        device,
        machine: ask.machine,
        mode: "plain",
        family: runner.family,
        provider: ask.provider,
        at: by.now,
      });
      journal(tx, r.id, r.rev + 1, ask.id);
      const run = findShapeRun(tx, ask.id);
      const request = requestTx(tx, r.id);
      if (run === null || request === null) throw gone();
      const handoff = snapshot(tx, run, request);
      bind(tx, r.id, ask.id);
      return handoff;
    }),
  );
}

/** Keep Shape Run `id` (fence `fence`) for another lease; the time it holds until. */
export function workShapeRenew(
  db: ProjectDb,
  id: string,
  fence: number,
  asked: By,
  session: string,
): number {
  return write(db, (c) =>
    immediate(c, (tx) => {
      const by: By = { ...asked, now: clock(db) };
      const run = findShapeRun(tx, id);
      if (run === null) throw gone();
      liveShape(tx, db, run, fence, by, session);
      const until = by.now + LEASE_MS;
      tx.query("UPDATE work_shape_runs SET lease_until=?2 WHERE id=?1").run(id, until);
      return until;
    }),
  );
}

/** The Shape Runs whose lease ended by `now`, the oldest first (64 at most). */
export function workShapeOverdue(db: ProjectDb, now: number): ShapeRun[] {
  return read(db, (c) =>
    c
      .query<{ id: string }, [number]>(
        "SELECT id FROM work_shape_runs WHERE state='running' AND lease_until<=?1 ORDER BY lease_until LIMIT 64",
      )
      .all(now)
      .flatMap(({ id }) => findShapeRun(c, id) ?? []),
  );
}
