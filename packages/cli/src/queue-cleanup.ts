/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The recovery refs of landings the server recorded Done (crates/hmu/src/
// queue_cleanup.rs): each is removed from the project's own store once its
// saved record is checked against the Queue policy.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { delegation } from "@hitmeup/proto";
import { at } from "./json.ts";
import { line } from "./msgfmt.ts";
import { config } from "./queue-job.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { transport } from "./runner-git-author.ts";
import { dropRecovery } from "./runner-git-merge.ts";
import { useStore } from "./runner-store.ts";

type Obj = Record<string, unknown>;

/** The claim of a saved record must be for the repository binding of the Queue policy. */
export function checkBinding(cfg: RunnerConfig, q: unknown): void {
  const r = at(q, "repo");
  const p = cfg.repos[String(at(r, "name") ?? "")];
  if (p === undefined || at(r, "url") !== p.url || at(r, "base") !== p.base) {
    throw config("The claim is for a different repository binding than the Queue policy.");
  }
}

export const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Obj;

/** The record kept of a landing `q` whose outcome `body` is to be sent (again after a restart). */
export const observation = (q: Obj, body: Obj, key: string): Obj => ({
  id: at(q, "id") ?? null,
  name: at(q, "name") ?? null,
  body: { ...body, key, fence: at(q, "fence") ?? null },
  repo: at(q, "repo") ?? null,
  // Kept so a restart still knows where the landing went: a group's branch, not the base.
  ...(at(q, "group_branch") === undefined ? {} : { group_branch: at(q, "group_branch") }),
  head: at(q, "head") ?? null,
  staging_ref: at(q, "staging_ref") ?? null,
  ticket_id: at(q, "ticket_id") ?? null,
  // A batch member's: a restart that finishes it goes on with the claim of the batch.
  ...(typeof at(q, "batch_id") === "number" ? { batch_id: at(q, "batch_id") } : {}),
});

/** Remove the recovery ref of every landing saved under `<state>/cleanup`; `say` tells what failed. */
export async function cleanRecovery(
  cfg: RunnerConfig,
  state: string,
  say: (t: string) => void,
): Promise<void> {
  const dir = join(state, "cleanup");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return;
  }
  for (const n of names) {
    try {
      const q = readJson(join(dir, n));
      checkBinding(cfg, q);
      const s = (v: unknown) => (typeof v === "string" ? v : "");
      const [repo, head, branch] = [s(at(at(q, "repo"), "name")), s(q.head), s(q.staging_ref)];
      const m = /^refs\/heads\/hmu\/queue\/([^/]+)\/(.+)$/.exec(branch);
      const ok =
        m !== null &&
        /^[a-z0-9]{26}$/.test(m[1] as string) &&
        m[2] === head &&
        (typeof q.ticket_id !== "string" || q.ticket_id.toLowerCase() === m[1]);
      if (!delegation.sha(head) || !ok) throw new Error("The saved recovery ref is invalid.");
      const git = transport(cfg.git_env);
      // The recovery ref is a ref of the project's own store.
      const store = await useStore(git, cfg, state, repo);
      await dropRecovery(git, store, branch, head);
      files.remove(dir, n);
    } catch (e) {
      say(`The landed recovery ref could not be removed yet. ${line((e as Error).message, 400)}`);
    }
  }
}
