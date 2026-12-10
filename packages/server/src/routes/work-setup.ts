/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What a person who owns or administers the project sets before any Run,
// and every member may read (hitmeup-server routes/work_setup.rs):
// - `PUT /v1/projects/{p}/repos/{name}` `{url, base, author?}`, `GET …/repos`,
//   `PUT …/repos/{name}/author` (the owner only);
// - `PUT …/profiles/{name}` `{repo, checks, full_only?, timeout_s?}` (a new revision
//   each time), `GET …/profiles`, `GET …/profiles/{name}`;
// - `PUT …/runners/{agent}/{device}` `{family?}`, `DELETE` of the same,
//   `GET …/runners`.
// Only a person sets these. A git address and a branch never start with `-`
// (they go on a command line as one argument each).

import { ApiError, GitAuthor, gitAuthorError, work } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { agentDevice } from "@hitmeup/store/src/project/enroll.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import type { Post } from "@hitmeup/store/src/project/work.ts";
import { workTicketById } from "@hitmeup/store/src/project/work.ts";
import { workSetGitAuthor } from "@hitmeup/store/src/project/work-git-authors.ts";
import { workRunsHeld } from "@hitmeup/store/src/project/work-run-retire.ts";
import {
  type Profile,
  type Repo,
  type Runner,
  workAllowRunner,
  workProfile,
  workProfiles,
  workRepo,
  workRepos,
  workRevokeRunner,
  workRunners,
  workSetProfile,
  workSetRepo,
} from "@hitmeup/store/src/project/work-setup.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { notify } from "../hub.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { rfc3339 } from "../secret.ts";
import { type AppState, now as stNow } from "../state.ts";
import { line, ticket } from "../work/core.ts";
import { admit, maintain, reviewRoster } from "../work/queue.ts";
import { linkView } from "../work/repo-link-view.ts";
import { short } from "../work/runs-core.ts";
import { findAgent } from "./agent-views.ts";
import { inProjectAs } from "./reading.ts";

/** The most check commands of a profile, and arguments of one. */
const CHECKS_MAX = 10;
const ARGS_MAX = 32;
/** The time limit of one check: default and bounds, seconds. */
const TIMEOUT = 900;

/** Only a person who owns or administers the project sets these. */
export function admin(ip: InProject): void {
  if (ip.me.kind !== "human" || !isAdmin(ip.me)) {
    throw ApiError.scopeForbidden().withHint(
      "Only a person who owns or administers the project sets repositories, check profiles and Runners.",
    );
  }
}

/** A name of a binding or a profile: 1 to 40 of `a-z`, `0-9`, `-`. */
export function name(raw: string, what: string): string {
  const n = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(n)) {
    throw invalid(
      `\`${what}\` is 1 to 40 characters of a-z, 0-9 and \`-\`, not starting with \`-\`.`,
    );
  }
  return n;
}

/** One argument of a command line that a value from the API becomes: bounded, no control character, never an option. */
export function argument(raw: string, what: string, max: number): string {
  const s = raw.trim();
  if (s === "" || [...s].length > max || s.startsWith("-") || /\p{Cc}/u.test(s)) {
    throw invalid(
      `\`${what}\` is 1 to ${max} characters, with no control character, not starting with \`-\`.`,
    );
  }
  return s;
}

/**
 * A binding as the API shows it: with its GitHub link and landing mode when it
 * has them. The working folder is a path on the owner's machine, shown to the
 * people who may set it (the owner and the admins) and to no one else.
 */
const repoView = (ip: InProject, r: Repo) => ({
  name: r.name,
  url: r.url,
  base: r.base,
  set_at: rfc3339(r.set_at),
  author: r.author,
  ...linkView(ip.db, r.name, ip.me.kind === "human" && isAdmin(ip.me)),
});

export function profileView(p: Profile): Record<string, unknown> {
  let checks: unknown = [];
  try {
    checks = JSON.parse(p.checks);
  } catch {
    checks = [];
  }
  return {
    name: p.name,
    rev: p.rev,
    repo: p.repo,
    checks,
    full_only: p.full_only,
    timeout_s: p.timeout_s,
    sha256: p.sha256,
    set_at: rfc3339(p.set_at),
  };
}

function runnerView(ip: InProject, r: Runner) {
  return {
    agent: principal(ip.db, r.agent_id)?.name ?? null,
    agent_id: r.agent_id,
    device_id: r.device_id,
    device: agentDevice(ip.db, r.device_id)?.name ?? null,
    family: r.family,
    allowed_at: rfc3339(r.allowed_at),
  };
}

const RepoReq = z.object({ author: GitAuthor.nullish(), url: z.string(), base: z.string() });

/** `PUT /v1/projects/{p}/repos/{name}`. */
export async function setRepo(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, RepoReq);
  const n = name(c.req.param("name") ?? "", "name");
  const url = argument(req.url, "url", 500);
  const base = argument(req.base, "base", 100);
  const ip = inProjectAs(c, st);
  admin(ip);
  const now = stNow(st);
  const r = workSetRepo(ip.db, n, url, base, req.author ?? null, ip.me.id, now);
  maintain(ip.project.id, "admit Queue", () => admit(ip.project, ip.db, st.msgLimits, now));
  notify(st.hub, ip.project.id);
  return c.json(repoView(ip, r));
}

/** `PUT /v1/projects/{p}/repos/{name}/author`: the owner sets the Git author of a binding. */
export async function setAuthor(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, RepoReq);
  const author = req.author;
  if (author === undefined || author === null) throw invalid("Enter both Git author fields.");
  const bad = gitAuthorError(author);
  if (bad !== undefined) throw invalid(bad);
  const ip = inProjectAs(c, st);
  if (ip.me.kind !== "human" || ip.me.role !== "owner") throw ApiError.scopeForbidden();
  const repo = workSetGitAuthor(
    ip.db,
    c.req.param("name") ?? "",
    req.url,
    req.base,
    author,
    ip.me.id,
    stNow(st),
  );
  notify(st.hub, ip.project.id);
  return c.json(repoView(ip, repo));
}

/** `GET /v1/projects/{p}/repos`. */
export async function repos(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  return c.json({ items: workRepos(ip.db).map((r) => repoView(ip, r)) });
}

const ProfileReq = z
  .object({
    repo: z.string(),
    /** The commands, each a list of arguments. */
    checks: z.array(z.array(z.string())),
    full_only: z.array(z.number().int().nonnegative()).default([]),
    timeout_s: z.number().int().nullish(),
  })
  .refine(
    ({ checks, full_only }) =>
      full_only.every((position) => position < checks.length) &&
      new Set(full_only).size === full_only.length,
    { path: ["full_only"], message: "Use distinct zero-based positions within checks." },
  );

export function validateChecks(checks: readonly (readonly string[])[], timeout: number): void {
  if (timeout < 10 || timeout > 7200) throw invalid("`timeout_s` is 10 to 7200.");
  // None is a profile too: the builder and the reviewer run the tests.
  if (checks.length > CHECKS_MAX) throw invalid(`\`checks\` is 0 to ${CHECKS_MAX} commands.`);
  const bytes = (a: string) => new TextEncoder().encode(a).length;
  for (const c of checks) {
    const fine =
      c.length >= 1 &&
      c.length <= ARGS_MAX &&
      c.every((a) => bytes(a) <= 500 && !a.includes("\0")) &&
      (c[0] ?? "").trim() !== "";
    if (!fine)
      throw invalid(
        `Each check is a command of 1 to ${ARGS_MAX} arguments, each at most 500 bytes.`,
      );
  }
}

/** `PUT /v1/projects/{p}/profiles/{name}`. */
export async function setProfile(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, ProfileReq);
  const n = name(c.req.param("name") ?? "", "name");
  const repo = name(req.repo, "repo");
  const timeout = req.timeout_s ?? TIMEOUT;
  validateChecks(req.checks, timeout);
  const ip = inProjectAs(c, st);
  admin(ip);
  try {
    const p = workSetProfile(
      ip.db,
      n,
      repo,
      JSON.stringify(req.checks),
      timeout,
      ip.me.id,
      stNow(st),
      req.full_only,
    );
    notify(st.hub, ip.project.id);
    return c.json(profileView(p));
  } catch (e) {
    if (isKind(e, "not_found")) throw ApiError.addressNotFound(`repository ${repo}`);
    throw e;
  }
}

/** `GET /v1/projects/{p}/profiles`. */
export async function profiles(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  return c.json({ items: workProfiles(ip.db).map(profileView) });
}

/** `GET /v1/projects/{p}/profiles/{name}`: its newest revision. */
export async function profile(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  const n = c.req.param("name") ?? "";
  const p = workProfile(ip.db, n, null);
  if (p === null) throw ApiError.addressNotFound(`profile ${n}`);
  const r = workRepo(ip.db, p.repo);
  return c.json({ ...profileView(p), repo_binding: r === null ? null : repoView(ip, r) });
}

const RunnerReq = z.object({ family: z.string().nullish() });

/** `PUT /v1/projects/{p}/runners/{agent}/{device}`. */
export async function allowRunner(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, RunnerReq);
  const family =
    req.family === undefined || req.family === null ? null : name(req.family, "family");
  const ip = inProjectAs(c, st);
  admin(ip);
  const a = c.req.param("agent") ?? "";
  const agent = findAgent(ip, a);
  const d = (c.req.param("device") ?? "").toUpperCase();
  try {
    const r = workAllowRunner(ip.db, agent.id, d, family, ip.me.id, stNow(st));
    notify(st.hub, ip.project.id);
    return c.json(runnerView(ip, r));
  } catch (e) {
    if (isKind(e, "device_revoked")) {
      throw ApiError.addressNotFound(`device ${d} of ${a} (enrolled and not revoked)`);
    }
    throw e;
  }
}

/** `DELETE /v1/projects/{p}/runners/{agent}/{device}`. */
export async function revokeRunner(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  admin(ip);
  const agent = findAgent(ip, c.req.param("agent") ?? "");
  const d = (c.req.param("device") ?? "").toUpperCase();
  const now = stNow(st);
  const limits = st.msgLimits;
  // The Runs the device holds end with the revoke: a line for each, where the person who revokes may write.
  const lines: [string, Post][] = [];
  for (const r of workRunsHeld(ip.db, agent.id, d)) {
    const t = workTicketById(ip.db, r.ticket_id);
    if (t === null) continue;
    const stage = r.purpose === "review" ? "Review" : "Running → Ready";
    const body = `${work.ticketName(t.code, t.n)}: ${stage}. Run ${short(r.id)}: its device may not run any more.`;
    try {
      const [, , chat] = ticket(ip, t.request_id, t.n);
      lines.push([r.id, line(ip, chat, t.thread_id, body, limits, now)]);
    } catch {
      // No line where the person may not write.
    }
  }
  const was = workRevokeRunner(ip.db, agent.id, d, ip.me.id, lines, limits.bodyChars, now);
  maintain(ip.project.id, "review roster", () => reviewRoster(ip.project, ip.db, limits, now, ip));
  notify(st.hub, ip.project.id);
  return c.json({ revoked: was });
}

/** `GET /v1/projects/{p}/runners`. */
export async function runners(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  return c.json({ items: workRunners(ip.db, null).map((r) => runnerView(ip, r)) });
}
