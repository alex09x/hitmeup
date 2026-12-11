/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A chain ask over the federation: the project's Request `site` asks the linked
// project by a rule; when the peer's Request is Done, the word it signs comes
// in through `/fed/v1/{p}/asks`, and the result lands as a message in the
// thread of the source Request (not only as a line in the journal), or, when
// the source is a group, in the thread of the group's first Request.

import { expect, test } from "bun:test";
import { read, write } from "@hitmeup/store/src/conn.ts";
import { workRequest } from "@hitmeup/store/src/project/work.ts";
import { workAskById } from "@hitmeup/store/src/project/work-ask.ts";
import { workSendChainAsk } from "@hitmeup/store/src/project/work-chain-ask.ts";
import { workChainLines } from "@hitmeup/store/src/project/work-chain-lines.ts";
import { current } from "../src/fed/keys.ts";
import { getProjectDb } from "../src/projects.ts";
import { count, linkedPair, passes } from "./ask-fed.ts";
import { fed, linkOf } from "./fed-support.ts";
import type { Team } from "./team.ts";

/** `body` signed with `from`'s own key and posted to `to`. */
function signed(from: Team, to: Team, body: unknown): Promise<Response> {
  const [id, seed] = current(
    getProjectDb(from.srv.state.projects, from.pid),
    from.srv.clock.nowMs(),
  );
  return fed(to, "asks", body, id, seed);
}

test("the Done of the peer's Request writes its result into the thread of the source Request", async () => {
  const [a, b] = await linkedPair();
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const src = workRequest(adb, "site");
  if (src === null) throw new Error("no source Request");
  const actor =
    read(adb, (c) =>
      c.query<{ id: string }, []>("SELECT id FROM principals WHERE name='alex'").get(),
    )?.id ?? "";
  const send = () =>
    workSendChainAsk(
      adb,
      {
        link: linkOf(a).id,
        rule: "archive",
        event_key: `request_done:${src.id}`,
        source: { kind: "request", id: src.id },
        title: "Archive the release",
        text: "Archive site.",
      },
      { actor, role: null, now: a.srv.clock.nowMs() },
      null,
    );
  const made = send();
  expect(send().id).toBe(made.id);
  await passes([a, b]);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(1);

  const done = {
    from: b.pid,
    to: a.pid,
    link: linkOf(a).id,
    op: 100,
    ask: made.id,
    event: { kind: "done", commits: [], result: "Archived at https://example.test/archive/1" },
  };
  const r = await signed(b, a, done);
  expect(r.status).toBe(200);
  expect(JSON.parse(((await r.json()) as { answer: string }).answer)).toMatchObject({
    outcome: "applied",
  });

  const ended = workAskById(adb, linkOf(a).id, made.id);
  expect(ended?.outcome).toBe("done");
  const lines = workChainLines(adb, "request", src.id).filter((l) => l.kind === "done");
  expect(lines.length).toBe(1);
  expect(lines[0]?.text).toContain("Archived at https://example.test/archive/1");
  // The line is a message in the source Request's thread.
  const id = lines[0]?.message_id ?? null;
  expect(id).not.toBeNull();
  const msg = read(adb, (c) =>
    c
      .query<{ body: string; thread_id: string }, [string]>(
        "SELECT body, thread_id FROM messages WHERE id=?1",
      )
      .get(id ?? ""),
  );
  expect(msg?.thread_id).toBe(src.thread_id);
  expect(msg?.body).toContain("Archived at https://example.test/archive/1");

  // The same word again changes nothing: no second line, no second message.
  const said = () =>
    read(
      adb,
      (c) =>
        c
          .query<{ n: number }, [string]>("SELECT count(*) AS n FROM messages WHERE thread_id=?1")
          .get(src.thread_id)?.n ?? 0,
    );
  const before = said();
  expect((await signed(b, a, { ...done, op: 101 })).status).toBe(200);
  expect(workChainLines(adb, "request", src.id).filter((l) => l.kind === "done").length).toBe(1);
  expect(said()).toBe(before);
  a.srv.stop();
  b.srv.stop();
});

test("the Done of the peer's Request writes its result into the thread of the source group", async () => {
  const [a, b] = await linkedPair();
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const src = workRequest(adb, "site");
  if (src === null) throw new Error("no source Request");
  const actor =
    read(adb, (c) =>
      c.query<{ id: string }, []>("SELECT id FROM principals WHERE name='alex'").get(),
    )?.id ?? "";
  // Group g1 holds the Request `site`: its thread is the group's.
  write(adb, (c) => {
    c.query(
      `INSERT INTO request_groups(id,seq,code,state,reason,decision_id,created_at,created_by,updated_at)
        VALUES('G1',1,'g1','done','One release.','D1',1,?1,1)`,
    ).run(actor);
    c.query(
      `INSERT INTO request_group_items(request_id,group_id,position,reason,added_at,added_by)
        VALUES(?1,'G1',0,'x',1,?2)`,
    ).run(src.id, actor);
  });
  const made = workSendChainAsk(
    adb,
    {
      link: linkOf(a).id,
      rule: "site",
      event_key: "group_release_published:G1",
      source: { kind: "group", id: "G1" },
      title: "Publish the release",
      text: "Put v1.2.0 on the site.",
    },
    { actor, role: null, now: a.srv.clock.nowMs() },
    null,
  );
  await passes([a, b]);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(1);

  const done = {
    from: b.pid,
    to: a.pid,
    link: linkOf(a).id,
    op: 100,
    ask: made.id,
    event: { kind: "done", commits: [], result: "Published at https://example.test/site/v1.2.0" },
  };
  expect((await signed(b, a, done)).status).toBe(200);
  expect(workAskById(adb, linkOf(a).id, made.id)?.outcome).toBe("done");
  const lines = workChainLines(adb, "group", "G1").filter((l) => l.kind === "done");
  expect(lines.length).toBe(1);
  expect(lines[0]?.text).toContain("Published at https://example.test/site/v1.2.0");
  // The line is a message in the thread of the group's first Request.
  const msg = read(adb, (c) =>
    c
      .query<{ body: string; thread_id: string }, [string]>(
        "SELECT body, thread_id FROM messages WHERE id=?1",
      )
      .get(lines[0]?.message_id ?? ""),
  );
  expect(msg?.thread_id).toBe(src.thread_id);
  expect(msg?.body).toStartWith("Group g1: ");
  expect(msg?.body).toContain("Published at https://example.test/site/v1.2.0");

  // The same word again: no second line, no second message.
  const said = () =>
    read(
      adb,
      (c) =>
        c
          .query<{ n: number }, [string]>("SELECT count(*) AS n FROM messages WHERE thread_id=?1")
          .get(src.thread_id)?.n ?? 0,
    );
  const before = said();
  expect((await signed(b, a, { ...done, op: 101 })).status).toBe(200);
  expect(workChainLines(adb, "group", "G1").filter((l) => l.kind === "done").length).toBe(1);
  expect(said()).toBe(before);
  a.srv.stop();
  b.srv.stop();
});
