/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Chain asks in the store: a rule of alpha asks beta with no Ticket. The same
// event and rule send once, the depth limit stops a send with a reason on the
// source card, and the Done of beta's Request lands in the source's thread.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { logTx, type Request, workRequest } from "../src/project/work.ts";
import { workAskById, workAskOrigin, workChainAsks } from "../src/project/work-ask.ts";
import { askStateTx } from "../src/project/work-ask-answer.ts";
import { workAskDue } from "../src/project/work-ask-outbox.ts";
import { workReceiveAskUpdate } from "../src/project/work-ask-receive.ts";
import { chainAskId, type NewChainAsk, workSendChainAsk } from "../src/project/work-chain-ask.ts";
import { workChainLines } from "../src/project/work-chain-lines.ts";
import { immediate } from "../src/tx.ts";
import { LA, LB, link, pump, rows } from "./ask-support.ts";
import { type Board, lineIn, newBoard } from "./board-support.ts";
import { thrown } from "./support.ts";

/** alpha (A) and beta (B), linked both ways; alpha has Request `site` in Building. */
function chainPair() {
  const a = newBoard();
  const b = newBoard();
  link(a, LA, "beta");
  link(b, LB, "alpha");
  const src = a.building("R1", "site");
  return { a, b, src };
}

/** Rule `rule` of board `on` asks over `over` for the Done of Request `src`. */
function chainAsk(on: Board, over: string, src: Request, rule = "archive", text = "Archive site.") {
  const [now] = on.tick();
  const a: NewChainAsk = {
    link: over,
    rule,
    event_key: `request_done:${src.id}`,
    source: { kind: "request", id: src.id },
    title: "Archive the release",
    text,
  };
  return workSendChainAsk(on.db, a, on.by(now), null);
}

const offers = (b: Board) =>
  rows<{ n: number }>(
    b,
    `SELECT count(*) AS n FROM work_ask_outbox WHERE direction='out' AND event LIKE '{"kind":"offer"%'`,
  )[0]?.n;

test("the same event and rule send one chain ask and make one Request over there", () => {
  const { a, b, src } = chainPair();
  const first = chainAsk(a, LA, src);
  expect([first.ticket_id, first.source_kind, first.source_id, first.rule_id, first.depth]).toEqual(
    [null, "request", src.id, "archive", 1],
  );
  expect(first.id).toBe(chainAskId(`request_done:${src.id}`, "archive"));
  expect(first.outcome).toBeNull();
  // The event again (a retry of the trigger): the same ask, nothing new.
  const again = chainAsk(a, LA, src);
  expect(again).toEqual(first);
  expect(offers(a)).toBe(1);
  // The offer carries the chain fields; the Request over there remembers them.
  const offer = JSON.parse(workAskDue(a.db, 10_000)[0]?.event ?? "{}");
  expect([offer.chain, offer.ticket_name]).toEqual([{ depth: 1, source: "site" }, "site"]);
  expect(pump(a, b, LB, 10_000)).toEqual(["offer"]);
  expect(chainAsk(a, LA, src).id).toBe(first.id);
  expect(pump(a, b, LB, 10_001)).toEqual([]);
  expect(rows(b, "SELECT count(*) AS n FROM work_requests")).toEqual([{ n: 1 }]);
  const made = rows<{ request_id: string }>(b, "SELECT request_id FROM work_ask_origins")[0];
  const o = workAskOrigin(b.db, made?.request_id ?? "");
  expect([o?.depth, o?.chain_source, o?.ask_id]).toEqual([1, "site", first.id]);
  // The source card says where it went, once.
  const lines = workChainLines(a.db, "request", src.id);
  expect(lines.map((l) => [l.kind, l.text])).toEqual([
    ["sent", "Asked beta by rule archive: Archive the release"],
  ]);
  expect(workChainAsks(a.db, "request", src.id).map((x) => x.id)).toEqual([first.id]);
  // Other words under the same event and rule are a misuse of the key.
  expect(thrown(() => chainAsk(a, LA, src, "archive", "Archive it all.")).detail.kind).toBe(
    "idempotency_key_reused",
  );
  // Another rule on the same event is another ask.
  expect(chainAsk(a, LA, src, "notify").id).not.toBe(first.id);
});

test("above chain_depth_max nothing is sent and the source card says why", () => {
  const { a, b, src } = chainPair();
  chainAsk(a, LA, src);
  pump(a, b, LB, 10_000);
  const r = rows<{ id: string }>(b, "SELECT request_id AS id FROM work_ask_origins")[0]?.id ?? "";
  // beta's Request is at depth 1: its own rule asks at depth 2, under the default limit.
  write(b.db, (c) =>
    c.run(`INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in,
         allow_dm, state, created_by, created_at, peer_link_id)
       VALUES ('LG', 'GAMMA', 'gamma', 'https://gamma', '[]', '[]', '[]', 0, 'active', 'A', 1, 'PG')`),
  );
  const r2 = workRequest(b.db, r);
  if (r2 === null) throw new Error("no Request");
  expect(chainAsk(b, "LG", r2, "site").depth).toBe(2);
  // With the limit at 1, the rule back to alpha would make depth 2: stopped.
  write(b.db, (c) =>
    c.run(
      "INSERT INTO settings(key,value,updated_at,updated_by) VALUES('chain_depth_max','1',1,'A')",
    ),
  );
  const stopped = chainAsk(b, LB, r2, "back");
  expect([stopped.outcome, stopped.depth]).toEqual(["stopped", 2]);
  expect(JSON.parse(stopped.outcome_data ?? "{}")).toEqual({ depth: 2, max: 1 });
  // Only the ask to gamma was ever queued.
  expect(offers(b)).toBe(1);
  // A repeat of the event changes nothing.
  expect(chainAsk(b, LB, r2, "back")).toEqual(stopped);
  const lines = workChainLines(b.db, "request", r).filter((l) => l.kind === "stopped");
  expect(lines.length).toBe(1);
  expect(lines[0]?.text).toContain("chain_depth_max 1");
  expect(lines[0]?.text).toContain("depth 2");
  // The Request's journal has the same line.
  const journal = rows<{ op: string; note: string }>(
    b,
    `SELECT op, note FROM work_log WHERE item_id='${r}' AND op='chain_stopped'`,
  );
  expect(journal.length).toBe(1);
  expect(journal[0]?.note).toContain("chain_depth_max 1");
});

test("a rule over a link that is not active is skipped with a line on the group card", () => {
  const a = newBoard();
  link(a, LA, "gamma", "revoked");
  write(a.db, (c) =>
    c.run(`INSERT INTO request_groups(id,seq,code,state,reason,decision_id,created_at,created_by,updated_at)
      VALUES('G1',1,'g1','done','One release.','D1',1,'A',1)`),
  );
  const [now] = a.tick();
  const g = { kind: "group" as const, id: "G1" };
  const ask = { link: LA, rule: "site", event_key: "group_release_published:G1", source: g };
  const made = workSendChainAsk(
    a.db,
    { ...ask, title: "Publish the release", text: "Put v1.2.0 on the site." },
    a.by(now),
    null,
  );
  expect([made.outcome, made.depth]).toEqual(["skipped", 1]);
  expect(offers(a)).toBe(0);
  expect(workChainLines(a.db, "group", "G1").map((l) => [l.kind, l.text])).toEqual([
    ["skipped", "Rule site was skipped: the link to gamma is not active."],
  ]);
});

test("beta's Done lands in the thread of alpha's source Request with its result, once", () => {
  const { a, b, src } = chainPair();
  const sent = chainAsk(a, LA, src);
  pump(a, b, LB, 10_000);
  const r = rows<{ id: string }>(b, "SELECT request_id AS id FROM work_ask_origins")[0]?.id ?? "";
  // beta's Request is Done in a group with a pull request; its agent's last word is a note.
  write(b.db, (c) =>
    immediate(c, (tx) => {
      tx.run(`INSERT INTO request_groups(id,seq,code,state,reason,decision_id,created_at,created_by,
          updated_at,pr_url) VALUES('G1',1,'g1','done','x','D1',1,'A',1,'https://example.test/beta/pull/7')`);
      tx.run(`INSERT INTO request_group_items(request_id,group_id,position,reason,added_at,added_by)
          VALUES('${r}','G1',0,'x',1,'A')`);
      tx.run(`UPDATE work_requests SET state='done' WHERE id='${r}'`);
      logTx(
        tx,
        "request",
        r,
        2,
        "move",
        "A",
        ["building", "done"],
        "Archived as beta/site-1.",
        null,
        11_000,
      );
      askStateTx(tx, r, "done", 11_000);
    }),
  );
  const due = workAskDue(b.db, 12_000)[0];
  const ev = JSON.parse(due?.event ?? "{}");
  expect(ev.outcome).toBe("done");
  const data = JSON.parse(ev.data);
  expect(data.result).toBe("Archived as beta/site-1.\nhttps://example.test/beta/pull/7");
  // alpha hears it with a line for the source Request's thread.
  const update = {
    link: LA,
    id: sent.id,
    request: "archive",
    state: null,
    outcome: "done",
    data: ev.data,
  };
  const line = lineIn(src.chat_id, "CL1", src.thread_id, 12_000);
  expect(workReceiveAskUpdate(a.db, update, line, 12_000)).toBe(true);
  const closed = workAskById(a.db, LA, sent.id);
  expect([closed?.outcome, closed?.peer_request]).toEqual(["done", "archive"]);
  const done = workChainLines(a.db, "request", src.id).filter((l) => l.kind === "done");
  expect(done.map((l) => [l.text, l.message_id])).toEqual([
    [
      "The request to beta/archive is done:\nArchived as beta/site-1.\nhttps://example.test/beta/pull/7",
      "CL1",
    ],
  ]);
  const msg = rows<{ body: string }>(a, "SELECT body FROM messages WHERE id='CL1'");
  expect(msg[0]?.body).toContain("https://example.test/beta/pull/7");
  // The Request's own state is not moved by it.
  expect(rows(a, `SELECT state FROM work_requests WHERE id='${src.id}'`)).toEqual([
    { state: "building" },
  ]);
  // The same update again changes nothing.
  const line2 = lineIn(src.chat_id, "CL2", src.thread_id, 12_001);
  expect(workReceiveAskUpdate(a.db, update, line2, 12_001)).toBe(false);
  expect(workChainLines(a.db, "request", src.id).length).toBe(2);
  expect(rows(a, "SELECT count(*) AS n FROM messages WHERE id='CL2'")).toEqual([{ n: 0 }]);
});

test("gamma's Done lands in the thread of alpha's source group (its first Request), once", () => {
  const a = newBoard();
  link(a, LA, "gamma");
  const src = a.building("R1", "site");
  // Group g1 holds the Request `site`; group g2 holds nothing.
  write(a.db, (c) =>
    c.run(`INSERT INTO request_groups(id,seq,code,state,reason,decision_id,created_at,created_by,updated_at)
      VALUES('G1',1,'g1','done','One release.','D1',1,'A',1),('G2',2,'g2','done','Empty.','D2',1,'A',1);
      INSERT INTO request_group_items(request_id,group_id,position,reason,added_at,added_by)
      VALUES('${src.id}','G1',0,'x',1,'A')`),
  );
  const send = (group: string) => {
    const [now] = a.tick();
    return workSendChainAsk(
      a.db,
      {
        link: LA,
        rule: "site",
        event_key: `group_release_published:${group}`,
        source: { kind: "group", id: group },
        title: "Publish the release",
        text: "Put v1.2.0 on the site.",
      },
      a.by(now),
      null,
    );
  };
  const sent = send("G1");
  expect([sent.outcome, sent.source_kind, sent.depth]).toEqual([null, "group", 1]);
  expect(offers(a)).toBe(1);
  const result = "Published v1.2.0.\nhttps://example.test/gamma/pull/3";
  const update = (id: string) => ({
    link: LA,
    id,
    request: "page",
    state: null,
    outcome: "done",
    data: JSON.stringify({ commits: [], result }),
  });
  const line = lineIn(src.chat_id, "GL1", src.thread_id, 12_000);
  expect(workReceiveAskUpdate(a.db, update(sent.id), line, 12_000)).toBe(true);
  expect(workAskById(a.db, LA, sent.id)?.outcome).toBe("done");
  // The line is on the group's card and a message in the thread of its first Request.
  const done = workChainLines(a.db, "group", "G1").filter((l) => l.kind === "done");
  expect(done.map((l) => [l.text, l.message_id])).toEqual([
    [`The request to gamma/page is done:\n${result}`, "GL1"],
  ]);
  expect(rows(a, "SELECT thread_id, body FROM messages WHERE id='GL1'")).toEqual([
    { thread_id: src.thread_id, body: `Group g1: The request to gamma/page is done:\n${result}` },
  ]);
  // It is the group's line: the Request's journal and state are not touched.
  expect(
    rows(a, `SELECT count(*) AS n FROM work_log WHERE item_id='${src.id}' AND op LIKE 'chain_%'`),
  ).toEqual([{ n: 0 }]);
  expect(rows(a, `SELECT state FROM work_requests WHERE id='${src.id}'`)).toEqual([
    { state: "building" },
  ]);
  // The same update again changes nothing.
  const line2 = lineIn(src.chat_id, "GL2", src.thread_id, 12_001);
  expect(workReceiveAskUpdate(a.db, update(sent.id), line2, 12_001)).toBe(false);
  expect(workChainLines(a.db, "group", "G1").map((l) => l.kind)).toEqual(["sent", "done"]);
  expect(rows(a, "SELECT count(*) AS n FROM messages WHERE id='GL2'")).toEqual([{ n: 0 }]);
  // A group with no Request has no thread: its line is on the card alone.
  const bare = send("G2");
  const line3 = lineIn(src.chat_id, "GL3", src.thread_id, 12_002);
  expect(workReceiveAskUpdate(a.db, update(bare.id), line3, 12_002)).toBe(true);
  expect(
    workChainLines(a.db, "group", "G2")
      .filter((l) => l.kind === "done")
      .map((l) => l.message_id),
  ).toEqual([null]);
  expect(rows(a, "SELECT count(*) AS n FROM messages WHERE id='GL3'")).toEqual([{ n: 0 }]);
});

test("a result of the full note length keeps its end on the source card after the heading", () => {
  const { a, src } = chainPair();
  const sent = chainAsk(a, LA, src);
  const result = `${"w".repeat(440)}\nhttps://example.test/beta/pull/7`;
  expect([...result].length).toBeLessThanOrEqual(500);
  const line = lineIn(src.chat_id, "CL1", src.thread_id, 12_000);
  const update = {
    link: LA,
    id: sent.id,
    request: "archive",
    state: null,
    outcome: "done",
    data: JSON.stringify({ result }),
  };
  expect(workReceiveAskUpdate(a.db, update, line, 12_000)).toBe(true);
  const done = workChainLines(a.db, "request", src.id).filter((l) => l.kind === "done");
  expect(done[0]?.text).toBe(`The request to beta/archive is done:\n${result}`);
  const msg = rows<{ body: string }>(a, "SELECT body FROM messages WHERE id='CL1'");
  expect(msg[0]?.body).toBe(`The request to beta/archive is done:\n${result}`);
});
