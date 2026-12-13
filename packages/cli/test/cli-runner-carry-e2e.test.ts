/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Runner whose worker state holds a carry-over of the Ticket it claims
// delivers that saved work as its own Run: the end goes once, with the new
// Run's own key and fence, and the carry-over is marked taken.

import { expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { listSalvaged, salvageRoot } from "../src/salvage.ts";
import { carryOver, git, savedRun } from "./carry-over-support.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, pass, point, shop, state, ticket } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";

setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

test("the next Run of the Ticket delivers the carry-over with its own end key and fence, once", async () => {
  const h = await Harness.start();
  // The agent finds the earlier agent's file and adds to it.
  const bin = agent(h.dir, "agent-carry", "echo 'added now' >> earlier.txt");
  const origin = await shop(h, bin, []);
  const t = await ticket(h);
  const start = git(h.dir, ["--git-dir", origin, "rev-parse", "refs/heads/main"]);
  const saved = await savedRun(h.dir, origin, {
    files: { "earlier.txt": "written before\n" },
    report: "half done\n",
    subject: String(t.id),
  });
  await carryOver(salvageRoot(h.configDir()), saved, start, String(t.id));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  try {
    // The end is kept and the result pushed, then the Runner ends as a crash would.
    const [first] = await pass(h, { HMU_RUNNER_ENDS_AFTER: "pushed" });
    expect(first).not.toBe(EXIT_OK);
    expect(h.err.take()).toContain("ended after pushed");
    const runs = join(state(h), "runs");
    const [file] = readdirSync(runs);
    const k = JSON.parse(readFileSync(join(runs, file ?? ""), "utf8")) as Json;
    const run = (k.handoff as Json).run as Json;
    expect(run.id).not.toBe("R-OLD");
    const [code] = await pass(h);
    expect(code).toBe(EXIT_OK);
    const ends = s.requests().filter(([m, p]) => m === "POST" && p.endsWith("/end"));
    expect(ends.length).toBe(1);
    const [, path, body] = ends[0] ?? ["", "", "{}"];
    expect(path).toContain(`/runs/${String(run.id)}/end`);
    const sentEnd = JSON.parse(body) as Json;
    expect(sentEnd.key).toBe(k.end_key);
    expect(sentEnd.fence).toBe(run.fence);
    const head = String(((k.end as Json).result as Json).head_sha);
    expect(git(h.dir, ["--git-dir", origin, "show", `${head}:earlier.txt`])).toBe(
      "written before\nadded now",
    );
  } finally {
    point(h, server);
    s.stop();
  }
  expect((await ticket(h)).state).toBe("review");
  expect(listSalvaged(salvageRoot(h.configDir()))[0]?.note?.used_by).toBe(
    JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", "site#1"])).candidate,
  );
});

test("a Run that took the carry-over and crashed before its end is done again with it, not ended as interrupted", async () => {
  const h = await Harness.start();
  const bin = agent(h.dir, "agent-crash", "echo 'added now' >> earlier.txt");
  const origin = await shop(h, bin, []);
  const t = await ticket(h);
  const start = git(h.dir, ["--git-dir", origin, "rev-parse", "refs/heads/main"]);
  const saved = await savedRun(h.dir, origin, {
    files: { "earlier.txt": "written before\n" },
    report: "half done\n",
    subject: String(t.id),
  });
  const root = salvageRoot(h.configDir());
  await carryOver(root, saved, start, String(t.id));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  try {
    // The agent ran with the carry-over; the Runner ends before the end is kept, as a crash would.
    const [first] = await pass(h, { HMU_RUNNER_ENDS_AFTER: "built" });
    expect(first).not.toBe(EXIT_OK);
    expect(h.err.take()).toContain("ended after built");
    const runs = join(state(h), "runs");
    const [file] = readdirSync(runs);
    const k = JSON.parse(readFileSync(join(runs, file ?? ""), "utf8")) as Json;
    expect(k.end).toBeNull();
    const run = (k.handoff as Json).run as Json;
    expect(listSalvaged(root)[0]?.note?.used_by).toBe(String(run.id));
    const [code, out] = await pass(h);
    expect(code).toBe(EXIT_OK);
    expect(out).toContain("it is done again with the carry-over it took");
    const ends = s.requests().filter(([m, p]) => m === "POST" && p.endsWith("/end"));
    expect(ends.length).toBe(1);
    const [, path, body] = ends[0] ?? ["", "", "{}"];
    expect(path).toContain(`/runs/${String(run.id)}/end`);
    const sentEnd = JSON.parse(body) as Json;
    expect(sentEnd.failed).toBeUndefined();
    expect(sentEnd.key).toBe(k.end_key);
    expect(sentEnd.fence).toBe(run.fence);
    const head = String((sentEnd.result as Json).head_sha);
    expect(git(h.dir, ["--git-dir", origin, "show", `${head}:earlier.txt`])).toBe(
      "written before\nadded now",
    );
  } finally {
    point(h, server);
    s.stop();
  }
  expect((await ticket(h)).state).toBe("review");
});
