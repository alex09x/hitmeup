/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Request-making part of flaky-test reports, shared by the Queue route
// (`queue/flaky`) and the worker route (`ci/flaky`): one mark and one Request
// per distinct test (in the group of the repository's worker team, else a
// group of the caller, else `#all`). A test that is marked already is only
// counted.

import { oneLine, ulid } from "@hitmeup/proto";
import { seatsOf } from "@hitmeup/store/src/project/chat-list.ts";
import { listGroups } from "@hitmeup/store/src/project/groups.ts";
import { workMarkFlaky } from "@hitmeup/store/src/project/work-flaky.ts";
import { workerTeamGroup } from "@hitmeup/store/src/project/work-issues.ts";
import { z } from "zod";
import { groupChat } from "../messaging/chat.ts";
import type { InProject } from "../projects.ts";
import { codeFor } from "../routes/work-requests.ts";
import { type AppState, now as stNow } from "../state.ts";
import * as work from "./core.ts";

export const TEST_MAX = 200;

/** The `tests` list of a flaky report. */
export const FlakyTests = z
  .array(
    z.object({
      name: z.string().min(1).max(TEST_MAX),
      /** The failing check (job) the test belongs to. */
      check: z.string().max(200).nullish(),
    }),
  )
  .min(1)
  .max(20);

export type FlakyTest = z.infer<typeof FlakyTests>[number];

/**
 * The group the Request is made in: the group of the repository's worker
 * team; else a group the caller has a seat in (an agent may not post to
 * `#all` without the `broadcast` capability); else `#all`.
 */
function homeChat(ip: InProject, repo: string) {
  const team = workerTeamGroup(ip.db, repo);
  if (team !== null) return groupChat(ip, `#${team.name}`);
  const seats = new Set(seatsOf(ip.db, ip.me.id).map((s) => s.group_id));
  const own = listGroups(ip.db).find((g) => seats.has(g.id) && g.archived_at === null);
  return groupChat(ip, own === undefined ? "#all" : `#${own.name}`);
}

export interface FlakyItem {
  test: string;
  created: boolean;
  seen: number;
  request: string | null;
  request_id: string | null;
}

/**
 * Marks each distinct test of `tests` as flaky on `repo`; the first mark makes
 * the Request, whose text `text(name, check)` gives. `ticket` is kept on the mark.
 */
export function makeFlakyRequests(
  st: AppState,
  ip: InProject,
  repo: string,
  ticket: string | null,
  tests: FlakyTest[],
  text: (name: string, check: string | null) => string,
): { items: FlakyItem[]; made: boolean } {
  const chat = homeChat(ip, repo);
  const items: FlakyItem[] = [];
  let made = false;
  const seen = new Set<string>();
  for (const t of tests) {
    const name = oneLine(t.name);
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    const now = stNow(st);
    const title = `Flaky test: ${name}`.slice(0, 150);
    const code = codeFor(ip, null, title);
    const post = work.line(
      ip,
      chat,
      null,
      `Request ${code}: flaky test ${name}`,
      st.msgLimits,
      now,
    );
    const body = text(name, t.check ? oneLine(t.check) : null);
    const res = workMarkFlaky(
      ip.db,
      repo,
      name,
      ticket,
      work.by(ip, now),
      { id: ulid(), code, title, text: body, chat_id: chat.id },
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
  return { items, made };
}
