/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The notice phase's report of the delivery benchmark (hitmeup-server
// benches/support/report.rs): arrivals are recorded as they come (a notice
// may arrive before its send's 201) and joined to the sends only afterwards;
// each (reader, message) pair counts once.

/** One notice as a reader saw it (`at`: ms, from performance.now()). */
export interface Arrival {
  reader: number;
  message: string;
  at: number;
}

/** What arrived, against what was expected. */
export interface Report {
  /** Send start to arrival in ms, one per unique (reader, message). */
  latencies: number[];
  /** Notices beyond the first of a pair. */
  duplicates: number;
  /** Expected pairs that never arrived (readers × sent messages). */
  missing: number;
  /** Notices of messages this phase did not send. */
  unknown: number;
}

/** Join `arrivals` to `sent` (message id → send start, ms) for `readers`. */
export function join(
  sent: Map<string, number>,
  arrivals: readonly Arrival[],
  readers: number,
): Report {
  const r: Report = { latencies: [], duplicates: 0, missing: 0, unknown: 0 };
  const seen = new Set<string>();
  for (const a of arrivals) {
    const start = sent.get(a.message);
    if (start === undefined) {
      r.unknown++;
      continue;
    }
    const pair = `${a.reader}\0${a.message}`;
    if (seen.has(pair)) {
      r.duplicates++;
      continue;
    }
    seen.add(pair);
    r.latencies.push(Math.max(0, a.at - start));
  }
  r.missing = sent.size * readers - seen.size;
  return r;
}

const ms = (v: number) => v.toFixed(2).padStart(7);

/** p50 / p95 / p99 / max of latencies in ms, or a plain "no samples" line (an all-missing phase still reports). */
export function percentiles(v: readonly number[]): string {
  if (v.length === 0) return "no latency samples (n=0)";
  const s = [...v].sort((a, b) => a - b);
  const at = (q: number) => s[Math.round((s.length - 1) * q)] as number;
  return `p50 ${ms(at(0.5))} ms  p95 ${ms(at(0.95))} ms  p99 ${ms(at(0.99))} ms  max ${ms(at(1))} ms  (n=${s.length})`;
}
