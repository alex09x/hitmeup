/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The small parts of the worker's lanes (crates/hmu/src/worker_seats.rs,
// worker_role_locks.rs, worker_sweep.rs and worker_wake.rs): the seats of the
// catalog agents that run now, the role leases that keep a role to one
// process, the daily sweep of the `worktrees` folder, and the event stream
// that wakes the worker for new work.

import { chmodSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { files } from "@hitmeup/client";
import { parseAddress } from "./agentkey.ts";
import type { Stop } from "./host-stop.ts";
import { type FileLock, tryLock } from "./lock.ts";
import { address, type InstallSlot } from "./worker-install.ts";
import { checkName, type Role } from "./worker-policy.ts";
import type { Machine } from "./worker-state.ts";
import { endSweptRun, type SweepEnd } from "./worker-sweep-end.ts";

// Seats: a Run or an answer holds a seat of its agent from its choice to its end.

const running = new Map<string, number>();
const seatKey = (config: string, agent: string) => `${config}\0${agent}`;

/** How many of `agent` run now for the machine of `config`. */
export const runningOf = (config: string, agent: string) =>
  running.get(seatKey(config, agent)) ?? 0;

/** How many agents run now for the machine of `config`, in all. */
export function seated(config: string): number {
  let n = 0;
  for (const [k, v] of running) if (k.startsWith(`${config}\0`)) n += v;
  return n;
}

/** Whether one more of `agent` fits under `cap` and under `total`. */
export const seatFree = (config: string, agent: string, cap?: number, total?: number) =>
  (cap === undefined || runningOf(config, agent) < cap) &&
  (total === undefined || seated(config) < total);

/** A seat of `agent` when one more fits, taken at once; call the result to free it. */
export function takeSeat(
  config: string,
  agent: string,
  cap?: number,
  total?: number,
): (() => void) | undefined {
  if (!seatFree(config, agent, cap, total)) return undefined;
  const k = seatKey(config, agent);
  running.set(k, (running.get(k) ?? 0) + 1);
  let freed = false;
  return () => {
    if (freed) return;
    freed = true;
    const n = (running.get(k) ?? 1) - 1;
    if (n <= 0) running.delete(k);
    else running.set(k, n);
  };
}

// Role leases: a role runs in one process; a person's `hmu host` shares its agent.

const driverOf = (role: Role) =>
  ({ shape: "shape", build: "runner", review: "runner", chat: "host", queue: "queue" })[role];

function lease(config: string, addr: string, kind: string, exclusive: boolean): FileLock {
  const pa = parseAddress(addr);
  if (pa === undefined) throw new Error("Use project/agent.");
  checkName(pa[0]);
  checkName(pa[1]);
  const dir = join(config, "worker-role-locks", pa[0]);
  files.createDir(dir);
  const held = tryLock(join(dir, `${pa[1]}.${kind}.lock`), !exclusive);
  if (held === undefined)
    throw new Error(
      `${addr} ${kind} is in use. Stop the process that runs this role before switching it.`,
    );
  return held;
}

/** The lease of a role run by hand (`hmu host`, `hmu runner`), so the worker does not take it meanwhile. */
export const nativeLease = (config: string, addr: string, kind: string) =>
  lease(config, addr, kind, kind !== "host");

const unavailableKey = (s: InstallSlot) => `${s.grant.project_id}\0${address(s)}\0${s.role.role}`;

/** The leases of the roles the worker runs; all released when the worker ends (dispose). */
export class Managed implements Disposable {
  readonly #held = new Map<string, FileLock>();
  readonly #reported = new Map<string, string>();
  readonly #refused = new Map<string, { project_id: string; repo: string; why: string }>();
  #refusedSaid = "[]";
  readonly #unavailable = new Map<
    string,
    { project_id: string; repo: string; role: string; why: string }
  >();
  #unavailableSaid = "[]";

  /** Release every lease: the worker ends (a process that goes on, as a test's, must not keep them). */
  [Symbol.dispose](): void {
    for (const l of this.#held.values()) l.close();
    this.#held.clear();
  }

  acquire(config: string, s: InstallSlot): void {
    const k = `${address(s)}\0${driverOf(s.role.role)}`;
    if (!this.#held.has(k))
      this.#held.set(k, lease(config, address(s), driverOf(s.role.role), true));
  }

  release(s: InstallSlot): void {
    const k = `${address(s)}\0${driverOf(s.role.role)}`;
    this.#held.get(k)?.close();
    this.#held.delete(k);
  }

  /** Keep the leases of `jobs`, and of every role a lane of which still runs. */
  retain(jobs: InstallSlot[], busy: (addr: string) => boolean): void {
    const keep = new Set(jobs.map((s) => `${address(s)}\0${driverOf(s.role.role)}`));
    for (const [k, l] of this.#held) {
      if (!keep.has(k) && !busy(k.split("\0")[0] as string)) {
        l.close();
        this.#held.delete(k);
      }
    }
    for (const [k, r] of this.#refused)
      if (!jobs.some((s) => s.grant.project_id === r.project_id && s.grant.repo.name === r.repo))
        this.#refused.delete(k);
    for (const k of this.#unavailable.keys())
      if (!jobs.some((s) => unavailableKey(s) === k)) this.#unavailable.delete(k);
    for (const a of this.#reported.keys())
      if (!jobs.some((s) => address(s) === a)) this.#reported.delete(a);
  }

  /** The grant's repository folder was refused (`why`) or is bound again (none). */
  refuse(s: InstallSlot, why: string | undefined): void {
    const k = `${s.grant.project_id}\0${s.grant.repo.name}`;
    if (why === undefined) this.#refused.delete(k);
    else this.#refused.set(k, { project_id: s.grant.project_id, repo: s.grant.repo.name, why });
  }

  /** The refused folders, for the machine's report. */
  refusals(): { project_id: string; repo: string; why: string }[] {
    return [...this.#refused.values()];
  }

  /** Whether the refusals changed since the last time this was asked and said yes. */
  refusalsChanged(): boolean {
    const now = JSON.stringify(this.refusals());
    if (now === this.#refusedSaid) return false;
    this.#refusedSaid = now;
    return true;
  }

  /** The role of `s` cannot be installed (`why`) or is installed again (none). */
  unavail(s: InstallSlot, why: string | undefined): void {
    const k = unavailableKey(s);
    if (why === undefined) this.#unavailable.delete(k);
    else
      this.#unavailable.set(k, {
        project_id: s.grant.project_id,
        repo: s.grant.repo.name,
        role: s.role.role,
        why: why
          .replace(/\p{Cc}+/gu, " ")
          .trim()
          .slice(0, 300),
      });
  }

  /** The roles left out, for the machine's report. */
  unavailables(): { project_id: string; repo: string; role: string; why: string }[] {
    return [...this.#unavailable.values()];
  }

  /** Whether the unavailable roles changed since the last time this was asked and said yes. */
  unavailableChanged(): boolean {
    const now = JSON.stringify(this.unavailables());
    if (now === this.#unavailableSaid) return false;
    this.#unavailableSaid = now;
    return true;
  }

  /** Whether the state of `addr` changed and is to be said: a new reason, or available again. */
  status(addr: string, reason: string | undefined): boolean {
    if (reason !== undefined) {
      if (this.#reported.get(addr) === reason) return false;
      this.#reported.set(addr, reason);
      return true;
    }
    return this.#reported.delete(addr);
  }
}

// The daily sweep of the `worktrees` folder.

export const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;

const folders = (dir: string) => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(dir, e.name));
  } catch {
    return [];
  }
};

/** Make every folder under `dir` writable by its owner. Links are not followed. */
function unlock(dir: string): void {
  let inside: string[];
  try {
    chmodSync(dir, 0o700);
    inside = folders(dir);
  } catch {
    return;
  }
  for (const d of inside) unlock(d);
}

/**
 * Remove `dir` whole. A build cache keeps some of its folders read-only, and
 * what is in them cannot be removed: when the removal stops, the folders are
 * made writable and it is tried once more.
 */
export function removeTree(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    unlock(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Sweep `root`: Run folders older than `days` go; the folders removed. A Run
 * folder is a repository of its own, so nothing of it is left in a project's
 * repository, and no project's repository is touched here. A folder that
 * cannot go never stops the others: it is told in the error thrown after the
 * whole sweep. With `end`, the owner's end-of-run command runs for each copy
 * in a Run folder first (worker-sweep-end.ts); a folder scanned with an error
 * is kept with all it holds.
 */
export async function sweep(
  root: string,
  days: number,
  remove: (dir: string) => void = removeTree,
  end?: SweepEnd,
  protectedRun: (dir: string) => boolean = () => false,
): Promise<string[]> {
  const protectedFolder = (run: string) =>
    protectedRun(run) || end?.quarantined?.(basename(run)) === true;
  const keep = days * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const gone: string[] = [];
  const kept: string[] = [];
  for (const project of folders(root)) {
    for (const repo of folders(project)) {
      for (const run of folders(join(repo, "runs"))) {
        if (protectedFolder(run)) continue;
        let old = false;
        try {
          old = now - statSync(run).mtimeMs > keep;
        } catch {
          old = false;
        }
        if (!old) continue;
        try {
          if (end === undefined) {
            remove(run);
            gone.push(run);
          } else if (
            await endSweptRun(
              run,
              root,
              end,
              () => unlock(run),
              () => !protectedFolder(run),
            )
          ) {
            // The command ran once per copy, through the ledger, before the removal.
            if (existsSync(run)) throw new Error("something was left in the folder");
            gone.push(run);
          } else if (!protectedFolder(run)) {
            kept.push(`${run}: kept, the end-of-run step could not see or end all of it`);
          }
        } catch (e) {
          kept.push(`${run}: ${(e as Error).message}`);
        }
      }
    }
  }
  if (kept.length > 0)
    throw new Error(
      `${gone.length} Run folders removed, ${kept.length} could not be removed; the first: ${kept[0]}`,
    );
  return gone;
}

// The worker's event stream: `ready`, `wake` or `changed` means look again.

export class Wake {
  #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  #partial = "";
  #pending: Promise<void> | undefined;

  async #next(m: Machine, token: string): Promise<void> {
    if (this.#reader === undefined) {
      const init: RequestInit & { tls?: unknown } = {
        headers: {
          Authorization: `Bearer ${token}`,
          "Hmu-Version": "1",
          Accept: "text/event-stream",
        },
        redirect: "manual",
      };
      if (m.ca_file !== null) init.tls = { ca: [await Bun.file(m.ca_file).text()] };
      const r = await fetch(`${m.server}/v1/worker/events`, init);
      if (!r.ok || r.body === null) throw new Error("no event stream");
      this.#reader = r.body.getReader();
      this.#partial = "";
    }
    const reader = this.#reader;
    for (;;) {
      let changed = false;
      let i = this.#partial.indexOf("\n");
      while (i >= 0) {
        const line = this.#partial.slice(0, i);
        this.#partial = this.#partial.slice(i + 1);
        if (
          line.startsWith("event:") &&
          ["ready", "wake", "changed"].includes(line.slice(6).trim())
        )
          changed = true;
        i = this.#partial.indexOf("\n");
      }
      if (changed) return;
      const { value, done } = await reader.read();
      if (done) throw new Error("the stream ended");
      if (this.#partial.length + value.length > 64 * 1024)
        throw new Error("an event line is too long");
      this.#partial += new TextDecoder().decode(value);
    }
  }

  /** Wait until there may be new work: an event, at most 15 s, or a stop. */
  async wait(m: Machine, token: string, stop: Stop): Promise<void> {
    if (this.#pending === undefined) {
      this.#pending = this.#next(m, token).finally(() => {
        this.#pending = undefined;
      });
    }
    // A drain asked for during the wait ends it once; one already on does not.
    let unsubscribe = () => {};
    const drain = stop.isDraining
      ? new Promise<never>(() => {})
      : new Promise<"drain">((resolve) => {
          unsubscribe = stop.onDrain(() => resolve("drain"));
        });
    const r = await Promise.race([
      this.#pending.then(
        () => "event" as const,
        () => "broken" as const,
      ),
      Bun.sleep(15_000).then(() => "timeout" as const),
      stop.stopped().then(() => "stop" as const),
      drain,
    ]).finally(unsubscribe);
    if (r === "broken") {
      this.#reader?.cancel().catch(() => {});
      this.#reader = undefined;
      await stop.sleep(Bun.sleep(3000));
    }
  }

  close(): void {
    this.#reader?.cancel().catch(() => {});
    this.#reader = undefined;
  }
}
