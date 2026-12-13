/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue stats` (no Rust counterpart): the Tickets the Queue landed in a
// window of hours, as one line with the hourly counts, and as the raw object
// with `--json`.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { EXIT_OK } from "../src/index.ts";
import { statsText } from "../src/queue-stats-cmd.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { agent, shopRepo } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

/** A Done entry of `web` and the journal row of its done step, `minutes` ago. */
function landed(c: Database, n: number, minutes: number, batch: number | null) {
  c.query(
    `INSERT INTO work_queue(ticket_id, accepted_rev, candidate_id, repo, url, branch, phase, batch_id, batch_pos)
     VALUES (?1, 1, ?2, 'web', 'u', 'main', 'done', ?3, ?4)`,
  ).run(`T${n}`, `R${n}`, batch, batch === null ? null : n);
  c.query(
    `INSERT INTO work_log(item_kind, item_id, rev, op, actor_id, from_state, to_state, created_at)
     VALUES ('ticket', ?1, 2, 'queue_step', 'Q', 'queue', 'done', ?2)`,
  ).run(`T${n}`, Date.now() - minutes * 60_000);
}

test("c3: prints the figures and the hourly counts; --json prints the raw object", async () => {
  const h = await Harness.start();
  await shopRepo(h, agent(h.dir, "writer", "echo first > first.txt"), []);
  await ok(h, ["-p", "shop", "agent", "new", "lander"]);
  await ok(h, ["agent", "enroll", "shop/lander"]);
  await ok(h, ["-p", "shop", "group", "add", "dev", "lander"]);
  const k = JSON.parse(
    readFileSync(join(h.configDir(), "agents/shop", "lander.json"), "utf8"),
  ) as Json;
  await ok(h, [
    ...["-p", "shop", "queue", "enroll", "lander", "--repo", "web"],
    ...["--device", String(k.device_id)],
  ]);
  const c = new Database(getProjectDb(h.srv.state.projects, projectId(h, "shop")).path);
  try {
    c.run("PRAGMA foreign_keys=OFF");
    landed(c, 1, 10, 5);
    landed(c, 2, 20, 5);
    landed(c, 3, 30, 5);
    landed(c, 4, 40, 8);
    landed(c, 5, 90, null);
    landed(c, 6, 60 * 30, null); // outside a 6 h window
  } finally {
    c.close();
  }

  const text = await ok(h, ["-p", "shop", "--as", "shop/lander", "queue", "stats", "--hours", "6"]);
  expect(text).toContain("5 Tickets landed in 6 h, 0.83 per hour");
  expect(text).toContain("4 by batch, 1 single; 2 batches, mean batch size 2");
  expect(text).toContain("Past hour: 0 idle passes, 0 Runs taken");
  expect(text.trim().split("\n")).toHaveLength(2 + 6);

  const json = JSON.parse(
    await ok(h, ["-p", "shop", "--as", "shop/lander", "--json", "queue", "stats", "--hours", "6"]),
  ) as Json;
  expect(json).toMatchObject({
    hours: 6,
    landed: 5,
    by_batch: 4,
    single: 1,
    batches: 2,
    mean_batch: 2,
  });
  const by = json.by_hour as { hour: number; landed: number }[];
  expect(by).toHaveLength(6);
  expect(by.reduce((a, x) => a + x.landed, 0)).toBe(5);

  const repo = JSON.parse(
    await ok(h, ["-p", "shop", "--as", "shop/lander", "--json", "queue", "stats", "--repo", "web"]),
  ) as Json;
  expect(repo).toMatchObject({ hours: 24, landed: 5 });
  expect(
    await h.run(["-p", "shop", "--as", "shop/lander", "queue", "stats", "--hours", "0"]),
  ).not.toBe(EXIT_OK);
});

test("the line and the hours of an object", () => {
  const text = statsText({
    hours: 2,
    landed: 3,
    per_hour: 1.5,
    by_hour: [
      { hour: 0, landed: 0 },
      { hour: 3_600_000, landed: 3 },
    ],
    by_batch: 3,
    single: 0,
    batches: 1,
    mean_batch: 3,
  });
  expect(text).toBe(
    "3 Tickets landed in 2 h, 1.5 per hour; 3 by batch, 0 single; 1 batches, mean batch size 3\n" +
      "1970-01-01T00:00Z 0\n1970-01-01T01:00Z 3\n",
  );
});
