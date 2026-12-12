/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The verdict of the stand verification of the pace (pace-verify): pure, no
// clock and no files. Convergence: the gap between the providers' weekly
// 'left' is smaller at the end than at the start, and no provider's signed
// forecast says it runs out before its reset (forecast below zero).

export const PROVIDERS = ["claude", "codex"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** Codex's share of build/fix Runs must be at least this. */
export const MIN_CODEX_SHARE = 1 / 3;

export type ByProvider = Record<Provider, number>;

export interface VerdictInput {
  start: ByProvider;
  end: ByProvider;
  /** The build/fix share of each provider at the end. */
  share: ByProvider;
  /** The signed forecast of each provider at the end. */
  forecast: ByProvider;
}

export interface Check {
  name: "codex_share" | "gap_shrank" | "claude_not_running_out" | "codex_not_running_out";
  pass: boolean;
  detail: string;
}

export interface Verdict {
  pass: boolean;
  gap_before: number;
  gap_after: number;
  checks: Check[];
  failed: string[];
}

const gap = (b: ByProvider) => Math.abs(b.claude - b.codex);
const n = (x: number) => String(Math.round(x * 1e6) / 1e6);

/** The checks of the stand verification; `failed` names every check that failed. */
export function verdict(i: VerdictInput): Verdict {
  const before = gap(i.start);
  const after = gap(i.end);
  const out = (p: Provider): Check => ({
    name: `${p}_not_running_out`,
    pass: i.forecast[p] >= 0,
    detail: `forecast at reset ${n(i.forecast[p])}; below 0 means it runs out before the reset`,
  });
  const checks: Check[] = [
    {
      name: "codex_share",
      pass: i.share.codex >= MIN_CODEX_SHARE - 1e-9,
      detail: `Codex build/fix share ${n(i.share.codex)}; at least one third is required`,
    },
    {
      name: "gap_shrank",
      pass: after < before,
      detail: `gap ${n(before)} at the start, ${n(after)} at the end`,
    },
    out("claude"),
    out("codex"),
  ];
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  return { pass: failed.length === 0, gap_before: before, gap_after: after, checks, failed };
}
