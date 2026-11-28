/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outbound A2A outbox in the store (hitmeup-store tests/a2a_outbox.rs):
// a member's DM to a live remote agent is queued with the message, in its
// transaction, or not at all; only owners and admins register remotes; an
// answer is imported once, into its request's DM; the entry moves queued ->
// accepted -> done, and only due entries are taken. And a frozen request
// goes with its message (tests/a2a_outbox_erase.rs).

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { A2aImport } from "../src/project/a2a-outbox.ts";
import {
  a2aImported,
  a2aOut,
  a2aOutAccepted,
  a2aOutDue,
  a2aOutFinish,
  a2aOutFreeze,
  a2aOutNoticed,
  a2aOutNoticeLater,
  a2aOutRetry,
  a2aRemoteContext,
} from "../src/project/a2a-outbox-state.ts";
import { a2aRemoteOfDm, createA2aRemote, revokeA2aRemote } from "../src/project/a2a-remotes.ts";
import { deleteMessage } from "../src/project/edits.ts";
import { closeProject, createProject, openProject, type ProjectDb } from "../src/project/index.ts";
import { dmThread, message } from "../src/project/message-reads.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { human, lost, sendAs } from "./a2a-support.ts";
import { ME } from "./replica-support.ts";
import { tempDir, thrown } from "./support.ts";

const AT = { endpoint: "https://b.example/a2a", card_url: "https://b.example/card.json" };

function setup(): { db: ProjectDb; path: string; remote: string; dm: string } {
  const path = join(tempDir(), "projects/ME/project.db");
  const db = createProject(path, ME);
  insertPrincipal(db, human("ALEX", "owner"));
  insertPrincipal(db, human("BOB", "member"));
  expect(thrown(() => createA2aRemote(db, "bbot", AT, "t", null, "BOB", 5)).kind).toBe("forbidden");
  const remote = createA2aRemote(db, "bbot", AT, "t", null, "ALEX", 5);
  const x = { endpoint: "https://x", card_url: "https://x" };
  expect(thrown(() => createA2aRemote(db, "BBOT", x, null, null, "ALEX", 6)).kind).toBe(
    "name_taken",
  );
  return { db, path, remote, dm: dmThread(db, ["ALEX", remote], 10) };
}

/** A DM to the remote (`out`) or an import from it, as message `id` at `at`. */
const out = (db: ProjectDb, id: string, chat: string, sender: string, remote: string, at: number) =>
  sendAs(db, [id, id, chat, sender], { kind: "a2a_out", remote }, [], { created_at: at });

const imported = (
  db: ProjectDb,
  id: string,
  chat: string,
  sender: string,
  i: A2aImport,
  at: number,
) => sendAs(db, [id, id, chat, sender], { kind: "a2a_import", import: i }, [], { created_at: at });

describe("the outbound A2A outbox", () => {
  test("a DM to a live remote is queued with it, or not at all", () => {
    const { db, remote, dm } = setup();
    expect(a2aRemoteOfDm(db, dm)).toBe(remote);
    out(db, "M1", dm, "ALEX", remote, 10);
    const e = a2aOut(db, "M1");
    expect([e?.state, e?.thread_id, e?.sender_id]).toEqual(["queued", dm, "ALEX"]);
    // Not this sender's DM with it, a DM of three, the remote itself.
    const three = dmThread(db, ["ALEX", "BOB", remote], 10);
    expect(lost(() => out(db, "X1", dm, "BOB", remote, 11))).toBe(true);
    expect(lost(() => out(db, "X2", three, "ALEX", remote, 11))).toBe(true);
    expect(lost(() => out(db, "X3", dm, remote, remote, 11))).toBe(true);
    // Revoked: nothing more, and what waited fails.
    expect(revokeA2aRemote(db, remote, "ALEX", 12)).toBe(true);
    expect(lost(() => out(db, "X4", dm, "ALEX", remote, 13))).toBe(true);
    expect(a2aOut(db, "M1")?.state).toBe("failed");
    for (const id of ["X1", "X2", "X3", "X4"])
      expect([message(db, id), a2aOut(db, id)]).toEqual([null, null]);
  });

  test("an answer is imported once, and the entry moves on", () => {
    const { db, remote, dm } = setup();
    out(db, "M1", dm, "ALEX", remote, 10);
    out(db, "M2", dm, "ALEX", remote, 50);
    // Only what is due.
    expect(a2aOutDue(db, 10, 20).map((e) => e.message_id)).toEqual(["M1"]);
    a2aOutAccepted(db, "M1", "RT1", "RC1", 30, 20);
    expect(a2aRemoteContext(db, dm)).toBe("RC1");
    expect(a2aOutDue(db, 10, 25)).toEqual([]);
    a2aOutRetry(db, "M1", 1, 40, "open", 30);
    const e = a2aOut(db, "M1");
    expect([e?.state, e?.remote_task_id, e?.attempts]).toEqual(["accepted", "RT1", 1]);
    // The answer: from the remote, in the request's DM, once.
    const answer = (key: string, notice = false): A2aImport => ({
      remote_id: remote,
      remote_message_id: key,
      request_id: "M1",
      notice,
    });
    imported(db, "A1", dm, remote, answer("r-1"), 60);
    expect(a2aImported(db, remote, "r-1")).toBe(true);
    expect(lost(() => imported(db, "A2", dm, remote, answer("r-1"), 60))).toBe(true);
    const other = dmThread(db, ["BOB", remote], 10);
    expect(lost(() => imported(db, "A3", other, remote, answer("r-2"), 61))).toBe(true);
    expect(lost(() => imported(db, "A4", dm, "ALEX", answer("r-3"), 62))).toBe(true);
    // The request is frozen once: a later freeze keeps the first.
    expect(a2aOutFreeze(db, "M1", '{"text":"a"}')).toBe('{"text":"a"}');
    expect(a2aOutFreeze(db, "M1", '{"text":"b"}')).toBe('{"text":"a"}');
    // The task's context is the first acceptance's.
    expect(a2aOut(db, "M1")?.remote_context_id).toBe("RC1");
    // Finished: the remote's content no longer comes in; our notice does.
    expect(a2aOutFinish(db, "M1", "completed", null, null, 70)).toBe(true);
    expect(a2aOutFinish(db, "M1", "failed", "late", "late", 71)).toBe(false);
    expect(a2aOut(db, "M1")?.state).toBe("completed");
    expect(lost(() => imported(db, "A5", dm, remote, answer("r-5"), 60))).toBe(true);
    imported(db, "A6", dm, remote, answer("notice:M1", true), 60);
  });

  test("a revoke fences answers in flight, and keeps a notice until delivered", () => {
    const { db, path, remote, dm } = setup();
    out(db, "M1", dm, "ALEX", remote, 10);
    a2aOutAccepted(db, "M1", "RT1", null, 30, 20);
    // Revoked while an answer is in flight: the answer is refused at commit.
    expect(revokeA2aRemote(db, remote, "ALEX", 40)).toBe(true);
    const answer = (key: string, notice: boolean): A2aImport => ({
      remote_id: remote,
      remote_message_id: key,
      request_id: "M1",
      notice,
    });
    expect(lost(() => imported(db, "A1", dm, remote, answer("msg:r-1", false), 41))).toBe(true);
    // The end and its notice were written together; it stays due until
    // delivered, also after a restart (a new open of the file).
    const e = a2aOut(db, "M1");
    expect([e?.state, e?.notice]).toEqual([
      "failed",
      "A2A: the request failed: the remote agent was revoked",
    ]);
    expect(a2aOutDue(db, 10, 41).map((x) => x.message_id)).toEqual(["M1"]);
    a2aOutNoticeLater(db, "M1", 100, 42);
    expect(a2aOutDue(db, 10, 99)).toEqual([]);
    closeProject(db);
    const again = openProject(path, ME);
    expect(a2aOutDue(again, 10, 100)).toHaveLength(1);
    a2aOutNoticed(again, "M1", 101);
    expect(a2aOutDue(again, 10, 200)).toEqual([]);
    // A sender removed meanwhile is told nothing (no new work for it).
    const c = new Database(path);
    c.run("UPDATE principals SET removed_at=150 WHERE id='ALEX'");
    c.close();
    expect(lost(() => imported(again, "A2", dm, remote, answer("notice:M1", true), 151))).toBe(
      true,
    );
    closeProject(again);
  });
});

const FROZEN =
  '{"text":"the secret plan","files":[{"sha256":"ab","name":"p.txt"}],"hops":0,"contextId":"C"}';

describe("a frozen A2A request goes with its message", () => {
  test("a deletion erases the frozen request in its transaction", () => {
    const { db, remote, dm } = setup();
    out(db, "M1", dm, "ALEX", remote, 10);
    expect(a2aOutFreeze(db, "M1", FROZEN)).not.toBeNull();
    deleteMessage(db, "M1", "ALEX", 20);
    expect(JSON.parse(a2aOut(db, "M1")?.request ?? "null")).toEqual({
      hops: 0,
      contextId: "C",
      erased: true,
    });
  });

  test("a freeze read before a deletion writes nothing after it", () => {
    const { db, remote, dm } = setup();
    out(db, "M1", dm, "ALEX", remote, 10);
    // The worker read the message, then it was deleted, then it freezes.
    deleteMessage(db, "M1", "ALEX", 20);
    expect(a2aOutFreeze(db, "M1", FROZEN)).toBeNull();
    expect(a2aOut(db, "M1")?.request).toBeNull();
  });
});
