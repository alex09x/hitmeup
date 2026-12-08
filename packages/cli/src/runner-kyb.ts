/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The KYB entries named by the rules of a handoff. Before a Run the machine
// fetches the current text of each key with its own command (`kyb get KEY` by
// default) and fills `rules.entries`. The same resolver serves every role. A
// missing entry or a failing command never stops the Run: the entry is
// recorded as missing, with a short reason.

import { tmpdir } from "node:os";
import { RULES_ENTRY_MAX, RULES_KEYS_MAX, RULES_REASON_MAX, type RulesEntry } from "@hitmeup/proto";
import { at } from "./json.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { type Done, local } from "./runner-exec.ts";

/** Wall time of one fetch. */
export const KYB_TIMEOUT_MS = 30_000;
/** The most bytes one fetch may print; more stops it. */
export const KYB_MAX_OUTPUT = RULES_ENTRY_MAX * 4;

/** What a fetch needs: the machine's command, and limits a test may lower. */
export interface KybOptions {
  timeoutMs?: number;
  maxOutput?: number;
  /** Runs the command; tests may replace it. */
  run?: (argv: string[], timeoutMs: number, maxOutput: number) => Promise<Done>;
}

const run = (argv: string[], timeoutMs: number, maxOutput: number) =>
  local({ argv, cwd: tmpdir(), timeoutMs, maxOutput });

/** One line, short enough for the reason of a missing entry. */
function reasonOf(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  const chars = [...(one === "" ? "kyb failed" : one)];
  return chars.length > RULES_REASON_MAX
    ? `${chars.slice(0, RULES_REASON_MAX - 1).join("")}…`
    : chars.join("");
}

/** Fetch the entry `key`: its text, or why it is missing. Never throws. */
export async function fetchEntry(
  cfg: Pick<RunnerConfig, "kyb_command">,
  key: string,
  o: KybOptions = {},
): Promise<RulesEntry> {
  const missing = (why: string): RulesEntry => ({ key, status: "missing", reason: reasonOf(why) });
  const argv = [...cfg.kyb_command, key];
  const program = argv[0] ?? "kyb";
  let done: Done;
  try {
    done = await (o.run ?? run)(argv, o.timeoutMs ?? KYB_TIMEOUT_MS, o.maxOutput ?? KYB_MAX_OUTPUT);
  } catch (e) {
    return missing(`cannot run ${program}: ${(e as Error).message}`);
  }
  if (!done.ok()) return missing(done.why(program));
  const text = done.out.trim();
  if (text === "") return missing(`${program} printed nothing for this entry`);
  if ([...text].length > RULES_ENTRY_MAX)
    return missing(`the entry is longer than ${RULES_ENTRY_MAX} characters`);
  return { key, status: "found", text };
}

/**
 * The handoff `h` with `rules.entries` filled, one entry for each key of the
 * rules. A handoff without rules or keys is returned as it is, and the
 * command is not called.
 */
export async function resolveRules<H extends Record<string, unknown>>(
  cfg: Pick<RunnerConfig, "kyb_command">,
  h: H,
  o: KybOptions = {},
): Promise<H> {
  const rules = at(h, "rules");
  const keys = at(rules, "keys");
  if (!Array.isArray(keys) || keys.length === 0) return h;
  const named = [...new Set(keys.filter((k): k is string => typeof k === "string"))].slice(
    0,
    RULES_KEYS_MAX,
  );
  if (named.length === 0) return h;
  const entries = await Promise.all(named.map((k) => fetchEntry(cfg, k, o)));
  return { ...h, rules: { ...(rules as Record<string, unknown>), entries } };
}
