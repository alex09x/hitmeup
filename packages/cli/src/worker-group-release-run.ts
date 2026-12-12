/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group release lane of the worker pass: the merged groups waiting for a
// release Run are looked at no more often than every GROUP_RELEASES_CHECK_MS,
// and each is released by an agent of the machine's catalog (chosen by Jev as
// for any Run), run for the release role's time limit. The lane follows the
// worker's drain with a bounded wait (worker-release-drain.ts) and keeps an
// interruption record per claim in the worker's state folder
// (worker-release-record.ts). While it holds a group it is named
// `group-releases PROJECT GROUP` in `hmu worker drain` and `hmu worker status`.

import type { Client } from "@hitmeup/client";
import type { RunOut } from "./host-reply.ts";
import type { Stop } from "./host-stop.ts";
import { resolveRulesFor } from "./runner-rules-source.ts";
import { chatRun } from "./worker-chat.ts";
import { type ReleaseJob, serveGroupReleases } from "./worker-group-release.ts";
import { localCap } from "./worker-grouper-run.ts";
import { RELEASE_BOUNDS, type ReleaseBounds, releaseLane } from "./worker-release-drain.ts";
import { fileRecords } from "./worker-release-record.ts";

/** How often the worker looks for groups waiting for a release Run (ms). */
export const GROUP_RELEASES_CHECK_MS = 15_000;

const MAX_OUTPUT = 256 * 1024;
const looked = new Map<string, number>();

/** Whether the group release lane of worker `config` is due at `now`; it is then counted as looked at. */
export function groupReleasesDue(config: string, now: number): boolean {
  const last = looked.get(config);
  if (last !== undefined && now - last < GROUP_RELEASES_CHECK_MS) return false;
  looked.set(config, now);
  return true;
}

/** How the release agent is run: `prompt` for at most `timeoutS` seconds, ended by `cancel`. */
export type ReleaseAgent = (
  prompt: string,
  timeoutS: number,
  cancel: Promise<string>,
) => Promise<RunOut>;

export interface GroupReleasesOptions {
  /** Names the lane by the group it holds ("PROJECT GROUP"), or none. */
  named?: (id: string | undefined) => void;
  /** The drain's bounds (tests make them short). */
  bounds?: ReleaseBounds;
  /** The agent (tests give a scripted one); the catalog's chat agent by default. */
  agent?: ReleaseAgent;
  /** How the rules' entries are fetched; the machine's rules source by default. */
  resolve?: (job: ReleaseJob) => Promise<ReleaseJob>;
}

/** Release the waiting groups with the catalog's agent; how many reports were sent. */
export async function runGroupReleases(
  c: Client,
  config: string,
  v: (k: string) => string | undefined,
  stop: Stop | undefined,
  log: (line: string) => void,
  o: GroupReleasesOptions = {},
): Promise<number> {
  const lane = releaseLane(stop, o.bounds ?? RELEASE_BOUNDS, fileRecords(config), o.named);
  const agent: ReleaseAgent =
    o.agent ??
    ((prompt, timeoutS, cancel) =>
      chatRun(
        config,
        { timeout_s: timeoutS, max_output_bytes: MAX_OUTPUT },
        prompt,
        cancel,
        v,
        undefined,
        (started) => log(`group release: ${started}`),
      ));
  try {
    return await serveGroupReleases(
      c,
      (prompt, timeoutS) => agent(prompt, timeoutS, lane.cancel),
      log,
      () => stop?.isSet === true,
      (project) => localCap(config, project),
      o.resolve ?? ((job) => resolveRulesFor(undefined, config, job)),
      lane,
    );
  } finally {
    lane.end();
  }
}
