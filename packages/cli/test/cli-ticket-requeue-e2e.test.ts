/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu ticket requeue NAME` calls the requeue route and prints the Ticket's
// new state; `ticket accept` on an accepted Ticket still refuses.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { write } from "@hitmeup/store/src/conn.ts";
import { CONFLICT_NOTE } from "@hitmeup/store/src/project/queue-group-conflict.ts";
import { createGroupsTx } from "@hitmeup/store/src/project/request-groups-write.ts";
import { creds, EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok, webProfile } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";

setDefaultTimeout(60_000);

const S = ["-p", "shop"];

/** Ticket site#1, accepted and waiting for the lead on its group's conflict. */
async function parked(): Promise<Harness> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  await fetch(`${h.srv.url}/v1/projects`, {
    method: "POST",
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.load(h.configDir())?.token}`,
    },
    body: JSON.stringify({ name: "shop" }),
  });
  await webProfile(h);
  await ok(h, [...S, "group", "new", "dev"]);
  await ok(h, [...S, "request", "new", "#dev", "Site:", "a", "page", "--text", "One page."]);
  await ok(h, [...S, "request", "move", "site", "shaping"]);
  const spec = join(h.dir, "SPEC.md");
  writeFileSync(spec, "Goal: one page.\n");
  await ok(h, [...S, "request", "spec", "site", "--file", spec]);
  await ok(h, [...S, "request", "move", "site", "building", "--if-rev", "3"]);
  await ok(h, [...S, "ticket", "new", "site", "Write", "the", "page", "-c", "index.html opens"]);
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  write(db, (c) => createGroupsTx(c, null, [{ requests: ["site"], reason: "One." }], "x", 50));
  const c = new Database(db.path);
  try {
    c.query("UPDATE work_tickets SET state='accepted', waits='lead', note=?1").run(
      `${CONFLICT_NOTE}The base does not merge.`,
    );
  } finally {
    c.close();
  }
  return h;
}

test("hmu ticket requeue NAME calls the route and prints the new state; accept still refuses accepted", async () => {
  const h = await parked();
  const v = JSON.parse(await ok(h, ["--json", ...S, "ticket", "show", "site#1"])) as {
    rev: number;
  };
  // A stale revision changes nothing.
  expect(await h.run([...S, "ticket", "requeue", "site#1", "--if-rev", String(v.rev - 1)])).toBe(
    EXIT_ERROR,
  );
  expect(h.err.take()).toContain("work.stale");
  expect(await ok(h, [...S, "ticket", "requeue", "site#1", "--if-rev", String(v.rev)])).toBe(
    "site#1 is in Accepted\n",
  );
  const after = JSON.parse(await ok(h, ["--json", ...S, "ticket", "show", "site#1"])) as {
    waits: string | null;
    note: string | null;
    state: string;
    rev: number;
  };
  expect([after.state, after.waits, after.note, after.rev]).toEqual([
    "accepted",
    null,
    null,
    v.rev + 1,
  ]);
  // It no longer waits for the lead: a second requeue is refused, and so is accept.
  expect(await h.run([...S, "ticket", "requeue", "site#1", "--if-rev", String(after.rev)])).toBe(
    EXIT_ERROR,
  );
  h.err.take();
  expect(await h.run([...S, "ticket", "accept", "site#1", "--if-rev", String(after.rev)])).toBe(
    EXIT_ERROR,
  );
});
