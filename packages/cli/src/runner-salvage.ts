/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { files } from "@hitmeup/client";
import { maskRegistered } from "@hitmeup/proto";
import { purposeOf, subjectOf } from "./carry-kind.ts";
import { previousRun } from "./carry-over.ts";
import type { Env } from "./env.ts";
import { lockSync, tryLock } from "./lock.ts";
import type { Runner } from "./runner.ts";
import { str } from "./runner-place.ts";
import { entryId, readEntry, salvageLock, saveNote } from "./salvage.ts";
import { syncDirectory } from "./salvage-copy.ts";
import { destination, HOUR, salvageSettings } from "./salvage-location.ts";
import { copySalvage, pruneSalvage, trySalvageCopyLock, volumeFree } from "./salvage-transfer.ts";
import { removeTree } from "./worker-lanes-util.ts";
import { persist, prepare, stateDir } from "./worker-state.ts";

interface Transfer {
  id: string;
  count: number;
  next: number;
  why: string;
  start: string | null;
  endJob?: boolean;
  error?: string;
  saved?: string;
  failed?: string;
}

type Result = { waiting: true } | { saved: string } | { failed: string };
type Event = { id: string; run: string; at: number; crossing: boolean };
type Notice = { text: string; chatId: string; thread: string; next: number };

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const filename = (folder: string) => `salvage-run-${hash(resolve(folder))}.json`;
const ledgerLock = (config: string) => lockSync(join(prepare(config), "salvage.lock"));
const read = <T>(config: string, name: string) =>
  files.loadJson(stateDir(config), name) as T | undefined;

export const pendingSalvage = (config: string, folder: string): Transfer | undefined =>
  read<Transfer>(config, filename(folder));

/** Record intent before copying or allowing any later pass to clean the source. */
export function queueSalvage(
  r: Runner,
  folder: string,
  start: string | null,
  why: string,
  endJob = false,
) {
  using _lock = ledgerLock(r.env.configDir);
  if (pendingSalvage(r.env.configDir, folder) !== undefined) return;
  const job: Transfer = { id: entryId(), count: 0, next: 0, why, start, endJob };
  persist(r.env.configDir, filename(folder), JSON.stringify(job));
}

const noticeDir = (r: Runner) => join(r.state, "salvage-notices");

function notice(r: Runner, job: Transfer, h: unknown, text: string) {
  const dir = noticeDir(r);
  const name = `${job.id}.json`;
  if (files.loadJson(dir, name) !== undefined) return;
  const item = str(h, "ticket", "thread_id") ? "ticket" : "request";
  const data: Notice = {
    text: maskRegistered(text).slice(0, 3500),
    chatId: str(h, item, "chat_id"),
    thread: str(h, item, "thread_id"),
    next: 0,
  };
  files.createDir(dir);
  files.save(dir, name, JSON.stringify(data));
  r.say(data.text);
}

function countSave(r: Runner, job: Transfer, h: unknown, run: string, at: number, warn: number) {
  const config = r.env.configDir;
  const name = "salvage-events.json";
  const all = (read<Event[]>(config, name) ?? []).filter((e) => e.at > at - HOUR);
  const key = `${r.project}/${run}`;
  let event = all.find((e) => e.id === job.id);
  if (event === undefined) {
    const count = all.filter((e) => e.run === key).length + 1;
    event = { id: job.id, run: key, at, crossing: count === warn + 1 };
    persist(config, name, JSON.stringify([...all, event]));
  }
  if (event.crossing)
    notice(
      r,
      job,
      h,
      `Run ${run} exceeded ${warn} salvage entries in one hour. Inspect hmu worker status and the Run recovery failures.`,
    );
}

export async function attemptSalvage(
  r: Runner,
  folder: string,
  h: unknown,
  run: string,
): Promise<Result> {
  const config = r.env.configDir;
  using attempt = tryLock(join(prepare(config), "salvage-attempt.lock"));
  if (attempt === undefined) return { waiting: true };
  const name = filename(folder);
  const job = pendingSalvage(config, folder);
  if (job === undefined) throw new Error(`no salvage requested for ${folder}`);
  const save = () => persist(config, name, JSON.stringify(job));
  if (job.failed !== undefined) return { failed: job.failed };
  if (job.saved !== undefined) {
    try {
      exposeCopy(r, job.saved);
      return { saved: job.saved };
    } catch {
      // Publication was recorded. Finish exposing it when the volume is available again.
      return { waiting: true };
    }
  }
  const now = r.env.now();
  if (job.next > now) return { waiting: true };
  const settings = salvageSettings(r.env);
  const failedAttempt = (e: unknown) => {
    job.error = maskRegistered((e as Error).message);
    job.next = r.env.now() + settings.retryMs;
    save();
  };
  // Recover publication even if the process died on its last allowed attempt.
  let dir: string | undefined;
  try {
    const { root } = destination(r.env, settings.worktrees);
    const candidate = join(root, job.id);
    if (readEntry(candidate).note !== undefined) dir = candidate;
  } catch {
    // The attempt below records the actionable destination failure.
  }
  const recovering = dir !== undefined;
  if (!recovering && job.count < settings.attempts) {
    job.count++;
    job.next = now + settings.retryMs;
    job.error = "the previous salvage attempt was interrupted";
    save();
    try {
      const { root, dev } = destination(r.env, settings.worktrees, true);
      try {
        mkdirSync(root, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const free = () => volumeFree(root, dev, r.env.var("HMU_WORKER_FREE_BYTES"));
      free();
      const entry = await copySalvage(
        root,
        folder,
        {
          run_id: run,
          purpose: purposeOf(h),
          subject: subjectOf(h),
          start_commit: job.start,
          reason: job.why,
          previous_run: previousRun(h),
          at: new Date(now),
        },
        job.id,
        { ...settings, free },
        true,
      );
      dir = entry.dir;
    } catch (e) {
      failedAttempt(e);
    }
  }
  if (dir !== undefined) {
    try {
      using _volume = lockPublished(r, dir);
      const { note } = readEntry(dir);
      if (note === undefined) throw new Error(`the published copy at ${dir} is unavailable`);
      countSave(r, job, h, run, Date.parse(note.at), settings.warn);
      if (note.source_pending) removeTree(folder);
      job.saved = dir;
      save();
      if (note.source_pending) {
        note.source_pending = false;
        saveNote(dir, note);
      }
      r.say(`run ${run}: its folder is kept in ${dir}`);
      return { saved: dir };
    } catch (e) {
      if (job.saved !== undefined) return { waiting: true };
      if (recovering) job.count = Math.min(job.count + 1, settings.attempts);
      failedAttempt(e);
    }
  }
  if (job.count < settings.attempts) {
    r.say(
      `run ${run}: salvage attempt ${job.count} of ${settings.attempts} failed (${job.error}); the original stays at ${folder}`,
    );
    return { waiting: true };
  }
  job.failed = `Run ${run}: salvage stopped after ${job.count} attempt(s) (${job.error}); the original stays at ${folder}. Check worktrees and the salvage limits.`;
  notice(r, job, h, job.failed);
  save();
  return { failed: job.failed };
}

function lockPublished(r: Runner, dir: string) {
  if (destination(r.env, salvageSettings(r.env).worktrees).root !== dirname(dir))
    throw new Error(`the published salvage volume for ${dir} is unavailable`);
  return salvageLock(dirname(dir));
}

function exposeCopy(r: Runner, dir: string) {
  using _volume = lockPublished(r, dir);
  const { note } = readEntry(dir);
  if (note?.source_pending !== true) return;
  note.source_pending = false;
  saveNote(dir, note);
}

/** Successful transfers leave no source protection record after cleanup. Exhausted ones do. */
export function clearSavedSalvage(r: Runner, folder: string) {
  if (pendingSalvage(r.env.configDir, folder)?.saved !== undefined)
    files.remove(stateDir(r.env.configDir), filename(folder));
}

/** Give a new coordinator claim the stable question path while preserving an exhausted source. */
export function vacateExhaustedSalvage(r: Runner, folder: string): boolean {
  const config = r.env.configDir;
  using _lock = ledgerLock(config);
  const job = pendingSalvage(config, folder);
  if (job === undefined) return true;
  if (job.failed === undefined) return false;

  const retained = `${folder}.retained-${job.id}`;
  if (lstatSync(folder, { throwIfNoEntry: false })) {
    if (lstatSync(retained, { throwIfNoEntry: false }))
      throw new Error(`cannot retain ${folder}: ${retained} already exists`);
    // Put sweep protection in place before moving the folder.
    persist(config, filename(retained), JSON.stringify(job));
    renameSync(folder, retained);
  }
  if (lstatSync(retained, { throwIfNoEntry: false })) {
    syncDirectory(dirname(folder));
    r.say(`salvage for a previous claim failed. Its original folder is now at ${retained}`);
  }
  files.remove(stateDir(config), filename(folder));
  syncDirectory(stateDir(config));
  return true;
}

export function maintainSalvage(env: Env): void {
  const settings = salvageSettings(env);
  if (settings.worktrees === undefined) return;
  const { root, dev } = destination(env, settings.worktrees, true);
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  using copy = trySalvageCopyLock(root);
  if (copy === undefined) return;
  using _volume = salvageLock(root);
  pruneSalvage(
    root,
    {
      ...settings,
      free: () => volumeFree(root, dev, env.var("HMU_WORKER_FREE_BYTES")),
    },
    env.now(),
  );
}

export async function sendSalvageNotices(r: Runner): Promise<void> {
  const dir = noticeDir(r);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  for (const name of readdirSync(dir).filter((n) => /^[\da-f-]{36}\.json$/.test(n))) {
    const data = files.loadJson(dir, name) as Notice | undefined;
    if (data === undefined || data.next > r.env.now()) continue;
    try {
      let chat = "#all";
      let thread = "";
      if (data.chatId && data.thread) {
        const chats = await r.own.client.call("GET", `${r.project}/chats`, { timeoutMs: 5000 });
        const items = (chats as { items?: unknown[] }).items ?? [];
        const ref = str(
          items.find((item) => str(item, "id") === data.chatId),
          "ref",
        );
        if (ref.startsWith("#")) {
          chat = ref;
          thread = data.thread;
        }
      }
      await r.own.client.call("POST", `${r.project}/messages`, {
        body: { chat, body: data.text, ...(thread ? { reply_to: thread } : {}) },
        idempotencyKey: basename(name, ".json"),
        timeoutMs: 5000,
      });
      files.remove(dir, name);
    } catch (e) {
      data.next = r.env.now() + 5 * 60_000;
      files.save(dir, name, JSON.stringify(data));
      r.say(`salvage board message could not be posted: ${(e as Error).message}`);
    }
  }
}
