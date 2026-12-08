/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Two edges of an ask (no Rust reference): an offer that the asked project can
// never apply (its opening line reaches more people than the group's fan-out
// limit) is refused with its reason once, and a withdrawal still cancels the
// Request when who wrote it can no longer act on it in a from_join group.

import { expect, test } from "bun:test";
import {
  count,
  exec,
  get,
  later,
  linkedPair,
  passes,
  path,
  post,
  sendAsk,
  T1,
  unsent,
} from "./ask-fed.ts";
import { call, type Json, ok, type Team } from "./team.ts";

const stop = (...ts: Team[]) => {
  for (const t of ts) t.srv.stop();
};

test("an offer over the group's fan-out limit is refused with its reason, once", async () => {
  const [a, b] = await linkedPair();
  b.srv.state.msgLimits = { ...b.srv.state.msgLimits, fanout: 1 };
  const sent = await sendAsk(a, b);
  await passes([a, b]);
  expect(unsent(a)).toBe(0);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(0);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ id: (sent.ask as Json).id, open: false, outcome: "cancelled" });
  expect(JSON.stringify(t.ask)).toMatch(/does not take the ask|more people/);
  // Nothing is sent again, however long A waits.
  later(3_600_000, a, b);
  await passes([a, b]);
  expect(unsent(a)).toBe(0);
  expect(count(b, "SELECT count(*) AS n FROM work_requests")).toBe(0);
  stop(a, b);
});

// Sends an ask into a from_join group of B and returns B's Request code.
async function fromJoinAsk(a: Team, b: Team): Promise<string> {
  exec(b, "UPDATE groups SET history='from_join' WHERE name='ops'");
  await sendAsk(a, b);
  await passes([a, b]);
  const items = (await get(b, b.alex, "/requests?state=inbox")).items as Json[];
  expect(
    count(
      b,
      "SELECT count(*) AS n FROM work_requests r JOIN groups g ON g.id=r.chat_id WHERE g.name='ops' AND g.history='from_join'",
    ),
  ).toBe(1);
  return String(items[0]?.code);
}

async function withdrawn(a: Team, b: Team, code: string) {
  await ok(post(a, a.alex, `${T1}/ask/withdraw`, {}));
  await passes([a, b]);
  await passes([a, b]);
  expect(unsent(a)).toBe(0);
  const request = (await ok(call(b.srv, "GET", path(b, `/requests/${code}`), b.alex))) as Json;
  expect(request.state).toBe("cancelled");
  expect(JSON.stringify(request.log)).toContain("withdrawn by project shop");
}

test("a withdrawal cancels the Request although a later member outranks its writer", async () => {
  const [a, b] = await linkedPair();
  const code = await fromJoinAsk(a, b);
  // A higher-ranked member whose seat began after the Request was made: they
  // may not act on it, the original writer (still allowed) does.
  exec(
    b,
    `UPDATE principals SET role='member' WHERE id=(SELECT created_by FROM work_requests);
     UPDATE principals SET role='owner' WHERE id<>(SELECT created_by FROM work_requests);
     UPDATE group_members SET joined_seq=joined_seq+1000000
      WHERE principal_id<>(SELECT created_by FROM work_requests)`,
  );
  await withdrawn(a, b, code);
  stop(a, b);
});

test("a withdrawal cancels the Request when only an audit-enabled writer sees it", async () => {
  const [a, b] = await linkedPair();
  const code = await fromJoinAsk(a, b);
  // Every seat begins after the Request; only the writer has audit, which
  // lifts the history floor for them.
  exec(
    b,
    `UPDATE principals SET audit=CASE WHEN id=(SELECT created_by FROM work_requests) THEN 1 ELSE 0 END;
     UPDATE group_members SET joined_seq=joined_seq+1000000`,
  );
  await withdrawn(a, b, code);
  stop(a, b);
});
