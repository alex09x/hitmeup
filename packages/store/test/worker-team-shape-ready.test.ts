/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Gaps the audit closed for Shape Runs. shape-runs/claim first expires a
// Shape Run whose lease ran out and offers its Request again: such a Run is
// the coordinator's work. A question round that waits for its review is taken
// by plan-reviews/claim with its own selector: it is the reviewer's work.

import { expect, test } from "bun:test";
import { workRequest } from "../src/project/work.ts";
import { workShapeClaim } from "../src/project/work-shape-attempts.ts";
import { workShapeEnd } from "../src/project/work-shape-outcome.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL, lineIn } from "./board-support.ts";
import type { World } from "./resubmit-support.ts";
import { by, claim, digest, type Who, world } from "./work-plan-review-support.ts";

const PROFILES = '[{"name":"web","rev":1,"sha256":"abc"}]';
const QS = [
  { text: "Which database holds the pages?", options: ["SQLite", "Postgres"], recommended: 1 },
];
const LATER = 10 ** 13;

const hint = (w: World, role: WorkerGrant["role"], who: Who, chat = ALL, now = 1000) =>
  workerReadyHint(
    w.db,
    chat,
    "app",
    { role, agent_id: who.agent, device_id: who.device, label: role, family: who.family },
    now,
  );

/** A planner (coordinator) that may shape in every chat. */
function coordinator(w: World): Who {
  const who = w.who("PLN", "coordinator", "codex", 3);
  w.sql((c) => {
    for (const cap of ["post", "broadcast"])
      c.query(
        "INSERT OR IGNORE INTO capabilities(principal_id,capability,granted_by,granted_at) VALUES ('PLN',?1,'O',1)",
      ).run(cap);
  });
  return who;
}

/** `who` claims Request `id` to shape (Shape Run `SR-n`); the run's revision. */
function shapeClaim(w: World, who: Who, id: string, n: string): number {
  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  const [now, line] = w.b.tick();
  const ask = {
    machine: null,
    provider: null,
    id: `SR-${n}`,
    key: `sk-${n}`,
    digest: digest(n),
    session: who.session,
    binding: { repo: "app", url: "/srv/app.git", base: "main", profiles: PROFILES },
    contained: false,
  };
  const got = workShapeClaim(
    w.db,
    id,
    r.rev,
    by(who.agent),
    ask,
    lineIn(r.chat_id, line, r.thread_id, now),
  );
  if (got === null) throw new Error("the Request was not offered for shaping");
  return got.run.request_rev;
}

/** End Shape Run `SR-n` of Request `id` with a question round. */
function questionsEnd(w: World, who: Who, id: string, n: string, rev: number): void {
  const r = workRequest(w.db, id);
  if (r === null) throw new Error("no request");
  const [now] = w.b.tick();
  workShapeEnd(
    w.db,
    `SR-${n}`,
    rev,
    by(who.agent),
    {
      answers: [],
      key: `ek-${n}`,
      digest: digest(`e${n}`),
      session: who.session,
      post: lineIn(r.chat_id, `LS-${n}`, r.thread_id, now),
      max: 4096,
    },
    {
      kind: "questions",
      base: "b".repeat(40),
      questions: JSON.stringify(QS),
      lines: QS.map((q, i) => `${r.code}: Question ${i + 1}. ${q.text}`),
    },
  );
}

test("gap closed: a Shape Run whose lease ran out is the coordinator's work", () => {
  const { w } = world();
  const who = coordinator(w);
  w.b.request("RA", "c-RA");
  expect(hint(w, "coordinator", who)).toBe("RA");
  shapeClaim(w, who, "RA", "a");
  // Running under a live lease: nothing to take.
  expect(hint(w, "coordinator", who)).toBeNull();
  // The lease ran out: the claim expires the Run and offers the Request again.
  expect(hint(w, "coordinator", who, ALL, LATER)).toBe("RA");
  // A grant without the coordinator role is refused like the claim.
  expect(hint(w, "coordinator", w.reviewer, ALL, LATER)).toBeNull();
});

test("an expired Shape Run of a group without a seat, or with no failures left, is none", () => {
  const { w } = world();
  const who = coordinator(w);
  w.b.request("RA", "c-RA");
  shapeClaim(w, who, "RA", "a");
  expect(hint(w, "coordinator", who, ALL, LATER)).toBe("RA");
  w.b.group("G2");
  w.sql((c) => c.run("UPDATE work_requests SET chat_id='G2' WHERE id='RA'"));
  expect(hint(w, "coordinator", who, "G2", LATER)).toBeNull();
  w.sql((c) => c.run(`UPDATE work_requests SET chat_id='${ALL}' WHERE id='RA'`));
  // Its expiry is the last failure: a person writes the spec.
  w.sql((c) => c.run("UPDATE work_shapes SET failed=2 WHERE request_id='RA'"));
  expect(hint(w, "coordinator", who, ALL, LATER)).toBeNull();
});

test("gap closed: a question round that waits for its review is the reviewer's work", () => {
  const { w, reviewer } = world();
  const who = coordinator(w);
  w.b.request("RA", "c-RA");
  questionsEnd(w, who, "RA", "a", shapeClaim(w, who, "RA", "a"));
  expect(hint(w, "reviewer", reviewer)).toBe("RA");
  expect(hint(w, "coordinator", who)).toBeNull();
  claim(w, "RA", "Q1", reviewer);
  expect(hint(w, "reviewer", reviewer)).toBeNull();
  // The review's lease ran out: the round waits for a review again.
  expect(hint(w, "reviewer", reviewer, ALL, LATER)).toBe("RA");
  // A group the reviewer has no seat in.
  w.b.group("G2");
  w.sql((c) => c.run("UPDATE work_requests SET chat_id='G2' WHERE id='RA'"));
  expect(hint(w, "reviewer", reviewer, "G2", LATER)).toBeNull();
});
