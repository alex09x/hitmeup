/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The interruption record of a group release (no Rust counterpart). Before the
// release lane sends a claim it writes, atomically, in the worker's state
// folder (`release-records.json`): the project, the group, the attempt the job
// list showed (which the claim names, the server's fence) and the time. The
// record goes only when the server has answered the Run's final report,
// answered its interrupted report, or answered the claim with applied=false. A
// hard kill, a claim lost in flight, an unanswered or refused report leave it,
// and the next pass of the lane (this worker's or the next one's) sends it as
// an interrupted report before it lists groups. A 2xx answer (applied or not)
// or address.not_found deletes it: after that a late claim of that attempt
// cannot be applied (the server consumed the attempt, or freed the claim it
// held). Any other answer keeps it; the group is not claimed while it is kept.
// A record older than RECORD_MAX_AGE_MS is dropped: the server's own expiry of
// the release is the backstop beyond it.

import { type Client, ClientError, files, segment } from "@hitmeup/client";
import { z } from "zod";
import { persist, stateDir } from "./worker-state.ts";

/** The file of the records in the worker's state folder. */
export const RECORD_FILE = "release-records.json";

/** How long a record that was never answered is sent again (ms): 24 hours. */
export const RECORD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const Saved = z.object({
  project_id: z.string(),
  /** The project's name, for the log. */
  project: z.string(),
  code: z.string(),
  attempt: z.number().int().positive(),
  /** When it was written (ms since the epoch). */
  at: z.number(),
  /** `train` for a release train (`code` is the train's); a group's release by default. */
  kind: z.enum(["group", "train"]).optional(),
});
export type ReleaseRecord = z.infer<typeof Saved>;

/** Where the records are kept. */
export interface RecordStore {
  list(): ReleaseRecord[];
  /** Save `r`, in place of the record of its group. */
  save(r: ReleaseRecord): void;
  /** Delete the record of `r`'s group while it still names `r`'s attempt. */
  drop(r: ReleaseRecord): void;
}

const sameGroup = (a: ReleaseRecord, b: ReleaseRecord) =>
  a.project_id === b.project_id && a.code === b.code;

/** The key of a record's group. */
export const groupKey = (projectId: string, code: string) => `${projectId}\0${code}`;

/** The records of the worker `config`, in its state folder. */
export function fileRecords(config: string): RecordStore {
  const read = (): ReleaseRecord[] => {
    let v: unknown;
    try {
      v = files.loadJson(stateDir(config), RECORD_FILE);
    } catch {
      return [];
    }
    const all = z.array(z.unknown()).safeParse(v);
    if (!all.success) return [];
    return all.data.flatMap((x) => {
      const r = Saved.safeParse(x);
      return r.success ? [r.data] : [];
    });
  };
  const write = (all: ReleaseRecord[]) => persist(config, RECORD_FILE, JSON.stringify(all));
  return {
    list: read,
    save: (r) => write([...read().filter((x) => !sameGroup(x, r)), r]),
    drop: (r) => {
      const all = read();
      const rest = all.filter((x) => !(sameGroup(x, r) && x.attempt === r.attempt));
      if (rest.length !== all.length) write(rest);
    },
  };
}

/** Records in memory only (a lane with no state folder). */
export function memoryRecords(): RecordStore {
  let all: ReleaseRecord[] = [];
  return {
    list: () => [...all],
    save: (r) => {
      all = [...all.filter((x) => !sameGroup(x, r)), r];
    },
    drop: (r) => {
      all = all.filter((x) => !(sameGroup(x, r) && x.attempt === r.attempt));
    },
  };
}

/** The release report path of a group, or of a train (`kind` `train`). */
export const releasePath = (projectId: string, code: string, kind?: "group" | "train") =>
  `/v1/worker/projects/${segment(projectId)}/${kind === "train" ? "trains" : "groups"}/${segment(code)}/release`;

/**
 * Send the interrupted report of `r` once, bounded by `ms`: "answered" (a 2xx
 * answer, applied or not, or address.not_found), else why it was not.
 */
export async function sendInterrupted(
  c: Client,
  r: ReleaseRecord,
  ms: number,
): Promise<"answered" | string> {
  const body = { attempt: r.attempt, ok: false, interrupted: true, steps: [] };
  const req = c.call("POST", releasePath(r.project_id, r.code, r.kind), { body, timeoutMs: ms });
  req.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ms);
  });
  try {
    const got = await Promise.race([req.then(() => "answered" as const), late]);
    return got === "late" ? `no answer within ${ms / 1000} s` : got;
  } catch (e) {
    if (e instanceof ClientError && e.server?.code === "address.not_found") return "answered";
    return (e as Error).message;
  } finally {
    clearTimeout(timer);
  }
}

const named = (r: ReleaseRecord) => `group release ${r.project} ${r.code}`;

/**
 * Send every saved record as an interrupted report, one at a time, until
 * `cut` says the lane must stop; the groups whose record is still kept (not
 * claimed this pass).
 */
export async function resendRecords(
  c: Client,
  records: RecordStore,
  ms: number,
  say: (line: string) => void,
  cut: () => boolean,
  now: number = Date.now(),
): Promise<Set<string>> {
  const kept = new Set<string>();
  for (const r of records.list()) {
    if (now - r.at > RECORD_MAX_AGE_MS) {
      records.drop(r);
      say(
        `${named(r)}: the interruption record of attempt ${r.attempt} is older than 24 hours and is dropped; the server's expiry of the release covers the group`,
      );
      continue;
    }
    if (cut()) {
      kept.add(groupKey(r.project_id, r.code));
      continue;
    }
    const got = await sendInterrupted(c, r, ms);
    if (got === "answered") {
      records.drop(r);
      say(`${named(r)}: the interruption of attempt ${r.attempt} was reported`);
      continue;
    }
    kept.add(groupKey(r.project_id, r.code));
    say(
      `${named(r)}: the interruption of attempt ${r.attempt} was not reported (${got}); it is sent again on the next pass, and the group is not claimed until then`,
    );
  }
  return kept;
}
