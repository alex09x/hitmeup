/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What of a remote's answer comes in, against a scripted remote
// (hitmeup-server tests/a2a_outbound_content.rs): an oversized answer is
// refused while it streams; files past the count are never fetched; the
// remote's token goes only to its own origin; artifacts come in once the
// task ends, per task, as their final snapshot; files with names not allowed
// are notes, not files; a cut text keeps its whole as a file whatever the
// remote's own files.

import { expect, test } from "bun:test";
import { BODY_CHARS } from "@hitmeup/proto";
import { newEgress } from "../src/egress.ts";
import { entry, type Reply, type Script, start, task, until } from "./a2a-stub.ts";
import { testServer } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

async function setup(token: string | null): Promise<[Team, Script]> {
  const srv = testServer();
  srv.state.egress = newEgress(["127.0.0.0/8"]);
  const t = await team(srv);
  const stub = start();
  const reg = { name: "stub", url: `${stub.base}/card.json`, token };
  await ok(call(t.srv, "POST", "/v1/projects/shop/a2a-remotes", t.alex, reg));
  return [t, stub];
}

const ask = async (t: Team, text: string) =>
  String(((await t.sent(t.alex, { chat: "dm:@stub", body: text })).message as Json).id);

/** alex's messages from the stub. */
const answers = async (t: Team) =>
  (await t.inbox(t.alex, "?all=true"))
    .filter((i) => ((i.message as Json).from as Json).name === "stub")
    .map((i) => i.message as Json);

const names = (m: Json) => (m.attachments as Json[]).map((a) => String(a.name));
const answer = (id: string, parts: unknown): Reply => ({
  result: { message: { messageId: id, role: "ROLE_AGENT", parts } },
});
const raw = (n: string) => ({ raw: Buffer.from(`bytes of ${n}`).toString("base64"), filename: n });

test("an oversized answer is refused and extra files are never fetched", async () => {
  const [t, stub] = await setup(null);
  stub.push("SendMessage", { big: 30 * 1024 * 1024 });
  const m1 = await ask(t, "big");
  await until(t, 0, "alex is told", async () => (await answers(t)).length > 0);
  expect(String((await answers(t))[0]?.body)).toContain("bytes");
  expect(entry(t, m1).state).toBe("failed");
  // Twelve files by URL, room for ten: two never fetched.
  const parts = Array.from({ length: 12 }, (_, i) => ({ url: `${stub.base}/f/${i + 1}.txt` }));
  stub.replies.clear();
  stub.push("SendMessage", answer("a2", parts));
  await ask(t, "files");
  await until(t, 0, "the answer", async () => (await answers(t)).length === 2);
  const got = (await answers(t)).find((m) => m.kind === "text") as Json;
  expect(names(got).length).toBe(10);
  expect(String(got.body)).toContain("too many files");
  // The rest never fetched.
  expect(stub.files.length).toBe(10);
});

test("the token goes only to the remote's own origin", async () => {
  const [t, stub] = await setup("tok");
  const other = start();
  stub.push(
    "SendMessage",
    answer("a1", [{ url: `${stub.base}/f/own.txt` }, { url: `${other.base}/f/elsewhere.txt` }]),
  );
  await ask(t, "files");
  await until(t, 0, "the answer", async () => (await answers(t)).length > 0);
  expect(stub.files).toEqual([["own.txt", "Bearer tok"]]);
  expect(other.files).toEqual([["elsewhere.txt", null]]);
  expect(names((await answers(t))[0] as Json)).toEqual(["own.txt", "elsewhere.txt"]);
});

test("artifacts come once per task as their final snapshot", async () => {
  const [t, stub] = await setup(null);
  stub.push("SendMessage", {
    result: { task: task("T1", "C", "TASK_STATE_COMPLETED", [], [["result", "one"]]) },
  });
  stub.push("SendMessage", {
    result: { task: task("T2", "C", "TASK_STATE_COMPLETED", [], [["result", "two"]]) },
  });
  stub.push("SendMessage", {
    result: { task: task("T3", "C", "TASK_STATE_WORKING", [], [["result", "draft"]]) },
  });
  stub.push("GetTask", {
    result: task("T3", "C", "TASK_STATE_COMPLETED", [], [["result", "final"]]),
  });
  for (const q of ["a", "b", "c"]) await ask(t, q);
  await until(t, 3_000, "three answers", async () => (await answers(t)).length === 3);
  expect((await answers(t)).map((m) => String(m.body)).sort()).toEqual(["final", "one", "two"]);
});

test("files with names not allowed are notes and a cut text keeps its whole", async () => {
  const [t, stub] = await setup(null);
  const bad = [
    { text: "files:" },
    raw("../etc"),
    raw("a‮b.txt"),
    raw("x".repeat(300)),
    raw("ok.txt"),
  ];
  stub.push("SendMessage", answer("a1", bad));
  await ask(t, "names");
  await until(t, 0, "the answer", async () => (await answers(t)).length > 0);
  const got = (await answers(t))[0] as Json;
  expect(names(got)).toEqual(["ok.txt"]);
  expect(String(got.body).split("not allowed").length - 1).toBe(3);
  // A long text with ten files, one of them answer.md: nine kept, the whole text kept under a name of its own.
  const long = "word ".repeat(Math.floor(BODY_CHARS / 5) + 1);
  const parts: Json[] = [{ text: long }, raw("answer.md")];
  for (let i = 1; i <= 9; i++) parts.push(raw(`f${i}.txt`));
  stub.replies.clear();
  stub.push("SendMessage", answer("a2", parts));
  await ask(t, "long");
  await until(t, 0, "the long answer", async () => (await answers(t)).length === 2);
  const cut = (await answers(t)).find((m) => String(m.body).startsWith("word")) as Json;
  const n = names(cut);
  expect([n.length, n.includes("answer.md"), n.includes("answer-2.md")]).toEqual([10, true, true]);
  const whole = (cut.attachments as Json[]).find((a) => a.name === "answer-2.md") as Json;
  const text = await (await t.get(t.alex, `/v1/projects/shop/blobs/${whole.sha256}`)).text();
  expect(text.startsWith(long)).toBe(true);
  expect(text).toContain("too many files");
});
