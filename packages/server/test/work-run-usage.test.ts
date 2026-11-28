/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The device of a live Run reports what its ACP session uses (tokens of the
// context, and a cost); the Ticket or the Request shows the last value, and
// an open page is told to read again (hitmeup-server tests/work_review/
// usage.rs and the usage case of work_queue/shape_live.rs).

import { expect, test } from "bun:test";
import { get, post, site } from "./board.ts";
import { open } from "./feed.ts";
import { reviewSetup } from "./review.ts";
import { allowed, claim, webProfile } from "./runs.ts";
import { ask, coordinator } from "./shape.ts";
import { type Json, ok, team } from "./team.ts";

const runs = (v: Json) => (v.runs as Json[])[0] as Json;

test("a live run reports its usage and the last value stays", async () => {
  const t = await team();
  const [list, builder, reviewer] = await reviewSetup(t);
  const claimed = await ok(claim(t, builder, "busy", list));
  const run = claimed.run as Json;
  const [id, fence] = [String(run.id), run.fence];
  const path = `/runs/${id}/activity`;
  const ticket = () => get(t, t.alex, "/requests/site/tickets/1");

  // A Run that reported nothing about its usage has none: not zeros.
  expect(runs(await ticket()).usage).toBeNull();
  const first = { used: 1200, size: 200000, cost: { amount: 0.0125, currency: "USD" } };
  expect((await post(t, builder, path, { fence, usage: first })).status).toBe(204);
  expect(runs(await ticket()).usage).toEqual(first);

  // A report without the field is taken as before, and leaves the usage.
  const entry = { n: 0, at: 1_796_000_000_000, kind: "read", title: "a.rs", state: "done" };
  const plain = { fence, source: "acp", entries: [entry] };
  expect((await post(t, builder, path, plain)).status).toBe(204);
  expect(runs(await ticket()).usage).toEqual(first);

  // The next event replaces it; one without a cost shows only tokens.
  const next = { used: 3400, size: 200000 };
  expect((await post(t, builder, path, { fence, usage: next })).status).toBe(204);
  const shown = runs(await ticket()).usage as Json;
  expect(shown).toEqual(next);
  expect("cost" in shown).toBe(false);

  // Values out of bounds are refused and change nothing.
  const bad = [
    { used: 1_000_000_000_001, size: 10 },
    { used: 1, size: 1_000_000_000_001 },
    { used: 1, size: 10, cost: { amount: -1, currency: "USD" } },
    { used: 1, size: 10, cost: { amount: 1_000_001, currency: "USD" } },
    { used: 1, size: 10, cost: { amount: 1, currency: "usd" } },
    { used: 1, size: 10, cost: { amount: 1, currency: "US" } },
    { used: -1, size: 10 },
    { used: 1 },
    { used: 1, size: 10, extra: true },
  ];
  for (const u of bad) {
    const r = await post(t, builder, path, { fence, usage: u });
    expect([JSON.stringify(u), r.status >= 400 && r.status < 500]).toEqual([
      JSON.stringify(u),
      true,
    ]);
  }
  // Only the device that holds the Run, with its fence.
  const other = { used: 9, size: 10 };
  expect((await post(t, reviewer, path, { fence, usage: other })).status).toBeGreaterThanOrEqual(
    400,
  );
  expect((await post(t, builder, path, { fence: 0, usage: other })).status).toBeGreaterThanOrEqual(
    400,
  );
  expect(runs(await ticket()).usage).toEqual(next);
});

test("an open page is told of new usage", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  const s = await open(t.srv, t.accounts[0] ?? "");
  const claimed = await ok(claim(t, builder, "busy", list));
  const run = claimed.run as Json;
  expect((await s.frame(5000))?.[0]).toBe("work");
  await s.drain(300);
  // Usage alone, with no entry, is new activity: the page reads again.
  const path = `/runs/${String(run.id)}/activity`;
  const sent = await post(t, builder, path, { fence: run.fence, usage: { used: 10, size: 100 } });
  expect(sent.status).toBe(204);
  const told = await s.frame(5000);
  expect([told?.[0], told?.[1].projects, told?.[1].objects]).toEqual(["work", [t.pid], []]);
});

test("a plan run shows the usage its agent reported", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  const q = await ok(ask(t, c, "usage1", list));
  const run = q.run as Json;
  const path = `/shape-runs/${String(run.id)}/activity`;
  const shapeRun = async () =>
    ((await get(t, t.alex, "/requests/site")).shape_runs as Json[])[0] as Json;
  // Nothing said, nothing shown.
  expect((await shapeRun()).usage).toBeNull();
  const used = { used: 500, size: 1000, cost: { amount: 0.5, currency: "EUR" } };
  expect((await post(t, c, path, { fence: run.fence, usage: used })).status).toBe(204);
  expect((await shapeRun()).usage).toEqual(used);
  // The last value replaces it; out of bounds is refused; a person may not.
  const later = { used: 600, size: 1000 };
  expect((await post(t, c, path, { fence: run.fence, usage: later })).status).toBe(204);
  const bad = { used: 1, size: 1, cost: { amount: -2, currency: "EUR" } };
  expect((await post(t, c, path, { fence: run.fence, usage: bad })).status).toBeGreaterThanOrEqual(
    400,
  );
  const person = await post(t, t.alex, path, { fence: run.fence, usage: later });
  expect(person.status).toBeGreaterThanOrEqual(400);
  expect((await shapeRun()).usage).toEqual(later);
});
