/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /v1/worker/projects/{p}/repos/{name}/ci/base` (no Rust counterpart):
// the machine's CI watcher reports what it saw at the head of the repository's
// base branch, green or red. The machine acts for its account, which must own
// or administer the project. The server keeps the state and, on red, opens one
// urgent Request "fix main" for the red period (none for a repeated red); on
// green it clears the state and cancels that Request when nobody has taken it.
// A 'rerun' report (the failed jobs of the head are being rerun once) only
// makes or refreshes the hold that stops the Queue of the base; the next green
// or red report removes it. The answer says what the report changed.

import { ApiError, CiBaseReport, parseGitHubRepo, ulid } from "@hitmeup/proto";
import {
  type CiBase,
  type CiPlan,
  type CiReport,
  ciBase,
  ciBaseReport,
  ciNext,
} from "@hitmeup/store/src/project/ci-base.ts";
import { ciRerunReport } from "@hitmeup/store/src/project/ci-base-rerun.ts";
import { projectSettings } from "@hitmeup/store/src/project/settings.ts";
import { workRequest } from "@hitmeup/store/src/project/work.ts";
import { workerTeamGroup } from "@hitmeup/store/src/project/work-issues.ts";
import { workRepoLink } from "@hitmeup/store/src/project/work-repo-link.ts";
import type { Context } from "hono";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { groupChat } from "../messaging/chat.ts";
import type { InProject } from "../projects.ts";
import { codeFor } from "../routes/work-requests.ts";
import { name } from "../routes/work-setup.ts";
import { type AppState, now as stNow } from "../state.ts";
import { ciLogUrl, FIX_MAIN, fixMainText } from "../work/base-ci.ts";
import * as work from "../work/core.ts";
import { splitRequest } from "../work/split.ts";
import { adminOf } from "./groupers.ts";
import { covers } from "./main-check.ts";

/**
 * What a report may need to write: the Request of a new red period (in the
 * group of the repository's worker team, else `#all`), and the cancel of the
 * Request of the period that ends. The store uses them only when it must.
 */
function plan(st: AppState, ip: InProject, prev: CiBase | null, next: CiBase, now: number): CiPlan {
  const was = prev?.state === "red" && prev.branch === next.branch;
  let open: CiPlan["open"] = null;
  if (next.state === "red" && !was) {
    const team = workerTeamGroup(ip.db, next.repo);
    const chat = groupChat(ip, team === null ? "#all" : `#${team.name}`);
    const [title, text] = splitRequest(FIX_MAIN, fixMainText(next));
    const code = codeFor(ip, null, title);
    const said = `Request ${code}: ${title}. The base branch ${next.branch} is red.`;
    const post = work.line(ip, chat, null, said, st.msgLimits, now);
    // The line is urgent like the Request: something stops the project.
    const urgent = { ...post, msg: { ...post.msg, priority: "urgent" as const } };
    open = {
      request: { id: ulid(), code, title, text, chat_id: chat.id, priority: "urgent" },
      post: urgent,
    };
  }
  let close: CiPlan["close"] = null;
  const id = prev?.request_id ?? null;
  const r = next.state === "green" && was && id !== null ? workRequest(ip.db, id) : null;
  // Only a Request nobody took is cancelled (the store checks again, in the write).
  if (r !== null && r.state === "inbox") {
    try {
      const [, chat] = work.request(ip, r.id);
      const body = `${r.code}: Inbox → Cancelled. The base branch ${next.branch} is green again.`;
      const post = work.line(ip, chat, r.thread_id, body, st.msgLimits, now);
      close = { post, pending_body: body, tickets: [], body_chars: st.msgLimits.bodyChars };
    } catch {
      // A Request this caller cannot see stays open.
    }
  }
  return { open, close };
}

/** `POST /v1/worker/projects/{p}/repos/{name}/ci/base`. */
export async function base(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, CiBaseReport);
  const n = name(c.req.param("name") ?? "", "name");
  const ip = adminOf(c, st);
  const github = workRepoLink(ip.db, n)?.github;
  const linked = github !== null && github !== undefined && parseGitHubRepo(github) !== undefined;
  // Without a GitHub link only the stand's main check of the project may report.
  const rule = projectSettings(ip.db).main_check;
  if (!linked && (rule === null || !covers(rule, n)))
    throw ApiError.addressNotFound(`GitHub link of repository ${n}`);
  const now = stNow(st);
  if (req.state === "rerun") {
    const held = ciRerunReport(ip.db, { repo: n, branch: req.branch, head_sha: req.head_sha }, now);
    // A refresh of the same hold changes nothing the board shows.
    if (held.fresh) notify(st.hub, ip.project.id);
    return c.json({
      repo: n,
      branch: req.branch,
      state: "rerun",
      head_sha: req.head_sha,
      held: true,
      opened: false,
      closed: false,
    });
  }
  const rep: CiReport = { ...req, state: req.state, repo: n };
  // A stand report's run page is the project route that serves its stored log.
  if (req.source === "stand" && req.state === "red" && req.log !== null)
    rep.run_url = ciLogUrl(ip.project.name, n);
  const prev = ciBase(ip.db, n);
  const lines = plan(st, ip, prev, ciNext(prev, rep, now), now);
  const out = ciBaseReport(ip.db, rep, work.by(ip, now), lines);
  if (out.started || out.ended || out.unheld || out.opened !== null || out.closed !== null)
    notify(st.hub, ip.project.id);
  const b = out.base;
  const request = b.request_id === null ? null : workRequest(ip.db, b.request_id);
  return c.json({
    repo: b.repo,
    branch: b.branch,
    state: b.state,
    head_sha: b.head_sha,
    first_red_sha: b.first_red_sha,
    last_green_sha: b.last_green_sha,
    run_url: b.run_url,
    source: b.source,
    has_log: b.log !== null,
    log_url: b.log === null ? null : ciLogUrl(ip.project.name, b.repo),
    rerun: b.rerun,
    rerun_sha: b.rerun_sha,
    pr_passed: b.pr_passed,
    pr_passed_sha: b.pr_passed_sha,
    held: false,
    request: request === null ? null : { id: request.id, code: request.code, state: request.state },
    opened: out.opened !== null,
    closed: out.closed !== null,
  });
}
