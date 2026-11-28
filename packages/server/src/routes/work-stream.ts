/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET /v1/work-stream` (hitmeup-server routes/work_stream.rs): a browser
// follows work with a read-only event stream. Events: `ready` or `reset`
// first (a reset means read REST again), then `work` with the projects whose
// board, Team or waiting list changed, the board objects that changed, the
// projects with chat changes, and the machines whose catalog changed. A
// cursor (`Last-Event-ID`) belongs to the account and its current grants.

import { ApiError } from "@hitmeup/proto";
import { eventsAfter, firstEventSeq, lastEventSeq } from "@hitmeup/store/src/project/events.ts";
import { workerCatalogRevs } from "@hitmeup/store/src/server/agent-catalog.ts";
import { workerReportStamps } from "@hitmeup/store/src/server/worker-stamps.ts";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import { accountCaller, isLive } from "../auth.ts";
import { subscribe as listen } from "../hub.ts";
import { newSubs } from "../messaging/stream-frames.ts";
import { getProjectDb, resolveMember } from "../projects.ts";
import type { AppState } from "../state.ts";
import { webVersion } from "../web-version.ts";
import { frame } from "../work/core.ts";
import { signal } from "../worker/agents.ts";
import { sharedRevs } from "../worker/machine-agents.ts";
import { chatChanged, enter, inspect, Position } from "./work-stream-position.ts";

const RECHECK_MS = 10_000;
const KEEP_ALIVE_MS = 15_000;
const PAGE = 128;

type Json = Record<string, unknown>;

interface Step {
  kind: string | null;
  projects: string[];
  again: string[];
  objects: Json[];
  chat: string[];
  machines: string[];
}

const nothing = (kind: string | null, projects: string[] = [], machines: string[] = []): Step => ({
  kind,
  projects,
  again: [],
  objects: [],
  chat: [],
  machines,
});

function pick(m: Map<string, string>, target: string | null): Map<string, string> {
  if (target === null) return new Map(m);
  const v = m.get(target);
  return v === undefined ? new Map() : new Map([[target, v]]);
}

const sameMap = (a: Map<string, string>, b: Map<string, string>) =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

/** `GET /v1/work-stream`. */
export function subscribe(c: Context, st: AppState): Response {
  const who = accountCaller(c.req.raw.headers, st);
  const release = enter(who.credential);
  if (release === null) throw ApiError.rateLimited(5);
  let resume = c.req.header("Last-Event-ID") ?? null;
  let web: string | null = webVersion(st.config.web_assets);
  const agentsSignal = signal(who.account_id);
  const pos = new Position();
  let first = true;
  const live = () => isLive(st, who);
  const auth = () => ApiError.authInvalid();

  const step = (target: string | null, catchUp: boolean): Step => {
    const wasFirst = first;
    first = false;
    const resumeId = resume;
    resume = null;
    const grantsOnly = target === null && !catchUp;
    if ((wasFirst || target === null) && !live()) throw auth();
    const old = pick(pos.grants, target);
    const oldSetup = pick(pos.setup, target);
    inspect(st, who, target, pos);
    const machines: string[] = [];
    if (target === null) {
      // The agent catalogs of the machines the account sees: those whose revision moved, or that are gone.
      const revs = workerCatalogRevs(st.db, who.account_id);
      for (const [k, v] of sharedRevs(st.db, st.projects, who)) revs.set(k, v);
      for (const [id, rev] of revs) if (pos.machines.get(id) !== rev) machines.push(id);
      for (const id of pos.machines.keys()) if (!revs.has(id)) machines.push(id);
      pos.machines = revs;
      // A changed report of the account's own machines, also of one that serves no project.
      const stamps = workerReportStamps(st.db, who.account_id);
      for (const [id, stamp] of stamps)
        if (pos.reports.get(id) !== stamp && !machines.includes(id)) machines.push(id);
      pos.reports = stamps;
    }
    if (wasFirst || !sameMap(old, pick(pos.grants, target))) {
      if (target !== null && !live()) throw auth();
      const resumed = wasFirst && resumeId !== null && pos.resume(resumeId, who.account_id);
      if (!wasFirst) {
        for (const id of pos.grants.keys())
          pos.seq[id] = lastEventSeq(getProjectDb(st.projects, id));
      }
      const reset = !wasFirst || (resumeId !== null && !resumed);
      return {
        ...nothing(reset ? "reset" : "ready"),
        again: resumed ? [...pos.grants.keys()] : [],
      };
    }
    const changed = [...pick(pos.setup, target)]
      .filter(([id, v]) => oldSetup.get(id) !== v)
      .map(([id]) => id);
    if (grantsOnly)
      return nothing(changed.length > 0 || machines.length > 0 ? "work" : null, changed, machines);
    const subs = newSubs();
    for (const id of pos.grants.keys()) subs.projects.add(id);
    const ids = target !== null ? [target] : [...pos.grants.keys()];
    const out: Step = nothing(null, changed, machines);
    for (const id of ids) {
      if (!pos.grants.has(id)) continue;
      const ip = resolveMember(st.db, st.projects, who.account_id, id);
      if (ip === null) continue;
      const after = pos.seq[id] ?? 0;
      if (after + 1 < firstEventSeq(ip.db)) {
        if (!live()) throw auth();
        pos.seq[id] = lastEventSeq(ip.db);
        return nothing("reset");
      }
      const events = eventsAfter(ip.db, after, PAGE);
      if (events.length === PAGE) out.again.push(id);
      let visible = false;
      let chatVisible = false;
      for (const e of events) {
        pos.seq[id] = e.seq;
        chatVisible ||= chatChanged(ip, e.kind, e.object_id, e.payload);
        if (e.kind === "work.updated") {
          const f = frame(ip, subs, e.payload);
          if (f !== null) {
            visible = true;
            if (out.objects.length === 16) out.objects.shift();
            const d = f[1] as Json;
            out.objects.push({
              project: id,
              kind: d.kind,
              name: d.name,
              state: d.state,
              rev: d.rev,
            });
          }
        }
        // New activity of a Run: the page reads its Ticket and card again; no object.
        if (e.kind === "work.activity" && frame(ip, subs, e.payload) !== null) visible = true;
        // A worker of this project's team reported a change, or a setting ends a wait.
        if ((e.kind === "work.team" || e.kind === "work.waits") && subs.projects.has(id))
          visible = true;
      }
      if (chatVisible) out.chat.push(id);
      if (visible && !out.projects.includes(id)) out.projects.push(id);
    }
    const any = out.projects.length > 0 || out.chat.length > 0 || out.machines.length > 0;
    if (any && !live()) throw auth();
    return { ...out, kind: any ? "work" : null };
  };

  c.header("Cache-Control", "no-store, no-transform");
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (s) => {
    const queue: string[] = [];
    const pending: string[] = [];
    let wake: (() => void) | null = null;
    const stop = listen(st.hub, (id) => {
      queue.push(id);
      wake?.();
    });
    s.onAbort(() => wake?.());
    let recheckAt = Date.now() + RECHECK_MS;
    let lastWrite = Date.now();
    try {
      while (!s.aborted && !st.stopping) {
        let target: string | null;
        let catchUp = false;
        if (first) target = null;
        else if (Date.now() >= recheckAt) {
          recheckAt = Date.now() + RECHECK_MS;
          target = null;
        } else if (pending.length > 0) target = pending.pop() ?? null;
        else if (queue.length > 0) {
          const id = queue.shift() ?? "";
          if (id === agentsSignal || id.startsWith("agents/")) target = null;
          else if (id !== "" && pos.grants.has(id)) target = id;
          else if (id !== "") continue;
          else target = null;
          // Many signals at once: one full check covers them.
          if (queue.length > 64) {
            queue.length = 0;
            catchUp = true;
            target = null;
          }
        } else {
          await new Promise<void>((done) => {
            const wait = Math.max(Math.min(recheckAt, lastWrite + KEEP_ALIVE_MS) - Date.now(), 0);
            const t = setTimeout(done, wait);
            wake = () => {
              clearTimeout(t);
              done();
            };
          });
          wake = null;
          if (Date.now() - lastWrite >= KEEP_ALIVE_MS && !s.aborted) {
            await s.write(": keep-alive\n\n");
            lastWrite = Date.now();
          }
          continue;
        }
        let r: Step;
        try {
          r = step(target, catchUp);
        } catch (e) {
          const name =
            e instanceof ApiError && e.code === "auth.invalid" ? "access" : "unavailable";
          // When the first check fails, this is the first event of the connection: it still names the web version.
          const data = web === null ? {} : { web_version: web };
          await s.writeSSE({ event: name, data: JSON.stringify(data) });
          break;
        }
        pending.push(...r.again);
        if (r.kind === null) continue;
        const data: Json = { projects: r.projects, objects: r.objects, chat_projects: r.chat };
        // The account's machines whose agent catalog changed (or that were revoked).
        if (r.machines.length > 0) data.machines = r.machines;
        // The first event of each connection names the version of the web files.
        if (r.kind === "ready" || r.kind === "reset") {
          data.web_version = web ?? webVersion(st.config.web_assets);
          web = null;
        }
        await s.writeSSE({ event: r.kind, id: pos.id(who.account_id), data: JSON.stringify(data) });
        lastWrite = Date.now();
      }
    } finally {
      stop();
      release();
    }
  });
}
