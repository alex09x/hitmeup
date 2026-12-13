/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue stats [--hours N] [--repo R]` (no Rust counterpart): the Tickets
// the Queue landed in the last hours, read from the server's journal. One line
// with the figures, then the count of every hour; `--json` prints the raw object.

import { messages, segment } from "@hitmeup/client";
import type { Env } from "./env.ts";
import { call } from "./failure.ts";
import { printJson } from "./io.ts";
import { at, type Json } from "./json.ts";
import { project, type Scope } from "./messages.ts";

const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const round = (n: number) => (Math.round(n * 100) / 100).toString();

/** The readable report of the stats object `v`. */
export function statsText(v: Json): string {
  const o = (k: string) => at(v, k);
  const hours = num(o("hours"));
  const head =
    `${num(o("landed"))} Tickets landed in ${hours} h, ${round(num(o("per_hour")))} per hour; ` +
    `${num(o("by_batch"))} by batch, ${num(o("single"))} single; ` +
    `${num(o("batches"))} batches, mean batch size ${round(num(o("mean_batch")))}\n`;
  const list = o("by_hour");
  const rows = (Array.isArray(list) ? list : []).map((h: Json) => {
    const when = new Date(num(at(h, "hour"))).toISOString().slice(0, 16);
    return `${when}Z ${num(at(h, "landed"))}\n`;
  });
  const activity = o("lane_activity");
  const lanes =
    activity === undefined
      ? ""
      : `Past hour: ${num(at(activity, "idle_passes"))} idle passes, ${num(at(activity, "runs_taken"))} Runs taken\n`;
  return head + lanes + rows.join("");
}

export async function queueStats(env: Env, s: Scope, hours: number | undefined, repo?: string) {
  const query = new URLSearchParams();
  if (hours !== undefined) query.set("hours", String(hours));
  if (repo !== undefined) query.set("repo", repo);
  const q = query.size === 0 ? "" : `?${query.toString()}`;
  const v = await call(
    messages.getJson(s.client, `/v1/projects/${segment(project(s, env))}/queue/stats${q}`),
  );
  if (s.json) printJson(env, v);
  else env.out(statsText(v));
}
