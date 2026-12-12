/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The run journal: one line per chosen Run (provider, role, time), kept 24
// hours plus slack in `<config>/worker/runs.jsonl`, for each provider's share
// of the Runs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { persist, workerDir } from "./route-quota.ts";

const FILE = "runs.jsonl";
const DAY_MS = 24 * 3600 * 1000;
const SLACK_MS = 3600 * 1000;

export interface RunRecord {
  /** The storage key of the agent's week (limit-key.ts). */
  tool: string;
  /** build, fix, review, shape, chat. */
  role: string;
  /** Unix ms when the Run was chosen. */
  at: number;
  /** The catalog agent's name; absent in older records, which count for no agent. */
  agent?: string | undefined;
  /** The project of the Run, when known. */
  project?: string | undefined;
}

/** One agent's Runs of the last 24 hours: in all, by role and by project. */
export interface AgentRuns {
  total: number;
  by_role: { build: number; fix: number; review: number };
  by_project: Record<string, number>;
}

export interface Shares {
  /** Each provider's share of all Runs of the last 24 hours. */
  all: Record<string, number>;
  /** Each provider's share of the build and fix Runs of the last 24 hours. */
  build_fix: Record<string, number>;
}

function load(config: string): RunRecord[] {
  let text: string;
  try {
    text = readFileSync(join(workerDir(config), FILE), "utf8");
  } catch {
    return [];
  }
  const out: RunRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const v = JSON.parse(line) as RunRecord;
      if (typeof v.tool === "string" && typeof v.role === "string" && typeof v.at === "number") {
        out.push(v);
      }
    } catch {
      // a torn line is skipped
    }
  }
  return out;
}

/** Journal one chosen Run; records older than a day (and slack) are dropped. */
export function record(config: string, r: RunRecord): void {
  const kept = load(config).filter((x) => x.at >= r.at - DAY_MS - SLACK_MS);
  kept.push({
    tool: r.tool,
    role: r.role,
    at: r.at,
    ...(r.agent === undefined ? {} : { agent: r.agent }),
    ...(r.project === undefined ? {} : { project: r.project }),
  });
  persist(config, FILE, `${kept.map((x) => JSON.stringify(x)).join("\n")}\n`);
}

/** Each catalog agent's Runs of the 24 hours before `now`; records without an agent count for none. */
export function agentRuns(config: string, now: number): Map<string, AgentRuns> {
  const out = new Map<string, AgentRuns>();
  const recent = load(config)
    .filter((x) => x.at > now - DAY_MS && x.at <= now)
    .sort((a, b) => a.at - b.at);
  for (const r of recent) {
    if (typeof r.agent !== "string" || r.agent === "") continue;
    let n = out.get(r.agent);
    if (n === undefined) {
      // No prototype: a project named `constructor` or `__proto__` counts like any other.
      const byProject = Object.create(null) as Record<string, number>;
      n = { total: 0, by_role: { build: 0, fix: 0, review: 0 }, by_project: byProject };
      out.set(r.agent, n);
    }
    n.total += 1;
    if (r.role === "build" || r.role === "fix" || r.role === "review") n.by_role[r.role] += 1;
    if (typeof r.project === "string" && r.project !== "")
      n.by_project[r.project] = (n.by_project[r.project] ?? 0) + 1;
  }
  return out;
}

function shares(rs: RunRecord[]): Record<string, number> {
  const n: Record<string, number> = {};
  for (const r of rs) n[r.tool] = (n[r.tool] ?? 0) + 1;
  const out: Record<string, number> = {};
  for (const [t, c] of Object.entries(n)) out[t] = c / rs.length;
  return out;
}

/** Each provider's share of the Runs of the 24 hours before `now`. */
export function share(config: string, now: number): Shares {
  const recent = load(config).filter((x) => x.at > now - DAY_MS && x.at <= now);
  const bf = recent.filter((x) => x.role === "build" || x.role === "fix");
  return { all: shares(recent), build_fix: shares(bf) };
}
