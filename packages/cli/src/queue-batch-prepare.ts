/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The git side of a batch landing: the commits of the claimed entries built one on
// top of the other from one base read. Each entry is prepared by the single path
// (`prepareRuled`) with `after` set to the head of the last entry that stayed in
// the chain, so each Ticket stays one commit with its own message and author.
// An entry that does not end in `intent` leaves the chain with the step body the
// single path would send, and the next entries are built on the previous head.

import { at } from "./json.ts";
import type { BatchItem, BatchLeft, BatchPrepared } from "./queue-batch-types.ts";
import { config, field, git_, noWord, prepareRuled, staging } from "./queue-job.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { forCandidate } from "./runner-git-author.ts";
import type { RulesSourceOptions } from "./runner-rules-source.ts";
import { useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

const PENDING = Symbol("pending");

/**
 * Prepare the claimed `entries` (landing order) into a chain on the base read once.
 * `items` are continuous: the first `old` is the base, each next `old` is the
 * previous item's `head`. A failure thrown by a step ends the whole preparation.
 */
export async function prepareBatch(
  state: string,
  cfg: RunnerConfig,
  addr: string,
  entries: Obj[],
  cancel: Promise<string>,
  say: (t: string) => void,
  configDir: string,
  o: RulesSourceOptions = {},
): Promise<BatchPrepared> {
  const first = entries[0];
  if (first === undefined) return { items: [], left: [] };
  const repo = at(first, "repo");
  const [url, branch, name] = [field(repo, "url"), field(repo, "base"), field(repo, "name")];
  let base: string;
  try {
    const git = forCandidate(cfg.git_env, at(first, "author"));
    const m = await git_(useStore(git, cfg, state, name));
    base = await git_(git.base(m, url, branch));
  } catch (e) {
    if ((e as { errorCode?: string }).errorCode !== undefined) throw e;
    throw config((e as Error).message);
  }
  const items: BatchItem[] = [];
  const left: BatchLeft[] = [];
  let tip = base;
  for (const entry of entries) {
    const stop = await Promise.race([cancel, Promise.resolve(PENDING)]);
    if (stop !== PENDING) throw noWord(`The batch was cancelled: ${String(stop)}`);
    const out = await prepareRuled(state, cfg, addr, entry, cancel, say, configDir, o, tip);
    if (out.action === "intent") {
      const head = field(out, "head");
      items.push({ entry, old: field(out, "old"), head, ref: staging(entry, head), intent: out });
      tip = head;
    } else {
      left.push({ entry, step: out });
    }
  }
  return { items, left };
}
