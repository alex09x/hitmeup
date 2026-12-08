/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// B's planner answers an ask without work: B's Request ends with no Tickets
// and the answer in its thread, A's ask ends `answered` with the text, its
// Ticket is released, and its next Run is told the answer and the thread. A
// Request that did not come from another project cannot be answered so.

import { expect, test } from "bun:test";
import { count, get, inboxCode, passes, post, said, sendAsk, T1, unsent } from "./ask-fed.ts";
// (`post` above is the project-addressed one: it works for B as well as A.)
import { agentsOfB, onePair, runClaim, shapeClaim } from "./ask-one.ts";
import { get as boardGet, site } from "./board.ts";
import { allowed, webProfile } from "./runs.ts";
import { coordinator, finish, report, ask as shapeAsk } from "./shape.ts";
import { type Json, ok, team } from "./team.ts";

const ANSWER = "No work is needed: the v2 route already does this.";

test("an answer without work ends B's Request and A's ask, and A's next Run is told", async () => {
  const { a, b, profile, builderA } = await onePair();
  const sent = await sendAsk(a, b, "k1");
  await passes([a, b]);
  const code = await inboxCode(b);
  await ok(post(a, a.alex, `${T1}/ask/thread`, { body: "Which version?" }));
  await passes([a, b]);

  const { planner, list } = await agentsOfB(b);
  const run = await shapeClaim(b, planner, "plan", list);
  expect((run.ask as Json).direction).toBe("in");
  const r = run.run as Json;
  const end = await ok(
    post(b, planner, `/shape-runs/${String(r.id)}/end`, {
      ...report({ kind: "answer", text: ANSWER }),
      key: "end",
      fence: r.fence,
    }),
  );
  expect(end.request_state).toBe("done");

  // c1: B's Request is over with no Tickets; the answer is a planner message of B in the thread.
  const request = await get(b, b.alex, `/requests/${code}`);
  expect(request.state).toBe("done");
  expect(request.tickets).toEqual([]);
  const entries = said(await get(b, b.alex, `/requests/${code}/thread`));
  expect(entries).toEqual([
    ["Which version?", "alex", "shop", 1],
    [ANSWER, "planner", "shopb", 2],
  ]);
  // B tells A `answered`, not `done`: nothing else was queued for the Request's end.
  await passes([a, b]);
  expect(unsent(a) + unsent(b)).toBe(0);

  // c2: A got the outcome with the text, its Ticket is released, the thread is whole.
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({
    id: (sent.ask as Json).id,
    open: false,
    outcome: "answered",
    answer: ANSWER,
    commits: [],
  });
  const next = await runClaim(a, builderA, "next", allowed(profile));
  expect(next.ask).toMatchObject({
    direction: "out",
    outcome: "answered",
    request: code,
    answer: ANSWER,
  });
  const thread = (next.ask as Json).thread as Json[];
  expect(thread.map((m) => [m.text, m.author_project, m.position])).toEqual([
    ["Which version?", "shop", 1],
    [ANSWER, "shopb", 2],
  ]);
  expect(count(a, "SELECT count(*) AS n FROM work_asks WHERE outcome='answered'")).toBe(1);
  a.srv.stop();
});

test("an answer without work needs a Request that came from another project", async () => {
  // c3: an ordinary Request is not answered; the run fails with the reason and the Request stays.
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  const q = await ok(shapeAsk(t, c, "shape1", list));
  const ended = await ok(finish(t, c, q, "end", report({ kind: "answer", text: ANSWER })));
  expect(ended.why).toBe(
    "Only a Request that came from another project can be answered without work.",
  );
  expect(ended.request_state).toBe("shaping");
  const r = await boardGet(t, t.alex, "/requests/site");
  expect(r.state).toBe("shaping");
});
