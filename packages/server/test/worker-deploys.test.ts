/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The deploy routes over HTTP, driven through the typed client methods: a
// machine lists the deploys due by the project's `landing` rule, claims one and
// reports; the journal shows the row to a member. A claim at red CI is refused
// and journaled; a failed report leaves one "Fix the deploy" Request; a caller
// that is not the project's worker cannot list, claim or report, and a person
// outside the project cannot read the journal.

import { afterEach, expect, test } from "bun:test";
import { Client, ClientError, deploys } from "@hitmeup/client";
import { get, send } from "./board.ts";
import { machineOf, sessionOf } from "./catalog.ts";
import { ready } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, login, ok, team } from "./team.ts";

const CI = "/v1/worker/projects/shop/repos/web/ci/base";
const sha = (c: string) => c.repeat(40);
const RULE = { deploy: [process.execPath, "-e", "0"], trigger: "landing" };
const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

async function stand() {
  const t = await team();
  await ready(t);
  await ok(send(t, "PUT", t.alex, "/repos/web/link", { github: "https://github.com/Acme/Shop" }));
  await ok(call(t.srv, "PUT", "/v1/projects/shop/settings/deploy_rule", t.alex, { value: RULE }));
  const machine = await sessionOf(t.srv, await machineOf(t.srv, t.alex, 71));
  // The app answers on loopback so the typed client is the caller.
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const u = new URL(req.url);
      const body = req.method === "GET" ? undefined : await req.text();
      return t.srv.send(`${u.pathname}${u.search}`, {
        method: req.method,
        headers: req.headers,
        ...(body === undefined ? {} : { body }),
      });
    },
  });
  stops.push(() => server.stop(true));
  const base = new Client(`http://127.0.0.1:${server.port}`);
  const as = (token: string) => base.withToken(token);
  const ci = (head: string, state: "green" | "red") =>
    ok(
      call(t.srv, "POST", CI, machine, {
        branch: "main",
        state,
        head_sha: head,
        ...(state === "red"
          ? { run_url: "https://github.com/acme/shop/actions/runs/9", excerpt: "FAIL: expected 1" }
          : {}),
      }),
    );
  const fixes = async () =>
    ((await get(t, t.alex, "/requests")).items as Json[]).filter(
      (r) => r.title === "Fix the deploy",
    );
  const step = (
    s: deploys.DeployStep["step"],
    outcome: deploys.DeployStep["outcome"],
    log = "",
  ) => ({
    step: s,
    outcome,
    log,
  });
  return { t, machine, client: as(machine), as, ci, fixes, step };
}

test("c1: a landing rule: list, claim and report, and the journal shows the finished row", async () => {
  const s = await stand();
  expect(await deploys.deployJobs(s.client)).toEqual([]);
  await s.ci(sha("a"), "green");
  const [job, ...more] = await deploys.deployJobs(s.client);
  expect(more).toEqual([]);
  expect(job).toMatchObject({
    project: "shop",
    repo: "web",
    commit_sha: sha("a"),
    trigger_kind: "landing",
    state: "waiting",
    rule: RULE,
    quiet: { threshold: 0, limit_s: 600, hold_last_s: 0 },
  });
  // The same row again, not a second deploy.
  expect((await deploys.deployJobs(s.client)).map((j) => j.id)).toEqual([String(job?.id)]);
  const id = String(job?.id);
  const claim = await deploys.claimDeploy(s.client, "shop", id);
  expect(claim).toMatchObject({ applied: true, refused: false, reason: null });
  expect(claim.deploy.state).toBe("running");
  expect(JSON.stringify(claim.rule)).toBe(JSON.stringify(job?.rule));
  expect(await deploys.deployJobs(s.client)).toEqual([]);
  const done = await deploys.reportDeploy(s.client, "shop", id, {
    outcome: "deployed",
    steps: [s.step("deploy", "ok", "done"), s.step("liveness_check", "ok")],
  });
  expect(done).toMatchObject({ applied: true, request: null });
  const [row, ...rest] = await deploys.deployJournal(s.as(s.t.alex), "shop");
  expect(rest).toEqual([]);
  expect(row).toMatchObject({
    id,
    commit_sha: sha("a"),
    state: "deployed",
    reason: null,
    fix_request_id: null,
  });
  expect(row?.log).toContain("== deploy: ok\ndone");
  expect(row?.started_at).toBeGreaterThan(0);
  expect(row?.finished_at).toBeGreaterThanOrEqual(row?.started_at ?? Number.POSITIVE_INFINITY);
  // A repeated report changes nothing; the commit just deployed is not due again.
  const again = await deploys.reportDeploy(s.client, "shop", id, { outcome: "failed", steps: [] });
  expect(again.applied).toBe(false);
  expect(again.deploy.state).toBe("deployed");
  expect(await deploys.deployJobs(s.client)).toEqual([]);
  expect(await s.fixes()).toEqual([]);
});

test("c2: a claim at red CI is refused over HTTP and the journal lists the refused row with its reason", async () => {
  const s = await stand();
  await s.ci(sha("a"), "green");
  const [job] = await deploys.deployJobs(s.client);
  await s.ci(sha("a"), "red");
  const claim = await deploys.claimDeploy(s.client, "shop", String(job?.id));
  expect(claim).toMatchObject({ applied: false, refused: true });
  expect(claim.reason).toContain("CI is red");
  expect(claim.rule).toBeUndefined();
  const [row, ...rest] = await deploys.deployJournal(s.as(s.t.bob), "shop");
  expect(rest).toEqual([]);
  expect(row).toMatchObject({ id: job?.id, state: "refused", commit_sha: sha("a") });
  expect(row?.reason).toBe(claim.reason);
  expect(row?.finished_at).not.toBeNull();
  // Nothing is left to run, and the refusal is not an error of the report route.
  expect(await deploys.deployJobs(s.client)).toEqual([]);
});

test("c3: a failed report leaves one 'Fix the deploy' Request; a second failure opens none", async () => {
  const s = await stand();
  await s.ci(sha("a"), "green");
  const [job] = await deploys.deployJobs(s.client);
  await deploys.claimDeploy(s.client, "shop", String(job?.id));
  const out = await deploys.reportDeploy(s.client, "shop", String(job?.id), {
    outcome: "failed",
    steps: [s.step("migrations_check", "ok"), s.step("deploy", "failed", "boom: no service")],
  });
  expect(out.applied).toBe(true);
  expect(out.request).toMatchObject({ state: "inbox" });
  expect(out.deploy).toMatchObject({ state: "failed", fix_request_id: out.request?.id });
  const [fix, ...rest] = await s.fixes();
  expect(rest).toEqual([]);
  expect(fix).toMatchObject({ id: out.request?.id, priority: "urgent", state: "inbox" });
  const full = await get(s.t, s.t.alex, `/requests/${String(fix?.code)}`);
  expect(String(full.text)).toContain(sha("a"));
  expect(String(full.text)).toContain("boom: no service");
  // A newer commit fails too while the Request is open: journaled, no second Request.
  await s.ci(sha("b"), "green");
  const [next] = await deploys.deployJobs(s.client);
  expect(next?.commit_sha).toBe(sha("b"));
  await deploys.claimDeploy(s.client, "shop", String(next?.id));
  const second = await deploys.reportDeploy(s.client, "shop", String(next?.id), {
    outcome: "rolled_back",
    steps: [s.step("deploy", "failed", "x"), s.step("rollback", "ok")],
  });
  expect(second).toMatchObject({ applied: true, request: null });
  expect(second.deploy).toMatchObject({ state: "rolled_back", fix_request_id: null });
  expect(await s.fixes()).toHaveLength(1);
  expect((await deploys.deployJournal(s.client.withToken(s.t.alex), "shop", 1)).length).toBe(1);
});

test("c4: a caller that is not the project's worker cannot list, claim or report; a non-member cannot read the journal", async () => {
  const s = await stand();
  await s.ci(sha("a"), "green");
  const [job] = await deploys.deployJobs(s.client);
  const id = String(job?.id);
  await deploys.claimDeploy(s.client, "shop", id);
  const path = `/v1/worker/projects/shop/deploys/${id}`;
  const rep = { outcome: "failed", steps: [] };

  // A person's token is not a machine session.
  expect(await Promise.resolve(deploys.deployJobs(s.as(s.t.alex))).catch((e) => e)).toBeInstanceOf(
    ClientError,
  );
  await expectError(
    await call(s.t.srv, "POST", `${path}/claim`, s.t.alex, {}),
    401,
    "auth.invalid",
  );
  await expectError(
    await call(s.t.srv, "POST", `${path}/report`, s.t.alex, rep),
    401,
    "auth.invalid",
  );

  // A machine of a member who does not administer the project sees nothing and may touch nothing.
  const bobs = await sessionOf(s.t.srv, await machineOf(s.t.srv, s.t.bob, 72));
  expect(await deploys.deployJobs(s.as(bobs))).toEqual([]);
  await expectError(
    await call(s.t.srv, "POST", `${path}/claim`, bobs, {}),
    404,
    "address.not_found",
  );
  await expectError(
    await call(s.t.srv, "POST", `${path}/report`, bobs, rep),
    404,
    "address.not_found",
  );

  // Another machine of the admin's account does not hold the claim.
  const other = await sessionOf(s.t.srv, await machineOf(s.t.srv, s.t.alex, 73));
  await expectError(
    await call(s.t.srv, "POST", `${path}/report`, other, rep),
    403,
    "scope.forbidden",
  );
  expect((await deploys.deployJournal(s.client.withToken(s.t.alex), "shop"))[0]?.state).toBe(
    "running",
  );

  // The journal is for members only.
  const [eve] = login(s.t.srv, "eve");
  const denied = await call(s.t.srv, "GET", "/v1/projects/shop/deploys", eve);
  expect(denied.ok).toBe(false);
  expect(await deploys.deployJournal(s.as(s.t.dave), "shop")).toHaveLength(1);
  await expect(deploys.deployJournal(s.as(eve), "shop")).rejects.toBeInstanceOf(ClientError);
});
