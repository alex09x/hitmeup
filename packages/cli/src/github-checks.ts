/*
 * hitmeup — GitHub branch rules and commit checks
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { z } from "zod";
import { GithubError } from "./github.ts";

export interface CheckApp {
  context: string;
  app: number;
}

export interface BranchRules {
  protected: boolean;
  requiredChecks: string[];
  requiredCheckApps?: CheckApp[];
  requiredPullRequest: boolean;
}

export type CheckState =
  | { state: "pending"; failing: string[] }
  | { state: "green"; failing: string[] }
  | { state: "red"; failing: string[] };

type Request = (
  method: string,
  path: string,
  body?: unknown,
  okStatuses?: number[],
) => Promise<{ status: number; json: unknown }>;

const PER_PAGE = 100;
const MAX_PAGES = 100;
const OK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);
const contextName = z.string().min(1);
const protection = z.object({
  required_status_checks: z
    .object({
      contexts: z.array(contextName).optional(),
      checks: z
        .array(z.object({ context: contextName, app_id: z.number().int().nullish() }))
        .optional(),
    })
    .nullish(),
  required_pull_request_reviews: z.unknown().optional(),
});
const rule = z.object({ type: z.string(), parameters: z.unknown().optional() });
const requiredParameters = z.object({
  required_status_checks: z.array(
    z.object({ context: contextName, integration_id: z.number().int().nullish() }),
  ),
});
const runs = z.object({
  check_runs: z.array(
    z.object({
      name: contextName,
      status: z.string(),
      conclusion: z.string().nullable(),
      app: z.object({ id: z.number().int() }).nullish(),
    }),
  ),
});
const statuses = z.object({
  statuses: z.array(z.object({ context: contextName, state: z.string() })),
});

function read<S extends z.ZodType>(schema: S, json: unknown, path: string): z.output<S> {
  const data = schema.safeParse(json);
  if (!data.success) throw new GithubError(`GitHub GET ${path}: invalid response`, 200);
  return data.data;
}

export function githubChecks(call: Request, repo: string) {
  async function* pages<T>(path: string, items: (json: unknown) => T[]): AsyncGenerator<T> {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await call("GET", `${path}?per_page=${PER_PAGE}&page=${page}`);
      const list = items(r.json);
      yield* list;
      if (list.length < PER_PAGE) return;
    }
    throw new GithubError(`GitHub GET ${path}: too many pages`, 200);
  }

  async function branchRules(branch: string): Promise<BranchRules> {
    const names = new Set<string>();
    const apps: CheckApp[] = [];
    const add = (context: string, app?: number | null) => {
      names.add(context);
      if (app != null && app > 0 && !apps.some((r) => r.context === context && r.app === app))
        apps.push({ context, app });
    };
    let isProtected = false;
    let requiredPullRequest = false;
    const path = `/repos/${repo}/branches/${encodeURIComponent(branch)}/protection`;
    const prot = await call("GET", path, undefined, [404]);
    if (prot.status === 404) {
      // A missing classic protection rule is normal. Other 404s can hide access failures.
      if ((prot.json as { message?: unknown } | null)?.message !== "Branch not protected")
        throw new GithubError(`GitHub GET ${path}: 404 could not read branch protection`, 404);
    } else {
      const j = read(protection, prot.json, path);
      isProtected = true;
      for (const c of j.required_status_checks?.contexts ?? []) add(c);
      for (const c of j.required_status_checks?.checks ?? []) add(c.context, c.app_id);
      requiredPullRequest = j.required_pull_request_reviews != null;
    }

    const effective = `/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`;
    for await (const r of pages(effective, (json) => read(z.array(rule), json, effective))) {
      if (r.type === "required_status_checks") {
        isProtected = true;
        const params = read(requiredParameters, r.parameters, effective);
        for (const c of params.required_status_checks) add(c.context, c.integration_id);
      } else if (r.type === "pull_request") {
        isProtected = true;
        requiredPullRequest = true;
      }
    }
    return {
      protected: isProtected,
      requiredChecks: [...names],
      ...(apps.length > 0 ? { requiredCheckApps: apps } : {}),
      requiredPullRequest,
    };
  }

  async function* checks(sha: string) {
    const prefix = `/repos/${repo}/commits/${encodeURIComponent(sha)}`;
    const runPath = `${prefix}/check-runs`;
    for await (const c of pages(runPath, (json) => read(runs, json, runPath).check_runs)) {
      yield {
        name: c.name,
        app: c.app?.id,
        status: false,
        pending: c.status !== "completed",
        ok: OK_CONCLUSIONS.has(c.conclusion ?? ""),
      };
    }
    const statusPath = `${prefix}/status`;
    for await (const s of pages(statusPath, (json) => read(statuses, json, statusPath).statuses)) {
      yield {
        name: s.context,
        app: undefined,
        status: true,
        pending: s.state === "pending",
        ok: s.state === "success",
      };
    }
  }

  async function checkReport(
    sha: string,
    required: string[],
    apps: CheckApp[] = [],
  ): Promise<CheckState & { waiting: string[] }> {
    const failing = new Set<string>();
    const pending = new Set<string>();
    const seen = new Set<string>();
    const seenApps = new Set<CheckApp>();
    for await (const c of checks(sha)) {
      if (required.length > 0 && !required.includes(c.name)) continue;
      const sources = apps.filter((a) => a.context === c.name);
      const source = sources.find((a) => a.app === c.app);
      // A status of the same name still has to pass. It cannot prove app identity
      // because the combined status endpoint does not report an integration ID.
      if (sources.length > 0 && !c.status && source === undefined) continue;
      if (source !== undefined) seenApps.add(source);
      seen.add(c.name);
      if (c.pending) pending.add(c.name);
      else if (!c.ok) failing.add(c.name);
    }
    for (const name of required) if (!seen.has(name)) pending.add(name);
    for (const app of apps) if (!seenApps.has(app)) pending.add(app.context);
    const incomplete = pending.size > 0 || seen.size === 0;
    let state: CheckState["state"] = incomplete ? "pending" : "green";
    if (failing.size > 0) state = "red";
    return {
      state,
      failing: [...failing],
      waiting: [...pending],
    };
  }

  return {
    branchRules,
    checkReport,
    async checkState(sha: string, required: string[] = []): Promise<CheckState> {
      const { state, failing } = await checkReport(sha, required);
      return { state, failing };
    },
    async checkNames(sha: string): Promise<string[]> {
      const names = new Set<string>();
      for await (const c of checks(sha)) names.add(c.name);
      return [...names];
    },
  };
}
