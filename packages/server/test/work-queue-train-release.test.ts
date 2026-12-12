/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The release train over HTTP: a merged group ends done and waits; once the
// train is due the machine of an admin is given one train job (repository and
// its GitHub link, member groups, Requests, issues, rules, the release role's
// limit), claims it on the train routes and reports; a success that does not
// fit is refused with 422 and changes nothing; the tag is awaited in
// `ci-repos` until its CI run is reported.

import { expect, test } from "bun:test";
import { read, write } from "@hitmeup/store/src/conn.ts";
import { finishTx } from "@hitmeup/store/src/project/request-groups-release.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { queueDevice } from "./queue.ts";
import { ready } from "./runs.ts";
import { call, type Json, ok, team } from "./team.ts";

const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const GH = "https://github.com/Acme/Shop";

/** Group g1 (Request `site`, issue 41) merged in `web` and ended: done, waiting for a train. */
async function waiting() {
  const t = await team();
  await ready(t);
  const lander = await queueDevice(t, "lander", 3);
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => {
    c.run("UPDATE work_requests SET issue_number=41 WHERE code='site'");
    c.run("UPDATE work_tickets SET state='done'");
    c.run("UPDATE work_requests SET state='done'");
    c.run(`UPDATE work_repos SET github='${GH}' WHERE name='web'`);
  });
  const rules = { base: 0, text: "Release: version, CHANGELOG, tag.", keys: ["runbook"] };
  await ok(call(t.srv, "PUT", "/v1/projects/shop/rules", t.alex, rules));
  for (const [key, value] of [
    ["release_after_group_merge", true],
    ["release_rules_keys", ["runbook"]],
  ] as const)
    await ok(call(t.srv, "PUT", `/v1/projects/shop/settings/${key}`, t.alex, { value }));
  const send = (report: Json) =>
    ok(post(t, lander, "/queue/groups/g1/report", { repo: "web", report }));
  await ok(post(t, lander, "/queue/groups", { repo: "web" }));
  await send({
    kind: "diff",
    head: H1,
    diff: "d\n",
    tickets: [{ ticket: "site#1", files: ["a"] }],
  });
  await ok(
    call(t.srv, "POST", "/v1/worker/projects/shop/groups/g1/review", machine, {
      head: H1,
      pass: true,
      findings: [],
    }),
  );
  await send({ kind: "pr", head: H1, number: 5, url: `${GH}/pull/5` });
  await send({ kind: "ci_green", head: H1 });
  await send({ kind: "merged", sha: H2 });
  expect((await send({ kind: "issue_closed", number: 41 })).state).toBe("done");
  const jobs = async (): Promise<Json[]> =>
    (await ok(call(t.srv, "GET", "/v1/worker/group-release-jobs", machine))).items as Json[];
  const train = (path: string, body?: Json) =>
    call(t.srv, "POST", `/v1/worker/projects/shop/trains/t1/${path}`, machine, body);
  const tags = async () =>
    ((await ok(call(t.srv, "GET", "/v1/worker/ci-repos", machine))).items as Json[]).find(
      (r) => r.repo === "web",
    )?.release_tags;
  const tagReport = (body: Json) =>
    call(t.srv, "POST", "/v1/worker/projects/shop/release-tag", machine, body);
  /** The train is due at once: the group is marked urgent. */
  const due = () => write(db, (c) => c.run("UPDATE request_groups SET urgent=1 WHERE code='g1'"));
  return { t, db, machine, jobs, train, tags, tagReport, due };
}

/**
 * Two more groups merged in `web` after g1: g2 (Request of "Api", issue 42)
 * and g3 (Request of "Docs", issue 43), each ended as the merge ends it.
 * The codes of their Requests.
 */
async function twoMore(s: Awaited<ReturnType<typeof waiting>>): Promise<string[]> {
  const codes: string[] = [];
  for (const title of ["Api: the backend", "Docs: a guide"]) {
    const r = await ok(
      post(s.t, s.t.alex, "/requests", { chat: "#ops", title, text: "One more part." }),
    );
    codes.push(r.code as string);
  }
  await ok(
    call(s.t.srv, "POST", "/v1/projects/shop/request-groups", s.t.alex, {
      groups: codes.map((code) => ({ requests: [code], reason: "Its own part." })),
    }),
  );
  write(s.db, (c) => {
    for (const [i, code] of codes.entries()) {
      const g = `g${i + 2}`;
      c.query("UPDATE work_requests SET issue_number=?2, state='done' WHERE code=?1").run(
        code,
        42 + i,
      );
      c.query(
        `UPDATE request_groups SET state='merging', branch=?2, branch_made_at=?3, merged_at=?3,
                merge_sha=?4, pr_url=?5 WHERE code=?1`,
      ).run(g, `hmu/group/${g}`, Date.now(), String(i + 3).repeat(40), `${GH}/pull/${6 + i}`);
      const id = c.query<{ id: string }, [string]>("SELECT id FROM request_groups WHERE code=?1");
      finishTx(c, id.get(g)?.id as string, Date.now());
    }
  });
  return codes;
}

const GOOD = {
  attempt: 1,
  ok: true,
  steps: [{ name: "tag", detail: "v1.2.0" }],
  version: "1.2.0",
  tag: "v1.2.0",
  changelog: "## 1.2.0\n- site: the landing page",
};

test("c10: the train job and the claim carry the repository and its link, the groups and the rules", async () => {
  const s = await waiting();
  const g = await get(s.t, s.t.alex, "/request-groups/g1");
  expect(g.state).toBe("done");
  expect(await s.jobs()).toEqual([]);
  s.due();
  const [job, ...more] = await s.jobs();
  expect(more).toEqual([]);
  expect(job).toMatchObject({
    kind: "train",
    project: "shop",
    code: "t1",
    attempt: 1,
    repo: "web",
    github: GH,
    issues: [41],
    steps: [],
    groups: [
      {
        code: "g1",
        branch: "hmu/group/g1",
        merge_sha: H2,
        pr_url: `${GH}/pull/5`,
        requests: [{ code: "site", issue_number: 41 }],
      },
    ],
    rules: { keys: ["runbook"] },
  });
  expect(typeof job?.run_limit_s).toBe("number");
  const claim = await ok(s.train("release/start", { attempt: 1 }));
  expect(claim).toMatchObject({ applied: true, job: { code: "t1", repo: "web", github: GH } });
  expect((await ok(s.train("release/start", {}))).applied).toBe(false);
  expect(await s.jobs()).toEqual([]);
});

test("c1: three merged groups: one train job lists them all, and one success releases them together", async () => {
  const s = await waiting();
  const [api, docs] = await twoMore(s);
  const waits = read(s.db, (c) =>
    c.query("SELECT code, state, for_train FROM request_groups ORDER BY seq").all(),
  );
  const want = ["g1", "g2", "g3"].map((code) => ({ code, state: "done", for_train: 1 }));
  expect(waits).toEqual(want);
  s.due();
  const [job, ...more] = await s.jobs();
  expect(more).toEqual([]);
  expect(job).toMatchObject({
    kind: "train",
    code: "t1",
    repo: "web",
    github: GH,
    issues: [41, 42, 43],
    groups: [
      {
        code: "g1",
        branch: "hmu/group/g1",
        merge_sha: H2,
        pr_url: `${GH}/pull/5`,
        requests: [{ code: "site", issue_number: 41 }],
      },
      {
        code: "g2",
        branch: "hmu/group/g2",
        merge_sha: "3".repeat(40),
        pr_url: `${GH}/pull/6`,
        requests: [{ code: api, issue_number: 42 }],
      },
      {
        code: "g3",
        branch: "hmu/group/g3",
        merge_sha: "4".repeat(40),
        pr_url: `${GH}/pull/7`,
        requests: [{ code: docs, issue_number: 43 }],
      },
    ],
  });
  await ok(s.train("release/start", { attempt: 1 }));
  const changelog = `## 1.2.0\n- site: the landing page\n- ${api}, ${docs}: the backend and a guide`;
  expect(await ok(s.train("release", { ...GOOD, changelog }))).toEqual({
    applied: true,
    state: "done",
  });
  const rows = await Promise.all(
    ["g1", "g2", "g3"].map((g) => get(s.t, s.t.alex, `/request-groups/${g}`)),
  );
  const at = rows[0]?.released_at;
  expect(typeof at).toBe("number");
  for (const g of rows)
    expect(g).toMatchObject({
      state: "done",
      release_tag: "v1.2.0",
      release_repo: "web",
      released_at: at,
    });
  expect(await s.tags()).toEqual(["v1.2.0"]);
});

test("c6: a success that does not fit is refused with 422 and changes nothing; the corrected one is accepted", async () => {
  const s = await waiting();
  s.due();
  await s.jobs();
  await ok(s.train("release/start", { attempt: 1 }));
  for (const bad of [
    { ...GOOD, tag: "v2-1.2.0" },
    { ...GOOD, changelog: "## 1.2.0\n- the landing page" },
  ]) {
    const r = await s.train("release", bad);
    expect(r.status).toBe(422);
  }
  const accepted = await ok(s.train("release", GOOD));
  expect(accepted).toEqual({ applied: true, state: "done" });
  const g = await get(s.t, s.t.alex, "/request-groups/g1");
  expect(g).toMatchObject({ state: "done", release_tag: "v1.2.0", release_repo: "web" });
  expect(typeof g.released_at).toBe("number");
  expect((await ok(s.train("release", GOOD))).applied).toBe(false);
});

test("c3: the train's tag is in ci-repos until its CI run is reported, once", async () => {
  const s = await waiting();
  s.due();
  await s.jobs();
  await ok(s.train("release/start", { attempt: 1 }));
  expect(await s.tags()).toEqual([]);
  await ok(s.train("release", GOOD));
  expect(await s.tags()).toEqual(["v1.2.0"]);
  const verdict = {
    repo: "web",
    tag: "v1.2.0",
    ok: true,
    run_url: `${GH}/actions/runs/1`,
    release_url: `${GH}/releases/tag/v1.2.0`,
  };
  expect(await ok(s.tagReport(verdict))).toEqual({ applied: true, code: "t1", state: "done" });
  expect(await s.tags()).toEqual([]);
  expect((await ok(s.tagReport(verdict))).applied).toBe(false);
  const g = await get(s.t, s.t.alex, "/request-groups/g1");
  expect(g.release_url).toBe(`${GH}/releases/tag/v1.2.0`);
});

test("a failure on the train route waits for a person; an interrupted report keeps it free", async () => {
  const s = await waiting();
  s.due();
  await s.jobs();
  await ok(s.train("release/start", { attempt: 1 }));
  const cut = { attempt: 1, ok: false, interrupted: true, steps: [{ name: "version" }] };
  expect(await ok(s.train("release", cut))).toEqual({ applied: true, state: "releasing" });
  const [job] = await s.jobs();
  expect(job).toMatchObject({ code: "t1", attempt: 2, steps: [{ name: "version", detail: "" }] });
  await ok(s.train("release/start", { attempt: 2 }));
  const failed = { attempt: 2, ok: false, steps: [], why: "The push was refused." };
  expect(await ok(s.train("release", failed))).toEqual({
    applied: true,
    state: "waiting_for_person",
  });
  expect(await s.jobs()).toEqual([]);
  // An unknown train is not found.
  const path = "/v1/worker/projects/shop/trains/t9/release/start";
  expect((await call(s.t.srv, "POST", path, s.machine, {})).status).toBe(404);
});
