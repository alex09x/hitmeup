/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A coordinator job handed over, preserved, lost and carried over between
// workers of the Coordinator: the claim is kept on the machine until the job
// is over, the next worker's pass finishes the job with the claim's own key,
// and a job the server says is no longer this claim's keeps its folder for the
// next claim of the question.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CARRIED, CARRIED_FILES } from "../src/carry-over.ts";
import { coordinatePass } from "../src/runner-coordinate.ts";
import { carryJob, keepJob } from "../src/runner-coordinate-keep.ts";
import { RECORD_FILE } from "../src/runner-handover.ts";
import { pendingSalvage } from "../src/runner-salvage.ts";
import { carryOverFor, FOLDER } from "../src/salvage.ts";
import { RESUME_FILE } from "../src/saved-work.ts";
import {
  alive,
  endsOf,
  folderOf,
  gated,
  go,
  handOverAt,
  killAll,
  machine,
  program,
  recordIn,
  said,
  salvageOf,
  starts,
  until,
  type Worker,
  worker,
} from "./runner-plan-recover-support.ts";
import { configureSalvage } from "./runner-support.ts";

afterEach(killAll);

type M = ReturnType<typeof machine>;

/** The claim answer of coordinator job M1 with `fence` and the lease `lease_ms`. */
const claim = (fence = 1, lease_ms = 600_000) => ({
  job: { link: "L", ask: "A", message: "M1", fence, lease_ms },
  question: { text: "Which API?", author: "planner", author_project: "other" },
  ticket: { name: "web#1", title: "API", text: "x", criteria: [] },
  request: { code: "web", title: "Site", text: "a site" },
  thread: [],
});

const REPLY = "v2 it is.";
const ENDS = "/v1/projects/P1/ask-jobs/end";
const keptJob = (m: M) => join(m.state, "coordinate-jobs", "m1.json");

/** One pass of the Coordinator `w` that takes a job, as its worker runs it. */
const take = (w: Worker) => w.as(() => coordinatePass(w.r));

test("a new coordinator claim can answer after the previous claim exhausted salvage", async () => {
  const m = machine();
  configureSalvage(m.configDir, { worktrees: undefined, salvage_max_attempts: 1 });
  const first = worker(m);
  const oldClaim = claim();
  const folder = folderOf(m, "ask", "M1");
  try {
    keepJob(m.state, oldClaim);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "precious"), "earlier work");
    await first.as(() => carryJob(first.r, oldClaim, "could not continue", { endFailed: true }));
  } finally {
    first.close();
  }
  const failed = pendingSalvage(m.configDir, folder);
  if (failed?.failed === undefined) throw new Error("expected an exhausted transfer");
  expect(failed.failed).toContain("configure an absolute worktrees directory");
  expect(existsSync(keptJob(m))).toBe(false);
  expect(readFileSync(join(folder, "precious"), "utf8")).toBe("earlier work");
  expect(endsOf(m)[0]?.[1]).toMatchObject({ fence: 1, failed: expect.any(String) });

  m.claims.push(claim(2));
  program(m, "second", `echo '${REPLY}' > "$HMU_COORDINATE_REPLY"`);
  const second = worker(m);
  try {
    expect(await take(second)).toBe(true);
  } finally {
    second.close();
  }
  expect(endsOf(m).at(-1)?.[1]).toMatchObject({ message: "M1", fence: 2, reply: REPLY });
  const retained = `${folder}.retained-${failed.id}`;
  expect(readFileSync(join(retained, "precious"), "utf8")).toBe("earlier work");
  expect(pendingSalvage(m.configDir, retained)?.failed).toBe(failed.failed);
  expect(pendingSalvage(m.configDir, folder)).toBeUndefined();
});

/** Preserve job M1 on a first worker whose Coordinator wrote its notes and made `held`. */
async function preserved(m: M) {
  m.claims.push(claim());
  program(m, "first", `echo '${REPLY}' > ../notes.md\ntouch '${m.dir}/held'\nsleep 300`);
  const w = worker(m);
  const done = take(w);
  await until(() => existsSync(join(m.dir, "held")));
  w.stop.preserve();
  expect(await done).toBe(true);
  w.close();
  const folder = folderOf(m, "ask", "M1");
  // No end; the claim and the folder with its resume record stay.
  expect(endsOf(m)).toEqual([]);
  expect(existsSync(keptJob(m))).toBe(true);
  expect(existsSync(join(folder, RESUME_FILE))).toBe(true);
  return { folder, scope: join(folder, "coordinate") };
}

/** Hand over job M1 of a first worker whose Coordinator wrote its notes and waits for `go`, then replies. */
async function handedOver(m: M) {
  m.claims.push(claim());
  const notes = `echo '${REPLY}' > ../notes.md`;
  program(m, "first", gated(m, notes, 'cat ../notes.md > "$HMU_COORDINATE_REPLY"'));
  const w = worker(m);
  expect(await handOverAt(m, w, take(w))).toBe(true);
  const folder = folderOf(m, "ask", "M1");
  const scope = join(folder, "coordinate");
  return { folder, scope, rec: recordIn(scope) };
}

test("c15: a coordinator job whose worker released its agent mid-run is answered by the next worker without starting the agent again", async () => {
  const m = machine();
  const { folder, rec } = await handedOver(m);
  // The first worker let its Coordinator go: no end, the claim kept, no resume record.
  expect(alive(rec.pid)).toBe(true);
  expect(endsOf(m)).toEqual([]);
  expect(existsSync(keptJob(m))).toBe(true);
  expect(existsSync(join(folder, RESUME_FILE))).toBe(false);
  // It renewed the claim with its key just before it let the agent go.
  const renew = m.calls.find((c) => c.path.endsWith("/ask-jobs/renew"));
  expect(renew?.body).toEqual({ link: "L", ask: "A", message: "M1", fence: 1 });
  program(m, "second", "exit 9");
  const w = worker(m);
  const pass = w.as(() => w.r.pass());
  await until(() => m.said.some((t) => t.includes("its agent is adopted in its folder")));
  go(m);
  expect(await pass).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first"]);
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([ENDS]);
  expect(ends[0]?.[1]).toMatchObject({ link: "L", ask: "A", message: "M1", fence: 1 });
  expect(ends[0]?.[1].reply).toBe(REPLY);
  expect(existsSync(keptJob(m))).toBe(false);
});

test("a handed-over coordinator job whose handover record has no readable envelope moves untouched, with no resume record, and the next claim gets it as a carried folder", async () => {
  const m = machine();
  const { scope, rec } = await handedOver(m);
  writeFileSync(join(scope, "agent", RECORD_FILE), "{not json");
  program(m, "second", "exit 9");
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  // Nothing was signalled and nothing started.
  expect(alive(rec.pid)).toBe(true);
  expect(starts(m)).toEqual(["first"]);
  const [end] = endsOf(m);
  expect(String(end?.[1].failed)).toContain("its handover record has no readable envelope");
  const entry = carryOverFor(salvageOf(m), "coordinate", "M1");
  expect(String(end?.[1].failed)).toContain(entry?.dir as string);
  expect(existsSync(join(entry?.dir as string, FOLDER, RESUME_FILE))).toBe(false);
  // The next claim of the question starts fresh, with the saved files carried.
  m.claims.push(claim(2));
  program(
    m,
    "third",
    `cat ../${CARRIED}/${CARRIED_FILES}/coordinate/notes.md > "$HMU_COORDINATE_REPLY"`,
  );
  const w3 = worker(m);
  expect(await take(w3)).toBe(true);
  w3.close();
  expect(said(m, "third-prompt")).toContain("# Work carried from an earlier Run");
  expect(said(m, "third-prompt")).not.toContain("# Continue the earlier work");
  expect(endsOf(m).at(-1)?.[1]).toMatchObject({ message: "M1", fence: 2, reply: REPLY });
});

test("c16: a preserved coordinator job goes on in its folder with the continue prompt and delivers its reply", async () => {
  const m = machine();
  const { scope } = await preserved(m);
  program(m, "second", 'cat ../notes.md > "$HMU_COORDINATE_REPLY"');
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first", "second"]);
  expect((said(m, "second-cwd") ?? "").trim()).toBe(join(scope, "tree"));
  const prompt = said(m, "second-prompt") ?? "";
  expect(prompt).toContain("# Continue the earlier work");
  expect(prompt).toContain(join(scope, "reply.txt"));
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([ENDS]);
  expect(ends[0]?.[1]).toMatchObject({ message: "M1", fence: 1, reply: REPLY });
  expect(existsSync(keptJob(m))).toBe(false);
});

test("a coordinator job whose periodic renewal says gone after its Coordinator was let go, while the last renewal gets no answer, stops that Coordinator before its folder is kept", async () => {
  const m = machine();
  // A short lease: the claim is renewed every second.
  m.claims.push(claim(1, 3000));
  program(m, "first", gated(m, `echo '${REPLY}' > ../notes.md`, "sleep 300"));
  let handing = false;
  let last: Promise<string | undefined> | undefined;
  let told: () => void = () => {};
  const gone = new Promise<void>((res) => {
    told = res;
  });
  m.gone = () => {
    if (!handing) return undefined;
    // The renewal just before the handover gets no answer until a periodic one has said gone.
    if (last === undefined) {
      last = gone.then(() => Bun.sleep(50)).then(() => Promise.reject(new Error("no answer")));
      return last;
    }
    told();
    return "address.not_found";
  };
  const w = worker(m);
  const done = take(w);
  await until(() => existsSync(join(m.dir, "held")));
  const scope = join(folderOf(m, "ask", "M1"), "coordinate");
  const rec = recordIn(scope);
  handing = true;
  w.stop.handOver();
  expect(await done).toBe(true);
  w.close();
  expect(m.said.some((t) => t.includes("gone as it was handed over"))).toBe(true);
  // The Coordinator it let go is stopped, nothing is sent, and the folder is kept for the question.
  await until(() => !alive(rec.pid));
  expect(endsOf(m)).toEqual([]);
  expect(existsSync(keptJob(m))).toBe(false);
  const entry = carryOverFor(salvageOf(m), "coordinate", "M1");
  expect(existsSync(join(entry?.dir as string, FOLDER, "coordinate", "notes.md"))).toBe(true);
});

test("c17, c18: a coordinator job the server says is gone sends no end and keeps its folder; the next claim of the question takes it", async () => {
  const m = machine();
  // A short lease: the claim is renewed every second, and refused once the agent holds.
  m.claims.push(claim(1, 3000));
  m.gone = () => (existsSync(join(m.dir, "held")) ? "address.not_found" : undefined);
  program(m, "first", `echo '${REPLY}' > ../notes.md\ntouch '${m.dir}/held'\nsleep 300`);
  const w1 = worker(m);
  expect(await take(w1)).toBe(true);
  w1.close();
  expect(endsOf(m)).toEqual([]);
  expect(existsSync(keptJob(m))).toBe(false);
  expect(existsSync(folderOf(m, "ask", "M1"))).toBe(false);
  expect(carryOverFor(salvageOf(m), "coordinate", "M1")).toBeDefined();
  // The question is claimed again: its job continues in a copy of that folder.
  m.gone = () => undefined;
  m.claims.push(claim(2));
  program(m, "second", 'cat ../notes.md > "$HMU_COORDINATE_REPLY"');
  const w2 = worker(m);
  expect(await take(w2)).toBe(true);
  w2.close();
  expect(starts(m)).toEqual(["first", "second"]);
  const scope = join(folderOf(m, "ask", "M1"), "coordinate");
  expect((said(m, "second-cwd") ?? "").trim()).toBe(join(scope, "tree"));
  expect(said(m, "second-prompt")).toContain("# Continue the earlier work");
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([ENDS]);
  expect(ends[0]?.[1]).toMatchObject({ message: "M1", fence: 2, reply: REPLY });
});
