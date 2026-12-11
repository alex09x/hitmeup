/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Chain rules fire on their events, on made-up projects on one server: alpha
// (product), beta (archive), gamma (site). A published release of alpha makes a
// Request at beta; its Done writes the result into alpha's thread and, by
// beta's own rule, makes a Request at gamma. A repeated event makes nothing, a
// loop is cut at `chain_depth_max`, and a project without a rule sends nothing.

import { expect, test } from "bun:test";
import { read, write } from "@hitmeup/store/src/conn.ts";
import { releaseTagReport } from "@hitmeup/store/src/project/request-groups-release-tag.ts";
import { askStateTx } from "@hitmeup/store/src/project/work-ask-answer.ts";
import { chainReleasePublishedTx } from "@hitmeup/store/src/project/work-chain-trigger.ts";
import { immediate } from "@hitmeup/store/src/tx.ts";
import { getProjectDb } from "../src/projects.ts";
import { count, get, passes, post } from "./ask-fed.ts";
import { accept, invite, listenFed } from "./fed-support.ts";
import { testServer } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const RULE_TEXT = "Archive {tag} ({commit}) of {repo}: {release_url}\n{changelog}";
const TAG = {
  tag: "v1.2.0",
  ok: true,
  run_url: "https://example.test/run/1",
  release_url: "https://example.test/r/v1.2.0",
};
const SHA = "c".repeat(40);

const dbOf = (t: Team) => getProjectDb(t.srv.state.projects, t.pid);

/** alpha, beta and gamma on one server; alpha-beta and beta-gamma are linked. */
async function trio(): Promise<{ alpha: Team; beta: Team; gamma: Team }> {
  const srv = testServer();
  listenFed(srv);
  const alpha = await team(srv, "alpha");
  const beta = await team(srv, "beta");
  const gamma = await team(srv, "gamma");
  await ok(accept(beta, { code: await invite(alpha, alpha.alex) }));
  await ok(accept(gamma, { code: await invite(beta, beta.alex) }));
  return { alpha, beta, gamma };
}

/** Set project setting `key` of `t`. */
const setting = (t: Team, key: string, value: unknown) =>
  ok(call(t.srv, "PUT", `/v1/projects/${t.name}/settings/${key}`, t.alex, { value }));

const rule = (id: string, event: string, link: string, text: string) => ({ id, event, link, text });

/** Alpha's group g1 (holding Request `site`) whose release is waiting for the verdict of its tag. */
async function released(alpha: Team): Promise<Json> {
  const site = await ok(
    post(alpha, alpha.alex, "/requests", { chat: "#ops", title: "Site", code: "site" }),
  );
  write(dbOf(alpha), (c) => {
    c.run(
      `INSERT INTO request_groups(id,seq,code,state,reason,decision_id,created_at,created_by,updated_at,
              release_tag,release_repo,merge_sha,end_note)
        SELECT 'G1',1,'g1','done','One release.','D1',1,id,1,'v1.2.0','web','${SHA}','Fixed the archive.'
          FROM principals WHERE name='alex'`,
    );
    c.run(
      `INSERT INTO request_group_items(request_id,group_id,position,reason,added_at,added_by)
        SELECT id,'G1',0,'x',1,created_by FROM work_requests WHERE code='site'`,
    );
  });
  return site;
}

/** The Requests in the Inbox of `t`: code and text. */
async function inbox(t: Team): Promise<{ code: string; text: string; rev: number }[]> {
  const items = (await get(t, t.alex, "/requests?state=inbox")).items ?? [];
  return items.map((i) => ({ code: String(i.code), text: String(i.text), rev: Number(i.rev) }));
}

/** `t`'s Request `code` is moved to done with `note`. */
async function done(t: Team, code: string, note: string): Promise<void> {
  // A Request does not go from Inbox to done: it was built (the state is set as the work would).
  write(dbOf(t), (c) =>
    c.query("UPDATE work_requests SET state='building' WHERE code=?1").run(code),
  );
  const rev = (await get(t, t.alex, `/requests/${code}`)).rev;
  await ok(post(t, t.alex, `/requests/${code}/move`, { to: "done", if_rev: rev, note }));
}

const n = (t: Team, sql: string) => count(t, sql);

test("c1 c6: a published release of alpha makes one Request at beta with the facts in its text", async () => {
  const { alpha, beta } = await trio();
  await setting(alpha, "chain_rules", [
    rule("archive", "group_release_published", "beta", RULE_TEXT),
  ]);
  await released(alpha);
  expect(releaseTagReport(dbOf(alpha), "web", TAG)).toMatchObject({ applied: true });
  await passes([alpha, beta], 6);

  const got = await inbox(beta);
  expect(got.length).toBe(1);
  expect(got[0]?.text).toBe(
    `Archive v1.2.0 (${SHA}) of web: https://example.test/r/v1.2.0\nFixed the archive.`,
  );
  expect(n(beta, "SELECT count(*) AS n FROM work_requests")).toBe(1);

  // The card of the group shows where the request went and in which state.
  const g = await get(alpha, alpha.alex, "/request-groups/g1");
  expect(g.chain).toMatchObject([{ rule: "archive", project: "beta", depth: 1, state: "sent" }]);
  const lines = ((g.chain as Json[])[0]?.lines ?? []) as Json[];
  expect(lines.map((l) => l.kind)).toEqual(["sent"]);
  alpha.srv.stop();
});

test("c2: Done in beta writes its result into alpha's thread and beta's rule makes a Request in gamma", async () => {
  const { alpha, beta, gamma } = await trio();
  await setting(alpha, "chain_rules", [
    rule("archive", "group_release_published", "beta", RULE_TEXT),
  ]);
  await setting(beta, "chain_rules", [
    rule("publish", "request_done", "gamma", "Publish {request}\nResult: {result}"),
  ]);
  const site = await released(alpha);
  releaseTagReport(dbOf(alpha), "web", TAG);
  await passes([alpha, beta, gamma], 6);
  const code = (await inbox(beta))[0]?.code ?? "";
  await done(beta, code, "Archived at https://example.test/archive/1");
  await passes([alpha, beta, gamma], 6);

  // Alpha: the result is a line on the group's card and a message in the thread of its Request.
  const g = await get(alpha, alpha.alex, "/request-groups/g1");
  const entry = (g.chain as Json[])[0] as Json;
  expect(entry.state).toBe("done");
  const text = ((entry.lines as Json[]).find((l) => l.kind === "done")?.text ?? "") as string;
  expect(text).toContain("Archived at https://example.test/archive/1");
  const said = read(dbOf(alpha), (c) =>
    c
      .query<{ body: string }, [string]>("SELECT body FROM messages WHERE thread_id=?1")
      .all(String(site.thread_id))
      .map((m) => m.body),
  );
  expect(said.some((b) => b.includes("Archived at https://example.test/archive/1"))).toBe(true);

  // Gamma: one Request, two links deep, with beta's result in it.
  const made = await inbox(gamma);
  expect(made.length).toBe(1);
  expect(made[0]?.text).toContain("Result: Archived at https://example.test/archive/1");
  expect(n(gamma, "SELECT depth AS n FROM work_ask_origins")).toBe(2);
  // Beta's card shows its ask to gamma.
  const request = await get(beta, beta.alex, `/requests/${code}`);
  expect(request.chain).toMatchObject([{ rule: "publish", project: "gamma", depth: 2 }]);
  alpha.srv.stop();
});

test("c3: the same event again, or a restart of the evaluation, makes nothing more", async () => {
  const { alpha, beta, gamma } = await trio();
  await setting(alpha, "chain_rules", [
    rule("archive", "group_release_published", "beta", RULE_TEXT),
  ]);
  await setting(beta, "chain_rules", [
    rule("publish", "request_done", "gamma", "Publish {request}"),
  ]);
  await released(alpha);
  releaseTagReport(dbOf(alpha), "web", TAG);
  // The report repeats, and the evaluation of the event runs again.
  expect(releaseTagReport(dbOf(alpha), "web", TAG).applied).toBe(false);
  write(dbOf(alpha), (c) =>
    immediate(c, (tx) => chainReleasePublishedTx(tx, "G1", "Fixed the archive.", 5)),
  );
  await passes([alpha, beta, gamma], 6);
  expect(n(alpha, "SELECT count(*) AS n FROM work_asks")).toBe(1);
  expect(n(alpha, "SELECT count(*) AS n FROM work_chain_lines")).toBe(1);
  expect((await inbox(beta)).length).toBe(1);

  const code = (await inbox(beta))[0]?.code ?? "";
  await done(beta, code, "Archived.");
  const id = read(dbOf(beta), (c) =>
    c.query<{ id: string }, [string]>("SELECT id FROM work_requests WHERE code=?1").get(code),
  )?.id;
  write(dbOf(beta), (c) => immediate(c, (tx) => askStateTx(tx, id ?? "", "done", 9)));
  await passes([alpha, beta, gamma], 6);
  expect(n(beta, "SELECT count(*) AS n FROM work_asks")).toBe(1);
  expect(n(beta, "SELECT count(*) AS n FROM work_chain_lines")).toBe(1);
  expect((await inbox(gamma)).length).toBe(1);
  expect(n(alpha, "SELECT count(*) AS n FROM work_chain_lines WHERE kind='done'")).toBe(1);
  alpha.srv.stop();
});

test("c4: a loop alpha -> beta -> alpha is cut at chain_depth_max and the card says so", async () => {
  const { alpha, beta, gamma } = await trio();
  for (const t of [alpha, beta]) await setting(t, "chain_depth_max", 2);
  await setting(alpha, "chain_rules", [
    rule("to-beta", "request_done", "beta", "Again: {request}"),
  ]);
  await setting(beta, "chain_rules", [
    rule("to-alpha", "request_done", "alpha", "Back: {request}"),
  ]);
  await ok(post(alpha, alpha.alex, "/requests", { chat: "#ops", title: "Start", code: "start" }));
  await done(alpha, "start", "Begun.");
  await passes([alpha, beta, gamma], 6);
  const inB = await inbox(beta);
  expect(inB.length).toBe(1);
  await done(beta, inB[0]?.code ?? "", "Went on.");
  await passes([alpha, beta, gamma], 6);
  const inA = await inbox(alpha);
  expect(inA.length).toBe(1);
  await done(alpha, inA[0]?.code ?? "", "Went on again.");
  await passes([alpha, beta, gamma], 6);

  // The last card says the chain stopped, and nothing more was sent.
  const last = await get(alpha, alpha.alex, `/requests/${inA[0]?.code}`);
  const entry = (last.chain as Json[])[0] as Json;
  expect(entry).toMatchObject({ rule: "to-beta", depth: 3, state: "stopped" });
  const why = ((entry.lines as Json[])[0]?.text ?? "") as string;
  expect(why).toContain("The chain stopped at the limit");
  expect(why).toContain("chain_depth_max 2");
  expect((await inbox(beta)).length).toBe(0);
  expect(n(beta, "SELECT count(*) AS n FROM work_requests")).toBe(1);
  expect(n(alpha, "SELECT count(*) AS n FROM work_requests")).toBe(2);
  alpha.srv.stop();
});

test("c5: no rules, or a rule for the other event, sends and writes nothing", async () => {
  const { alpha, beta, gamma } = await trio();
  // Alpha has a rule on Done only: its release sends nothing. Beta has none at all.
  await setting(alpha, "chain_rules", [rule("to-beta", "request_done", "beta", "Do {request}")]);
  await released(alpha);
  releaseTagReport(dbOf(alpha), "web", TAG);
  await ok(post(beta, beta.alex, "/requests", { chat: "#ops", title: "Own work", code: "own" }));
  await done(beta, "own", "Done alone.");
  await passes([alpha, beta, gamma], 6);
  for (const t of [alpha, beta, gamma]) {
    expect(n(t, "SELECT count(*) AS n FROM work_asks")).toBe(0);
    expect(n(t, "SELECT count(*) AS n FROM work_chain_lines")).toBe(0);
    expect(n(t, "SELECT count(*) AS n FROM work_ask_outbox")).toBe(0);
  }
  expect((await get(alpha, alpha.alex, "/request-groups/g1")).chain).toEqual([]);
  expect((await get(beta, beta.alex, "/requests/own")).chain).toEqual([]);
  alpha.srv.stop();
});
