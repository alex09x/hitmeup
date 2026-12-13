/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The handover record of a detached agent: what another worker needs to wait
// for the agent, or to stop it, after the worker that started it is gone. It
// lives in the Run's agent folder, so it goes with the Run's folder.
//
// The ENVELOPE is frozen: `format`, `run`, `pid`, `pgid` and `start` keep their
// names and meaning in every future format, so a worker can always read who the
// process is (and check that the pid is still the same process) before it
// decides what to do with a record it does not know. Everything else belongs to
// one format. A new format adds a reader here and keeps the envelope.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { maskRegistered } from "@hitmeup/proto";
import { z } from "zod";

/** The format this code writes. */
export const FORMAT = 1;

/** The record's file name in the agent folder. */
export const RECORD_FILE = "handover.json";

/** The agent folder of an invocation whose working folder is `cwd`. */
export const agentDir = (cwd: string): string => join(dirname(cwd), "agent");

/** The frozen part: the same in every format. */
export const envelopeSchema = z.object({
  /** The format number of the rest of the record. */
  format: z.number().int().min(1),
  /** The Run's id. */
  run: z.string().min(1),
  /** The process the record names (the wrapper that waits for the agent). */
  pid: z.number().int().gt(1),
  /** Its process group: the whole agent with what it started. */
  pgid: z.number().int().gt(1),
  /** The process's start identity (see processStart): a pid that was reused differs. */
  start: z.string().min(1),
});
export type Envelope = z.infer<typeof envelopeSchema>;

/** The files of an invocation. */
const filesSchema = z.object({
  stdin: z.string(),
  stdout: z.string(),
  stderr: z.string(),
  /** Written last by the wrapper: the agent's exit status. */
  exit: z.string(),
});

/** Format 1. */
export const recordSchema = envelopeSchema.extend({
  format: z.literal(1),
  cwd: z.string(),
  files: filesSchema,
  /** When the agent started (ms since the epoch). */
  started: z.number(),
  /** The absolute end of its time limit (ms since the epoch). */
  deadline: z.number(),
  /** The most bytes kept of each output; more stops the agent. */
  max_output: z.number().int().min(1),
  /** How its output is read. */
  kind: z.enum(["none", "claude_stream", "codex_json"]),
  argv: z.array(z.string()).min(1),
  /** The catalog agent and model, for the ledger of an agent that runs on an API key. */
  billing: z.object({ agent: z.string(), model: z.string().optional() }).optional(),
});
export type Handover = z.infer<typeof recordSchema>;

/** Write `record` into `dir` for its owner only; the file appears whole or not at all. */
export function writeRecord(dir: string, record: Handover): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, RECORD_FILE);
  const tmp = `${path}.tmp`;
  // argv is diagnostic text on adoption. The other fields identify the live process and its files.
  const safe = { ...record, argv: record.argv.map(maskRegistered) };
  writeFileSync(tmp, `${JSON.stringify(safe, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return path;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Only the envelope of the record at `path`, whatever its format; undefined
 * when the file is missing or its envelope is not readable.
 */
export function readEnvelope(path: string): Envelope | undefined {
  const r = envelopeSchema.safeParse(readJson(path));
  return r.success ? r.data : undefined;
}

/** The whole record at `path` if it is of a format this code knows and is intact. */
export function readRecord(path: string): Handover | undefined {
  const r = recordSchema.safeParse(readJson(path));
  return r.success ? r.data : undefined;
}

/** What is known of a process: there is none, it cannot be told, or who it is. */
export type Inspected =
  | { kind: "gone" }
  | { kind: "unknown" }
  | { kind: "found"; start: string; zombie: boolean };

export const PS =
  ["/bin/ps", "/usr/bin/ps", "/run/current-system/sw/bin/ps", "/run/wrappers/bin/ps"].find((path) =>
    existsSync(path),
  ) ?? "/usr/bin/ps";

/**
 * Look at process `pid`: its start identity (an opaque text that is the same
 * for the same process and differs for another process that got the pid
 * later) and whether it has ended without being reaped. `gone` only when the
 * system says there is no such process; a lookup that failed is `unknown`.
 */
export function inspect(pid: number): Inspected {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { kind: "unknown" };
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // Field 22 of proc(5): the start time in clock ticks since boot.
    if (fields[19] !== undefined)
      return {
        kind: "found",
        start: `proc:${fields[19]}`,
        zombie: fields[0] === "Z" || fields[0] === "X",
      };
  } catch {
    // Fall back to the platform's process listing for a live PID.
  }
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return { kind: "gone" };
  }
  const r = spawnSync(PS, ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 2000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
  });
  if (r.error !== undefined || r.status === null) return { kind: "unknown" };
  const text = (r.stdout ?? "").trim();
  // ps exits with 1 and prints nothing at all when no process matches; a
  // message on stderr is a failed lookup, which says nothing about the process.
  if (text === "") {
    const quiet = (r.stderr ?? "").trim() === "";
    return r.status === 1 && quiet ? { kind: "gone" } : { kind: "unknown" };
  }
  if (r.status !== 0) return { kind: "unknown" };
  const [stat = "", ...when] = text.split(/\s+/);
  if (when.length === 0) return { kind: "unknown" };
  return { kind: "found", start: `ps:${when.join(" ")}`, zombie: stat.startsWith("Z") };
}

/**
 * When process `pid` started (see inspect); undefined when there is no such
 * live process (a zombie is none) or it cannot be told.
 */
export function processStart(pid: number): string | undefined {
  const i = inspect(pid);
  return i.kind === "found" && !i.zombie ? i.start : undefined;
}

/**
 * Whether process group `rec.pgid` may be signalled: its leader is gone (what
 * is left of it is ours) or is verified to be the same process, a zombie of it
 * included. A live pid whose identity cannot be told is never signalled.
 */
export function ours(rec: Envelope): boolean {
  try {
    process.kill(rec.pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
  const now = inspect(rec.pid);
  if (now.kind === "gone") {
    // The signal check said it exists and ps said it does not: only a second,
    // independent look that finds no process authorizes signalling its group.
    try {
      process.kill(rec.pid, 0);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
    return false;
  }
  return now.kind === "found" && now.start === rec.start;
}
