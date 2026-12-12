/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A fix Run that resolves no conflict, after a candidate whose preservation of the base a review
// already found met: it owes no conflict evidence, its Ticket gets no preserve_base criterion, and
// its review is decided without a person. The Runner used to carry the old evidence forward and
// re-diff the old base against a head that had merged the new base, so the diff overflowed.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { review } from "@hitmeup/proto";
import { write } from "@hitmeup/store/src/conn.ts";
import { now } from "@hitmeup/store/src/project/index.ts";
import { sendBackTx } from "@hitmeup/store/src/project/request-groups-fix.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, go, post } from "./board.ts";
import { queueDevice, step, take } from "./queue.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim, endBody } from "./runs.ts";
import { tempDir } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

const ticket1 = (t: Awaited<ReturnType<typeof team>>) => get(t, t.alex, "/requests/site/tickets/1");
const criteria = (v: Json) => ((v.review as Json).verdict as Json).criteria as Json[];

async function movedBase() {
  const dir = tempDir();
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
      { cwd: dir },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trimEnd();
  };
  git("init", "-qb", "main");
  const notes = join(dir, "NOTES.md");
  const spacing = "context\n".repeat(12);
  await Bun.write(notes, `original\n${spacing}`);
  git("add", "NOTES.md");
  git("commit", "-qm", "Original");
  git("switch", "-qc", "candidate");
  await Bun.write(notes, `resolved\n${spacing}`);
  git("commit", "-qam", "Resolve the conflict");
  const oldHead = git("rev-parse", "HEAD");
  const oldBase = git("rev-parse", "HEAD^");
  const conflicts = [
    { base: oldBase, paths: ["NOTES.md"], diff: git("diff", oldBase, oldHead, "--", "NOTES.md") },
  ];
  git("switch", "-q", "main");
  // An independent addition in the formerly conflicted path makes the old diff too large.
  await Bun.write(
    notes,
    `original\n${spacing}${"new base content\n".repeat(review.CONFLICT_EVIDENCE_BYTES)}`,
  );
  git("commit", "-qam", "Move the base");
  const base = git("rev-parse", "HEAD");
  git("switch", "-q", "candidate");
  await Bun.write(join(dir, "index.html"), "<h1>Site</h1>\n");
  git("add", "index.html");
  git("commit", "-qm", "Add the heading");
  git("merge", "--no-ff", "-qm", "Merge the base branch", "main");
  const head = git("rev-parse", "HEAD");
  expect(git("rev-parse", "HEAD^2")).toBe(base);
  return { dir, oldHead, oldBase, conflicts, base, head };
}

// Run the CLI's refresh in Bun without adding a server-to-CLI TypeScript project reference.
function refresh(dir: string, head: string, conflicts: unknown): review.ConflictEvidence {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `
      import { refreshConflictDiffs } from "./src/runner-conflict.ts";
      import { Git } from "./src/runner-git.ts";
      const { dir, head, conflicts } = JSON.parse(process.argv.at(-1));
      console.log(JSON.stringify(await refreshConflictDiffs(new Git([]), dir + "/.git", head, conflicts)));
      process.exit(0);
    `,
      JSON.stringify({ dir, head, conflicts }),
    ],
    { cwd: join(import.meta.dir, "../../cli") },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return review.ConflictEvidence.parse(JSON.parse(result.stdout.toString()));
}

test("a fix Run without a conflict after a met preserve_base owes no evidence and needs no person", async () => {
  const { dir, oldBase, oldHead, conflicts, base, head } = await movedBase();
  expect(review.requiresPerson(refresh(dir, head, conflicts))).toBe(true);
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  await ok(go(t, t.alex, 1, "ready"));
  // A fix that resolved a conflict, with its base diff.
  const first = await ok(claim(t, builder, "fix1", list));
  const body = endBody(first.run as Json, "fix1-end", 0);
  Object.assign(body.result as Json, { base_sha: oldBase, head_sha: oldHead, conflicts });
  await ok(post(t, builder, finish(first), body));
  // Its review finds the base preserved but another criterion not met: a fix follows.
  const h = await ok(claim(t, rev, "review1", list));
  const v = verdict(h, "v1", "not_met");
  criteria(v).push({ id: "preserve_base", outcome: "met" });
  expect((await ok(post(t, rev, finish(h), v))).ticket_state).toBe("ready");
  const second = await ok(claim(t, builder, "fix2", list));
  const inherited = (second.previous as Json).conflicts;
  const result = endBody(second.run as Json, "fix2-end", 0);
  Object.assign(result.result as Json, {
    base_sha: base,
    head_sha: head,
    conflicts: refresh(dir, head, inherited),
  });
  const ended = await ok(post(t, builder, finish(second), result));
  expect([ended.ticket_state, ended.waits]).toEqual(["review", null]);
  expect(inherited).toEqual([]);
  const facts = (ended.run as Json).facts as Json;
  expect("conflicts" in facts).toBe(false);
  expect(String((await ticket1(t)).note ?? "")).not.toContain("full base diff is unavailable");
  // Its review needs only the Ticket's own criterion and is decided by the reviewer alone.
  const again = await ok(claim(t, rev, "review2", list));
  expect(((again.ticket as Json).criteria as Json[]).map((c) => c.id)).toEqual(["c1"]);
  const met = await ok(post(t, rev, finish(again), verdict(again, "v2", "met")));
  expect([met.ticket_state, met.waits]).toEqual(["accepted", null]);
});

test("a fix of a person-accepted resolution sent back from Done owes no evidence", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const lander = await queueDevice(t, "lander", 3);
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  await build(t, builder, list, "build", "end");
  await ok(go(t, t.alex, 1, "ready"));
  const first = await ok(claim(t, builder, "fix1", list));
  const body = endBody(first.run as Json, "fix1-end", 0);
  (body.result as Json).conflicts = null;
  expect((await ok(post(t, builder, finish(first), body))).ticket_state).toBe("review");
  expect((await ok(go(t, t.alex, 1, "accepted"))).state).toBe("queue");
  const entry = (await ok(take(t, lander, "land"))).entry as Json;
  expect((entry.source as Json).person_accepted).toBe(true);
  expect(
    (await ok(step(t, lander, entry, "contained", { action: "contained", base: "b".repeat(40) })))
      .state,
  ).toBe("done");
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => {
    const group = c
      .query<{ id: string }, []>("SELECT id FROM request_groups WHERE code='g1'")
      .get();
    if (group === null) throw new Error("Missing group");
    expect(
      sendBackTx(
        c,
        { ...group, code: "g1" },
        "review",
        "b".repeat(40),
        [{ file: "index.html", why: "The title is missing." }],
        [{ ticket: "site#1", files: ["index.html"] }],
        "reviewer",
        now(db),
      ),
    ).toEqual(["site#1"]);
  });
  const fix = await ok(claim(t, builder, "fix2", list));
  expect(fix.previous).toMatchObject({ run: (first.run as Json).id, landed: true, conflicts: [] });
  const next = endBody(fix.run as Json, "fix2-end", 0);
  (next.result as Json).head_sha = "c".repeat(40);
  expect((await ok(post(t, builder, finish(fix), next))).waits).toBeNull();
  const h = await ok(claim(t, rev, "review", list));
  expect(((h.ticket as Json).criteria as Json[]).map((c) => c.id)).toEqual(["c1"]);
  expect((await ok(post(t, rev, finish(h), verdict(h, "met", "met")))).ticket_state).toBe(
    "accepted",
  );
});

test("a fix Run still owes the evidence of a candidate whose preserve_base was not met", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  await ok(go(t, t.alex, 1, "ready"));
  const first = await ok(claim(t, builder, "fix1", list));
  const body = endBody(first.run as Json, "fix1-end", 0);
  (body.result as Json).conflicts = [
    { base: "a".repeat(40), paths: ["NOTES.md"], diff: "-hitmeup" },
  ];
  await ok(post(t, builder, finish(first), body));
  const h = await ok(claim(t, rev, "review1", list));
  const v = verdict(h, "v1", "not_met");
  criteria(v).push({ id: "preserve_base", outcome: "not_met", reason: "A base line was dropped" });
  await ok(post(t, rev, finish(h), v));
  const second = await ok(claim(t, builder, "fix2", list));
  expect(((second.previous as Json).conflicts as Json[]).length).toBe(1);
});
