/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { finishHeld, takeCarry } from "../src/carry-over.ts";
import { folderOfKept } from "../src/runner-recover.ts";
import {
  attemptSalvage,
  clearSavedSalvage,
  maintainSalvage,
  pendingSalvage,
  queueSalvage,
  sendSalvageNotices,
} from "../src/runner-salvage.ts";
import * as kept from "../src/runner-state.ts";
import {
  entryId,
  FOLDER,
  listSalvaged,
  readEntry,
  salvage,
  salvageLock,
  salvageStatus,
  saveNote,
} from "../src/salvage.ts";
import { GiB, HOUR, legacySalvageRoot, salvageRoots } from "../src/salvage-location.ts";
import { copySalvage } from "../src/salvage-transfer.ts";
import { tmp } from "./carry-over-support.ts";
import { machine, worker } from "./runner-plan-recover-support.ts";
import { configureSalvage } from "./runner-support.ts";

const handoff = {
  run: { id: "R1", purpose: "build", fence: 1 },
  ticket: { id: "T1" },
  repo: { name: "repo" },
};
const input = {
  run_id: "R1",
  purpose: "build",
  subject: "T1",
  start_commit: null,
  reason: "claim lost",
};
const legacyInput = { ...input, at: new Date(0) };
const content = (folder: string, text = "work") => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "regular"), text);
};
const rootOf = (config: string) => join(config, "volume", "salvage");

describe("salvage transfers", () => {
  test("skips a socket and FIFO and keeps symbolic links without following them", async () => {
    const dir = tmp();
    const folder = join(dir, "run");
    content(folder);
    writeFileSync(join(dir, "outside"), "outside");
    symlinkSync("../outside", join(folder, "outside"));
    symlinkSync("regular", join(folder, "inside"));
    expect(Bun.spawnSync(["mkfifo", join(folder, "fifo")]).exitCode).toBe(0);
    const server = Bun.serve({ unix: join(folder, "socket"), fetch: () => new Response() });
    try {
      const s = await salvage(join(dir, "salvage"), folder, input);
      const copy = join(s.dir, FOLDER);
      expect(readdirSync(copy).sort()).toEqual(["inside", "outside", "regular"]);
      expect(readlinkSync(join(copy, "outside"))).toBe("../outside");
      expect(readFileSync(join(copy, "inside"), "utf8")).toBe("work");
      expect(existsSync(folder)).toBe(false);
      expect(listSalvaged(join(dir, "salvage"))).toHaveLength(1);
    } finally {
      void server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tries the next file after a copy error and removes the incomplete stage", async () => {
    const dir = tmp();
    const folder = join(dir, "run");
    content(folder);
    writeFileSync(join(folder, "second"), "keep this too");
    const root = join(dir, "salvage");
    mkdirSync(root);
    const id = entryId();
    let fileAttempts = 0;
    try {
      await expect(
        copySalvage(root, folder, input, id, {
          ageMs: Infinity,
          maxBytes: Infinity,
          floor: 0,
          free: () => {
            if (existsSync(join(root, `.copy-${id}`, FOLDER)) && ++fileAttempts === 1) {
              using _carry = salvageLock(root);
              expect(listSalvaged(root)).toEqual([]);
              throw new Error("injected file error");
            }
            return GiB;
          },
        }),
      ).rejects.toThrow("injected file error");
      expect(fileAttempts).toBe(2);
      expect(readdirSync(root).sort()).toEqual([".copy.lock", ".lock"]);
      expect(readFileSync(join(folder, "regular"), "utf8")).toBe("work");
      expect(readFileSync(join(folder, "second"), "utf8")).toBe("keep this too");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("clears abandoned stages and serializes carry claims, keeping legacy entries visible", async () => {
    const m = machine();
    const w = worker(m);
    try {
      const root = rootOf(m.configDir);
      const stage = join(root, `.copy-${entryId()}`);
      content(join(stage, FOLDER));
      expect(listSalvaged(root)).toEqual([]);
      const old = join(m.dir, "old");
      content(old);
      const legacy = await salvage(legacySalvageRoot(m.configDir), old, legacyInput);
      const source = join(m.dir, "new");
      content(source);
      queueSalvage(w.r, source, null, input.reason);
      const copying = attemptSalvage(w.r, source, handoff, "R2");
      expect(await attemptSalvage(w.r, source, handoff, "R2")).toEqual({ waiting: true });
      expect(await copying).toHaveProperty("saved");
      expect(existsSync(stage)).toBe(false);
      expect(salvageStatus(w.r.env).salvaged).toHaveLength(2);
      const roots = salvageRoots(w.r.env);
      const claims = await Promise.all([
        takeCarry(roots, handoff, "A", ""),
        takeCarry(roots, handoff, "B", ""),
        takeCarry(roots, handoff, "C", ""),
      ]);
      expect(claims.filter(Boolean)).toHaveLength(2);
      expect(claims[0]?.entry.dir).toBe(legacy.dir);
      expect(existsSync(legacy.dir)).toBe(true);
    } finally {
      w.close();
    }
  });
});

describe("worker salvage policy", () => {
  test("recovers an already published copy without publishing it twice", async () => {
    const m = machine();
    let copy: string;
    const folder = join(m.dir, "original");
    const root = rootOf(m.configDir);
    content(folder);
    mkdirSync(root);
    const first = worker(m);
    try {
      queueSalvage(first.r, folder, null, input.reason);
      const job = pendingSalvage(m.configDir, folder);
      if (job === undefined) throw new Error("expected a queued transfer");
      copy = (await copySalvage(root, folder, input, job.id, undefined, true)).dir;
    } finally {
      first.close();
    }
    const next = worker(m);
    try {
      expect(salvageStatus(next.r.env).carry_overs).toEqual([]);
      expect(existsSync(folder)).toBe(true);
      expect(await attemptSalvage(next.r, folder, handoff, "R1")).toEqual({ saved: copy });
      expect(existsSync(folder)).toBe(false);
      expect(salvageStatus(next.r.env).carry_overs).toHaveLength(1);
      expect(listSalvaged(root)).toHaveLength(1);
    } finally {
      next.close();
    }
  });
  test("waits when a recorded publication cannot be exposed until its volume returns", async () => {
    const m = machine();
    const w = worker(m);
    try {
      const folder = join(m.dir, "original");
      content(folder);
      queueSalvage(w.r, folder, null, input.reason);
      const saved = await attemptSalvage(w.r, folder, handoff, "R1");
      if (!("saved" in saved)) throw new Error("expected a saved transfer");
      const { note } = readEntry(saved.saved);
      if (note === undefined) throw new Error("expected a salvage note");
      // The transfer record was written, but the process stopped before clearing source_pending.
      saveNote(saved.saved, { ...note, source_pending: true });
      const volume = join(m.configDir, "volume");
      renameSync(volume, `${volume}-away`);
      expect(await attemptSalvage(w.r, folder, handoff, "R1")).toEqual({ waiting: true });
      expect(pendingSalvage(m.configDir, folder)?.saved).toBe(saved.saved);
      renameSync(`${volume}-away`, volume);
      expect(await attemptSalvage(w.r, folder, handoff, "R1")).toEqual(saved);
      expect(salvageStatus(w.r.env).carry_overs).toHaveLength(1);
    } finally {
      w.close();
    }
  });
  test("retries an unset destination on schedule after a restart, then forgets the Run and posts its reason", async () => {
    const m = machine();
    configureSalvage(m.configDir, {
      worktrees: undefined,
      salvage_retry_minutes: 1,
      salvage_max_attempts: 2,
    });
    let now = 100_000;
    const k: kept.Kept = {
      handoff,
      gone: true,
      end_key: "end",
      end: null,
      push_refusals: 0,
      last_push_refusal: null,
    };
    let folder: string;
    {
      const w = worker(m);
      w.r.env.now = () => now;
      try {
        folder = folderOfKept(w.r, k);
        content(join(folder, "agent"));
        kept.keep(m.state, k);
        await w.as(() => w.r.pass());
        expect(pendingSalvage(m.configDir, folder)?.count).toBe(1);
      } finally {
        w.close();
      }
    }
    now += 59_999;
    const w = worker(m);
    w.r.env.now = () => now;
    try {
      await w.as(() => w.r.pass());
      expect(kept.all(m.state)).toHaveLength(1);
      expect(pendingSalvage(m.configDir, folder)?.count).toBe(1);
      now++;
      await w.as(() => w.r.pass());
      expect(kept.all(m.state)).toEqual([]);
      expect(pendingSalvage(m.configDir, folder)?.count).toBe(2);
      expect(readFileSync(join(folder, "agent", "regular"), "utf8")).toBe("work");
      expect(existsSync(rootOf(m.configDir))).toBe(false);
      expect(existsSync(legacySalvageRoot(m.configDir))).toBe(false);
      const messages = m.calls.filter((call) => call.path.endsWith("/messages"));
      expect(messages).toHaveLength(1);
      expect(messages[0]?.body.body).toContain("configure an absolute worktrees directory");
      expect(m.said.join("\n")).toContain("stopped after 2 attempt");
    } finally {
      w.close();
    }
  });

  test("refuses a missing, blocked or unmounted destination and retains the original", async () => {
    for (const problem of ["missing", "blocked", "unmounted"]) {
      const m = machine();
      const w = worker(m);
      const worktrees = join(m.configDir, "volume", "worktrees");
      configureSalvage(m.configDir, { salvage_max_attempts: 1 });
      if (problem === "missing") rmSync(worktrees, { recursive: true });
      else if (problem === "blocked") writeFileSync(rootOf(m.configDir), "blocked");
      else {
        writeFileSync(
          join(m.configDir, "worker", "salvage-volume.json"),
          JSON.stringify({ worktrees, mount: join(m.configDir, "volume") }),
        );
      }
      try {
        const folder = join(m.dir, "original");
        content(folder);
        queueSalvage(w.r, folder, null, input.reason);
        expect(await attemptSalvage(w.r, folder, handoff, "R1")).toHaveProperty("failed");
        expect(readFileSync(join(folder, "regular"), "utf8")).toBe("work");
        expect(existsSync(rootOf(m.configDir))).toBe(problem === "blocked");
      } finally {
        w.close();
      }
    }
  });

  test("age and size prune eligible entries oldest first, keeping an active carry and all legacy entries", async () => {
    const m = machine();
    configureSalvage(m.configDir, { salvage_max_gib: 12 / GiB, salvage_keep_days: 1 });
    const w = worker(m);
    let now = 48 * HOUR;
    w.r.env.now = () => now;
    const save = async (id: string) => {
      const folder = join(m.dir, id);
      content(folder);
      queueSalvage(w.r, folder, null, input.reason);
      const outcome = await attemptSalvage(w.r, folder, handoff, id);
      if (!("saved" in outcome)) throw new Error(JSON.stringify(outcome));
      return outcome.saved;
    };
    try {
      const active = await save("active");
      expect((await takeCarry(salvageRoots(w.r.env), handoff, "NEW", ""))?.entry.dir).toBe(active);
      now++;
      const oldest = await save("oldest");
      now++;
      const middle = await save("middle");
      now++;
      const latest = await save("latest");
      expect([active, oldest, middle, latest].map(existsSync)).toEqual([true, false, true, true]);
      const folder = join(m.dir, "legacy");
      content(folder);
      const legacy = await salvage(legacySalvageRoot(m.configDir), folder, legacyInput);
      now += 25 * HOUR;
      maintainSalvage(w.r.env);
      expect([active, middle, latest, legacy.dir].map(existsSync)).toEqual([
        true,
        false,
        false,
        true,
      ]);
      finishHeld(salvageRoots(w.r.env), handoff, "NEW");
      maintainSalvage(w.r.env);
      expect(existsSync(active)).toBe(false);
    } finally {
      w.close();
    }
  });

  test("rejects an oversized copy and a copy that would cross the free-space floor", async () => {
    const m = machine();
    const w = worker(m);
    const oversize = join(m.dir, "big");
    const lowSpace = join(m.dir, "small");
    content(oversize, "five!");
    content(lowSpace, "four");
    try {
      configureSalvage(m.configDir, { salvage_max_gib: 4 / GiB, salvage_max_attempts: 1 });
      queueSalvage(w.r, oversize, null, input.reason);
      expect(await attemptSalvage(w.r, oversize, handoff, "R1")).toHaveProperty(
        "failed",
        expect.stringContaining("size limit"),
      );
      configureSalvage(m.configDir, { free_space_floor_gb: 10 / GiB, salvage_max_attempts: 1 });
      w.r.env.var = (key) => (key === "HMU_WORKER_FREE_BYTES" ? "13" : undefined);
      queueSalvage(w.r, lowSpace, null, input.reason);
      expect(await attemptSalvage(w.r, lowSpace, handoff, "R2")).toHaveProperty(
        "failed",
        expect.stringContaining("free-space floor"),
      );
      expect([oversize, lowSpace].map(existsSync)).toEqual([true, true]);
      expect(listSalvaged(rootOf(m.configDir))).toEqual([]);
    } finally {
      w.close();
    }
  });

  test("alerts once per threshold crossing across workers, and re-arms after a rolling hour", async () => {
    const m = machine();
    configureSalvage(m.configDir, { salvage_warn_entries: 2 });
    let now = HOUR;
    const save = async (count: number) => {
      const w = worker(m);
      w.r.env.now = () => now++;
      try {
        for (let n = 0; n < count; n++) {
          const folder = join(m.dir, "run");
          content(folder);
          queueSalvage(w.r, folder, null, input.reason);
          expect(await attemptSalvage(w.r, folder, handoff, "R1")).toHaveProperty("saved");
          clearSavedSalvage(w.r, folder);
        }
        await sendSalvageNotices(w.r);
      } finally {
        w.close();
      }
    };
    const notices = () => m.calls.filter((call) => call.path.endsWith("/messages"));
    await save(2);
    expect(notices()).toHaveLength(0);
    await save(2);
    await save(1);
    expect(notices()).toHaveLength(1);
    now += HOUR;
    await save(3);
    expect(notices()).toHaveLength(2);
    expect(m.said.filter((line) => line.includes("exceeded 2 salvage entries"))).toHaveLength(2);
  });
});
