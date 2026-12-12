/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket that waits for a Ticket of another Request of the same project:
// it is Ready once that Ticket is Done, waits for a person when that Ticket
// is cancelled or superseded, and a circle across the two Requests is refused.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { type Post, ticketTx, workBlockers, workTicketById } from "../src/project/work.ts";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { releaseDependents } from "../src/project/work-shape.ts";
import { workEditTicket } from "../src/project/work-ticket-edit.ts";
import { immediate } from "../src/tx.ts";
import { ALL, type Board, lineIn, newBoard, post } from "./board-support.ts";
import { thrown } from "./support.ts";

const intents = (b: Board, id: string) =>
  workDispatchOpen(b.db)
    .filter((i) => i.ticket_id === id)
    .map((i) => i.purpose);

/** Ticket `id` ends `ended` and its dependents are released (lines from `template`). */
function end(b: Board, id: string, ended: string, now: number, template: Post | null = null): void {
  write(b.db, (c) =>
    immediate(c, (tx) => {
      tx.query("UPDATE work_tickets SET state=?2 WHERE id=?1").run(id, ended);
      const blocker = ticketTx(tx, id);
      if (blocker === null) throw new Error(`no ${id}`);
      releaseDependents(b.db, tx, blocker, b.by(now), template, 4096, ended, null);
    }),
  );
}

/** The lines of the thread of Ticket `id`, and the line its `dependency` entry names. */
function lines(b: Board, id: string) {
  return write(b.db, (c) => {
    const thread = ticketTx(c, id)?.thread_id ?? "";
    const chats = c
      .query<{ chat_id: string; body: string }, [string]>(
        "SELECT chat_id, body FROM messages WHERE thread_id=?1 AND id<>?1 ORDER BY rowid",
      )
      .all(thread);
    const logged = c
      .query<{ line: string | null }, [string]>(
        "SELECT message_id AS line FROM work_log WHERE item_id=?1 AND op='dependency'",
      )
      .all(id);
    return { chats, logged };
  });
}

/** Request A (`ra`) with Ticket TA, and Request B (`rb`) whose TB waits for TA. */
function across() {
  const b = newBoard();
  b.building("RA", "ra");
  b.building("RB", "rb");
  b.ticket("TA", "RA");
  const tb = b.ticket("TB", "RB", ["TA"]);
  return { b, tb };
}

test("c1: a Ticket of Request B blocked by a Ticket of Request A is Ready once A's Ticket is Done", () => {
  const { b, tb } = across();
  expect(tb.state).toBe("backlog");
  expect(workBlockers(b.db, "TB").map((x) => x.name)).toEqual(["ra#1"]);
  expect(intents(b, "TB")).toEqual([]);
  end(b, "TA", "done", 900);
  const after = workTicketById(b.db, "TB");
  expect([after?.state, after?.waits]).toEqual(["ready", null]);
  expect(intents(b, "TB")).toEqual(["build"]);
});

test("c1: with A's Ticket cancelled or superseded, B's Ticket stays in Backlog for a person", () => {
  for (const ended of ["cancelled", "superseded"]) {
    const { b } = across();
    end(b, "TA", ended, 900);
    const after = workTicketById(b.db, "TB");
    expect([after?.state, after?.waits]).toEqual(["backlog", "person"]);
    expect(intents(b, "TB")).toEqual([]);
    const why = write(b.db, (c) =>
      c
        .query<{ note: string }, []>(
          "SELECT note FROM work_log WHERE item_id='TB' AND op='dependency'",
        )
        .all(),
    );
    expect(why).toEqual([{ note: `Blocker ra#1 was ${ended}. A person decides how to proceed.` }]);
  }
});

test("a blocker of another group that ended is not named in the dependent's line", () => {
  const b = newBoard();
  b.group("G1");
  b.building("RA", "ra");
  b.build(b.requestIn("G1", "RB", "rb"));
  b.ticket("TA", "RA");
  b.ticket("TB", "RB", ["TA"]);
  // The template is a line of the blocker's group (the built-in one).
  const [now, line] = b.tick();
  end(b, "TA", "cancelled", now, post(line, line, now));
  expect(workTicketById(b.db, "TB")?.waits).toBe("person");
  // No line of G1's Ticket goes to the blocker's group: the journal entry only.
  expect(lines(b, "TB")).toEqual({ chats: [], logged: [{ line: null }] });
  const leaked = write(b.db, (c) =>
    c.query<{ n: number }, []>("SELECT count(*) AS n FROM messages WHERE body LIKE 'rb#1:%'").get(),
  );
  expect(leaked?.n).toBe(0);
  const why = write(b.db, (c) =>
    c
      .query<{ note: string }, []>(
        "SELECT note FROM work_log WHERE item_id='TB' AND op='dependency'",
      )
      .all(),
  );
  expect(why).toEqual([
    {
      note: "Blocked by a Ticket that is not shown to you. It was cancelled. A person decides how to proceed.",
    },
  ]);
});

test("a dependent of another Request in the same group gets its line in its own thread", () => {
  const { b } = across();
  const [now, line] = b.tick();
  end(b, "TA", "done", now, post(line, line, now));
  const got = lines(b, "TB");
  expect(got.chats).toEqual([{ chat_id: ALL, body: "rb#1: Its last blocker landed." }]);
  expect(got.logged[0]?.line).not.toBeNull();
});

test("c1: a circle across two Requests is refused", () => {
  const b = newBoard();
  // Request A in Shaping: its Ticket stays in Backlog, where what it waits for may change.
  b.spec(b.moved(b.request("RA", "ra"), "shaping"), "Goal: one page.");
  b.building("RB", "rb");
  const ta = b.ticket("TA", "RA");
  b.ticket("TB", "RB", ["TA"]);
  const [now, line] = b.tick();
  const e = thrown(() =>
    workEditTicket(
      b.db,
      ta.id,
      ta.rev,
      { blocked_by: ["TB"] },
      b.by(now),
      lineIn(ta.chat_id, line, ta.thread_id, now),
    ),
  );
  expect(e.detail.kind).toBe("work_rule");
  expect(String((e.detail as { message?: string }).message)).toContain("circle");
  expect(workBlockers(b.db, "TA")).toEqual([]);
});
