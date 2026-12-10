/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Flaky tests, as the Queue device of a repository reports them (no Rust
// counterpart): `POST …/queue/flaky` `{repo, ticket, pr_url?, tests}`. A test
// whose failed CI job passed on the one rerun of the same commit is marked
// flaky, and the first mark makes the test's one Request (in the group of the
// repository's worker team, else `#all`). A test that is marked already is
// only counted, so a Ticket that reports it twice, or another Ticket, makes
// no second Request.

import { oneLine, ulid } from "@hitmeup/proto";
import { seatsOf } from "@hitmeup/store/src/project/chat-list.ts";
import { listGroups } from "@hitmeup/store/src/project/groups.ts";
import { workMarkFlaky } from "@hitmeup/store/src/project/work-flaky.ts";
import { workerTeamGroup } from "@hitmeup/store/src/project/work-issues.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { groupChat } from "../messaging/chat.ts";
import type { InProject } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import * as work from "../work/core.ts";
import { mine } from "./work-queue-groups.ts";
import { codeFor } from "./work-requests.ts";

const TEST_MAX = 200;

const Req = z.object({
  repo: z.string(),
  /** The Ticket the failure was seen on, as the Queue names it (`site#1`). */
  ticket: z.string().max(200).nullish(),
  pr_url: z.string().max(500).nullish(),
  tests: z
    .array(
      z.object({
        name: z.string().min(1).max(TEST_MAX),
        /** The failing check (job) the test belongs to. */
        check: z.string().max(200).nullish(),
      }),
    )
    .min(1)
    .max(20),
});

/**
 * The group the Request is made in: the group of the repository's worker
 * team; else a group the Queue agent has a seat in (an agent may not post to
 * `#all` without the `broadcast` capability); else `#all`.
 */
function homeChat(ip: InProject, repo: string) {
  const team = workerTeamGroup(ip.db, repo);
  if (team !== null) return groupChat(ip, `#${team.name}`);
  const seats = new Set(seatsOf(ip.db, ip.me.id).map((s) => s.group_id));
  const own = listGroups(ip.db).find((g) => seats.has(g.id) && g.archived_at === null);
  return groupChat(ip, own === undefined ? "#all" : `#${own.name}`);
}

/** `POST /v1/projects/{p}/queue/flaky`. */
export async function flakyRoute(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, Req);
  const { ip, r } = mine(c, st, req.repo);
  const chat = homeChat(ip, r.name);
  const items: Record<string, unknown>[] = [];
  let made = false;
  const seen = new Set<string>();
  for (const t of req.tests) {
    const name = oneLine(t.name);
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    const now = stNow(st);
    const title = `Flaky test: ${name}`.slice(0, 150);
    const code = codeFor(ip, null, title);
    const text = [
      `The test "${name}" failed in CI and passed when the failed jobs were rerun on the same commit.`,
      t.check ? `Check: ${oneLine(t.check)}` : "",
      req.ticket ? `Seen on Ticket: ${oneLine(req.ticket)}` : "",
      req.pr_url ? `Pull request: ${req.pr_url}` : "",
    ]
      .filter((l) => l !== "")
      .join("\n");
    const post = work.line(
      ip,
      chat,
      null,
      `Request ${code}: flaky test ${name}`,
      st.msgLimits,
      now,
    );
    const res = workMarkFlaky(
      ip.db,
      r.name,
      name,
      req.ticket ?? null,
      work.by(ip, now),
      { id: ulid(), code, title, text, chat_id: chat.id },
      post,
    );
    if (res.mark.created) made = true;
    items.push({
      test: name,
      created: res.mark.created,
      seen: res.mark.seen,
      request: res.request?.code ?? null,
      request_id: res.mark.request_id,
    });
  }
  if (made) notify(st.hub, ip.project.id);
  return c.json({ items });
}
