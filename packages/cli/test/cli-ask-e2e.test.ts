/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The ask commands against two linked servers (no Rust reference): `hmu ticket
// ask` sends once however often it is repeated, `ticket withdraw` takes it
// back, `ticket thread` and `request thread` post and list on both sides with
// author and project in thread order, and `ticket show` / `request show` say
// the wait with B's state, the outcome, and the origin.

import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { newEgress } from "@hitmeup/server/src/egress.ts";
import {
  workAskThread,
  workReceiveAskAck,
  workReceiveAskMessage,
} from "@hitmeup/store/src/project/work-ask-thread.ts";
import { EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { askPair, heard, type Json, offered, S } from "./ask-support.ts";
import { ok } from "./linked-support.ts";

setDefaultTimeout(60_000);

const SHA = "a".repeat(40);

test("ask sends once, however often it is repeated, and prints B/<code> when known", async () => {
  const p = await askPair();
  const alias = p.linkA.alias;
  const args = [...S, "ticket", "ask", "site#1", "--to", alias, "--title", "Need an API"];
  const first = await ok(p.a, [...args, "Add", "/v1/x", "please."]);
  expect(first).toContain(`site#1 asked ${alias}: waits for ${alias}`);
  expect(await ok(p.a, [...args, "Add", "/v1/x", "please."])).toBe(first);
  const j = JSON.parse(await ok(p.a, [...S, "--json", "ticket", "show", "site#1"])) as Json;
  const ask = j.ask as Json;
  expect(ask.open).toBe(true);
  expect(j.state).toBe("backlog");
  // The same ask again, from a file this time: still one ask.
  const f = join(p.a.configDir(), "ask.md");
  writeFileSync(f, "Add /v1/x please.");
  await ok(p.a, [...args, "--file", f]);
  const again = JSON.parse(await ok(p.a, [...S, "--json", "ticket", "show", "site#1"])) as Json;
  expect((again.ask as Json).id).toBe(ask.id);
  // An ask of another kind while one is open is refused.
  expect(await p.a.run([...args, "--key", "other", "More"])).toBe(EXIT_ERROR);
  p.a.err.take();
  // B answers: the Request code and state are shown, B/<code>.
  const code = offered(p, String(ask.id), "Need an API", "Add /v1/x please.");
  heard(p, String(ask.id), { request: code, state: "building" });
  const shown = await ok(p.a, [...S, "ticket", "show", "site#1"]);
  expect(shown).toContain(`Wait: Waits for ${alias}/${code} (building).`);
  expect(shown).toContain(`Ask: waits for ${alias}/${code} (building)`);
  expect(await ok(p.a, [...args, "Add", "/v1/x", "please."])).toContain(
    `waits for ${alias}/${code} (building)`,
  );
  // B shows the origin: A's Ticket, its title and who asked, nothing more.
  const req = await ok(p.b, [...S, "request", "show", code]);
  expect(req).toContain(`From project shop: Ticket site#1 "Write the page", asked by alex`);
});

test("ask accepts --project as the target and prints B/<code> once B answers", async () => {
  const p = await askPair();
  const alias = p.linkA.alias;
  // Two --project values: the first is the working project, the last is asked.
  const args = ["-p", "shop", "ticket", "ask", "site#1", "--project", alias, "--title", "Need"];
  // One -p and no $HMU_PROJECT: it is the asked project, and the Ticket's has no name.
  expect(await p.a.run(["-p", "shop", "ticket", "ask", "site#1", "--title", "Need", "x"])).toBe(
    EXIT_ERROR,
  );
  expect(p.a.err.take()).toContain("which project is the Ticket in");
  p.a.vars.HMU_ASK_WAIT_MS = "10000";
  // B's answer arrives while the command waits for it.
  let code = "";
  const answer = setInterval(() => {
    const row = p.dbA.writer.query("SELECT id FROM work_asks WHERE outcome IS NULL").get() as {
      id: string;
    } | null;
    if (row === null || code !== "") return;
    code = offered(p, row.id, "Need", "Text");
    heard(p, row.id, { request: code, state: "inbox" });
  }, 100);
  try {
    const out = await ok(p.a, [...args, "Text"]);
    expect(code).not.toBe("");
    expect(out).toContain(`waits for ${alias}/${code}`);
  } finally {
    clearInterval(answer);
  }
  // With one --project the working project is $HMU_PROJECT's.
  p.a.vars.HMU_ASK_WAIT_MS = "0";
  p.a.vars.HMU_PROJECT = "shop";
  const again = await ok(p.a, [
    "ticket",
    "ask",
    "site#1",
    "--project",
    alias,
    "--title",
    "Need",
    "Text",
  ]);
  expect(again).toContain(`waits for ${alias}/${code}`);
});

test("ask fails when the wait runs out without B's code, and a repeat finds the same ask", async () => {
  const p = await askPair();
  const alias = p.linkA.alias;
  const args = [...S, "ticket", "ask", "site#1", "--to", alias, "--title", "Need", "Text"];
  // B cannot be reached: A's federation pass fails to deliver the offer (and retries it).
  p.a.srv.state.egress = newEgress([]);
  p.a.vars.HMU_ASK_WAIT_MS = "300";
  expect(await p.a.run(args)).toBe(EXIT_ERROR);
  expect(p.a.err.take()).toContain("has not returned its Request code yet");
  // B answers later; the same command now prints B/<code> without a second ask.
  const row = p.dbA.writer.query("SELECT id FROM work_asks WHERE outcome IS NULL").get() as {
    id: string;
  };
  const code = offered(p, row.id, "Need", "Text");
  heard(p, row.id, { request: code, state: "inbox" });
  expect(await ok(p.a, args)).toContain(`waits for ${alias}/${code}`);
  const n = p.dbA.writer.query("SELECT count(*) AS n FROM work_asks").get() as { n: number };
  expect(n.n).toBe(1);
});

test("withdraw takes the ask back and the Ticket is Ready again", async () => {
  const p = await askPair();
  const alias = p.linkA.alias;
  await ok(p.a, [...S, "ticket", "ask", "site#1", "--to", alias, "--title", "Need", "Text"]);
  const out = await ok(p.a, [...S, "ticket", "withdraw", "site#1"]);
  expect(out).toBe(`site#1 withdrew its ask to ${alias}; it is in ready\n`);
  const t = await ok(p.a, [...S, "ticket", "show", "site#1"]);
  expect(t).toContain("Ask: ");
  expect(t).toContain("ended: withdrawn");
  // Nothing is open any more.
  expect(await p.a.run([...S, "ticket", "withdraw", "site#1"])).toBe(EXIT_ERROR);
  p.a.err.take();
  // A new ask from the same Ticket is a new ask.
  await ok(p.a, [...S, "ticket", "ask", "site#1", "--to", alias, "--title", "Need", "Text"]);
});

test("the thread is posted and listed from both sides with author and project", async () => {
  const p = await askPair();
  const alias = p.linkA.alias;
  await ok(p.a, [...S, "ticket", "ask", "site#1", "--to", alias, "--title", "Need", "Text"]);
  const id = String(
    ((JSON.parse(await ok(p.a, [...S, "--json", "ticket", "show", "site#1"])) as Json).ask as Json)
      .id,
  );
  const code = offered(p, id, "Need", "Text");
  heard(p, id, { request: code, state: "inbox" });
  // A posts: pending at A until B numbers it.
  await ok(p.a, [...S, "ticket", "thread", "post", "site#1", "Which", "format?"]);
  expect(await ok(p.a, [...S, "ticket", "thread", "list", "site#1"])).toBe(
    "pending  alex (shop): Which format?\n",
  );
  const sent = workAskThread(p.dbA, p.linkA.id, id)[0];
  if (sent === undefined) throw new Error("no message");
  // The federation carries it to B, which numbers it, and the number back.
  const m = workReceiveAskMessage(
    p.dbB,
    p.linkB.id,
    id,
    {
      id: sent.id,
      author: sent.author,
      author_project: sent.author_project,
      text: sent.text,
      position: null,
      created_at: sent.created_at,
    },
    Date.now(),
  );
  workReceiveAskAck(p.dbA, p.linkA.id, id, sent.id, m.message.position ?? 1);
  // B answers from its Request page.
  await ok(p.b, [...S, "request", "thread", "post", code, "JSON,", "please."]);
  const onB = await ok(p.b, [...S, "request", "thread", "list", code]);
  expect(onB).toBe("#1  alex (shop): Which format?\n#2  alex (shop): JSON, please.\n");
  const back = workAskThread(p.dbB, p.linkB.id, id)[1];
  if (back === undefined) throw new Error("no answer");
  workReceiveAskMessage(
    p.dbA,
    p.linkA.id,
    id,
    {
      id: back.id,
      author: back.author,
      author_project: back.author_project,
      text: back.text,
      position: back.position,
      created_at: back.created_at,
    },
    Date.now(),
  );
  expect(await ok(p.a, [...S, "ticket", "thread", "list", "site#1"])).toBe(onB);
  // Both pages show the same thread; an empty message and a Ticket without an ask are refused.
  expect(await ok(p.b, [...S, "request", "show", code])).toContain("JSON, please.");
  expect(await ok(p.a, [...S, "ticket", "show", "site#1"])).toContain("Which format?");
  expect(await p.a.run([...S, "ticket", "thread", "post", "site#1"])).toBe(EXIT_ERROR);
  p.a.err.take();
  expect(await p.b.run([...S, "request", "thread", "list", "seed"])).toBe(EXIT_ERROR);
  p.b.err.take();
});

test("the outcome with the landed commits is shown in the Ticket", async () => {
  const p = await askPair();
  const alias = p.linkA.alias;
  await ok(p.a, [...S, "ticket", "ask", "site#1", "--to", alias, "--title", "Need", "Text"]);
  const id = String(
    ((JSON.parse(await ok(p.a, [...S, "--json", "ticket", "show", "site#1"])) as Json).ask as Json)
      .id,
  );
  const code = offered(p, id, "Need", "Text");
  heard(p, id, {
    request: code,
    state: "done",
    outcome: "done",
    data: JSON.stringify({ commits: [{ title: "Add the API", sha: SHA }] }),
  });
  const t = await ok(p.a, [...S, "ticket", "show", "site#1"]);
  expect(t).toContain(`Ask: ${alias}/${code} ended: done`);
  expect(t).toContain(`landed ${SHA}  Add the API`);
  expect(t.split("\n")[0]).toContain("Ready");
  expect(EXIT_OK).toBe(0);
});
