/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outcome of a deploy in the journal: `deployed` closes the row, `failed`
// and `rolled_back` close it and open one urgent "Fix the deploy" Request (once
// while it is open), a repeat is a no-op, a worker without the claim is
// refused, and long logs are cut where the cut shows.

import { expect, test } from "bun:test";
import { read, write } from "../src/conn.ts";
import { StoreError } from "../src/error.ts";
import { ciBaseReport } from "../src/project/ci-base.ts";
import {
  DEPLOY_LOG_MAX,
  DEPLOY_STEP_LOG_MAX,
  type DeployReport,
  type DeployStep,
} from "../src/project/deploy-report.ts";
import {
  claimDeploy,
  type Deploy,
  type DeployFix,
  deploysDue,
  getDeploy,
  listDeploys,
  reportDeploy,
} from "../src/project/deploys.ts";
import { setClock } from "../src/project/index.ts";
import { setProjectSetting } from "../src/project/settings.ts";
import { requestTx } from "../src/project/work.ts";
import { lineIn, newBoard } from "./board-support.ts";

const ALL = "P1";
const WORKER = "worker-1";
const sha = (c: string) => c.repeat(40);
const START = 20_000_000;

const step = (s: DeployStep["step"], outcome: DeployStep["outcome"], log = ""): DeployStep => ({
  step: s,
  outcome,
  log,
});
const failedReport = (log = "boom: the service did not start"): DeployReport => ({
  outcome: "failed",
  steps: [step("migrations_check", "ok"), step("deploy", "failed", log)],
});
const rolledBackReport = (log = "liveness probe refused"): DeployReport => ({
  outcome: "rolled_back",
  steps: [
    step("deploy", "ok"),
    step("liveness_check", "failed", log),
    step("rollback", "ok", "restored"),
  ],
});

/** A project with repository `web`, a landing rule, and a clock the test moves. */
function world() {
  const b = newBoard();
  const clock = { t: START };
  setClock(b.db, () => clock.t);
  write(b.db, (c) => {
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    );
    c.run(
      "INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('OWN', 'owner', 'human', 'acc', 'owner', 1)",
    );
  });
  setProjectSetting(
    b.db,
    "deploy_rule",
    { deploy: [process.execPath, "-e", "0"], trigger: "landing" },
    "OWN",
  );
  let n = 700;
  /** A deploy of commit `head`, due and claimed by WORKER. */
  const running = (head: string): Deploy => {
    ciBaseReport(
      b.db,
      {
        repo: "web",
        branch: "main",
        state: "green",
        head_sha: sha(head),
        run_url: null,
        excerpt: null,
        first_red_sha: null,
        last_green_sha: null,
      },
      b.by(clock.t),
      { open: null, close: null },
    );
    const d = deploysDue(b.db)[0] as Deploy;
    claimDeploy(b.db, d.id, WORKER);
    return d;
  };
  const fix = (): DeployFix => {
    n += 1;
    return {
      by: b.by(clock.t),
      request: { id: `F${n}`, code: `fix${n}`, chat_id: ALL },
      post: lineIn(ALL, `L${n}`, `L${n}`, n),
    };
  };
  const request = (id: string) => read(b.db, (c) => requestTx(c, id));
  const closeRequest = (id: string) =>
    write(b.db, (c) => c.run("UPDATE work_requests SET state='cancelled' WHERE id=?1", [id]));
  const deliveries = () =>
    read(b.db, (c) => c.query<{ n: number }, []>("SELECT count(*) AS n FROM deliveries").get()?.n);
  return { b, clock, running, fix, request, closeRequest, deliveries };
}

test("c1: a deployed report closes the row with the commit and the times, and opens no Request", () => {
  const w = world();
  const d = w.running("a");
  w.clock.t += 5_000;
  const out = reportDeploy(
    w.b.db,
    d.id,
    WORKER,
    { outcome: "deployed", steps: [step("deploy", "ok", "done"), step("liveness_check", "ok")] },
    w.fix(),
  );
  expect(out.applied).toBe(true);
  expect(out.request).toBeNull();
  expect(out.deploy).toMatchObject({
    state: "deployed",
    commit_sha: sha("a"),
    started_at: START,
    finished_at: START + 5_000,
    reason: null,
    fix_request_id: null,
    claimed_by: WORKER,
  });
  expect(out.deploy.log).toContain("== deploy: ok\ndone");
  expect(read(w.b.db, (c) => c.query("SELECT id FROM work_requests").all())).toEqual([]);
});

test("c2: failed and rolled_back each open one urgent Request with the commit and the log", () => {
  const w = world();
  const d1 = w.running("a");
  const out1 = reportDeploy(w.b.db, d1.id, WORKER, failedReport(), w.fix());
  expect(out1.applied).toBe(true);
  expect(out1.deploy.state).toBe("failed");
  const r1 = out1.request;
  expect(r1).toMatchObject({ title: "Fix the deploy", priority: "urgent", state: "inbox" });
  expect(r1?.text).toContain(sha("a"));
  expect(r1?.text).toContain("boom: the service did not start");
  expect(out1.deploy.fix_request_id).toBe(r1?.id ?? "");
  expect(out1.deploy.reason).toContain("deploy");
  expect(w.request(r1?.id ?? "")).toMatchObject({ priority: "urgent" });
  // Nobody is notified by it.
  expect(w.deliveries()).toBe(0);

  // The first Request ends; a rolled back deploy of the next commit opens its own.
  w.closeRequest(r1?.id ?? "");
  const d2 = w.running("b");
  const out2 = reportDeploy(w.b.db, d2.id, WORKER, rolledBackReport(), w.fix());
  expect(out2.deploy.state).toBe("rolled_back");
  expect(out2.request).toMatchObject({ title: "Fix the deploy", priority: "urgent" });
  expect(out2.request?.text).toContain(sha("b"));
  expect(out2.request?.text).toContain("liveness probe refused");
  expect(out2.request?.text).toContain("was rolled back");
  expect(getDeploy(w.b.db, d2.id)?.fix_request_id).toBe(out2.request?.id ?? "");
});

test("c3: a second failure while the first fix Request is open is journaled and opens none", () => {
  const w = world();
  const first = reportDeploy(w.b.db, w.running("a").id, WORKER, failedReport(), w.fix());
  const second = reportDeploy(w.b.db, w.running("b").id, WORKER, rolledBackReport(), w.fix());
  expect(second.applied).toBe(true);
  expect(second.request).toBeNull();
  expect(second.deploy).toMatchObject({ state: "rolled_back", fix_request_id: null });
  expect(listDeploys(w.b.db)).toHaveLength(2);
  expect(read(w.b.db, (c) => c.query("SELECT id FROM work_requests").all())).toHaveLength(1);

  // After the Request is closed, a new failure opens a new one.
  w.closeRequest(first.request?.id ?? "");
  const third = reportDeploy(w.b.db, w.running("c").id, WORKER, failedReport("again"), w.fix());
  expect(third.request).not.toBeNull();
  expect(third.request?.id).not.toBe(first.request?.id);
  expect(third.request?.text).toContain(sha("c"));
  expect(third.deploy.fix_request_id).toBe(third.request?.id ?? "");
  expect(read(w.b.db, (c) => c.query("SELECT id FROM work_requests").all())).toHaveLength(2);
});

test("c4: a repeated report is a no-op, and a worker without the claim is refused", () => {
  const w = world();
  const d = w.running("a");
  const first = reportDeploy(w.b.db, d.id, WORKER, failedReport(), w.fix());
  w.clock.t += 9_000;
  // The repeat, even one that says something else, changes nothing and opens nothing.
  const again = reportDeploy(
    w.b.db,
    d.id,
    WORKER,
    { outcome: "deployed", steps: [step("deploy", "ok")] },
    w.fix(),
  );
  expect(again.applied).toBe(false);
  expect(again.deploy).toEqual(first.deploy);
  expect(again.request?.id).toBe(first.request?.id ?? "");
  expect(read(w.b.db, (c) => c.query("SELECT id FROM work_requests").all())).toHaveLength(1);

  // Another worker holds nothing: refused, and the row stays as it is.
  const e = w.running("b");
  const refuse = () => reportDeploy(w.b.db, e.id, "worker-2", failedReport(), w.fix());
  expect(refuse).toThrow(StoreError);
  try {
    refuse();
  } catch (err) {
    expect((err as StoreError).detail).toEqual({ kind: "forbidden" });
  }
  expect(getDeploy(w.b.db, e.id)).toMatchObject({ state: "running", finished_at: null });
  // A deploy nobody claimed is refused too, and an unknown one is not found.
  expect(() => reportDeploy(w.b.db, "nope", WORKER, failedReport(), null)).toThrow(StoreError);
});

test("c5: a log longer than its bound is cut, and the cut shows in the stored text", () => {
  const w = world();
  const d = w.running("a");
  const long = `${"x".repeat(DEPLOY_STEP_LOG_MAX + 500)}THE END`;
  const out = reportDeploy(w.b.db, d.id, WORKER, failedReport(long), w.fix());
  const stored = getDeploy(w.b.db, d.id)?.log ?? "";
  expect(stored).toBe(out.deploy.log);
  expect(stored).toContain("[log cut: the first");
  expect(stored.endsWith("THE END")).toBe(true);
  expect(Array.from(stored).length).toBeLessThanOrEqual(DEPLOY_LOG_MAX);
  expect(out.request?.text).toContain("[log cut: the first");
  expect(out.request?.text.endsWith("THE END")).toBe(true);

  // Many steps together are bound as a whole, too.
  const w2 = world();
  const d2 = w2.running("a");
  const steps = Array.from({ length: 6 }, (_, i) =>
    step("deploy", i === 5 ? "failed" : "ok", `${i}`.repeat(DEPLOY_STEP_LOG_MAX)),
  );
  const out2 = reportDeploy(w2.b.db, d2.id, WORKER, { outcome: "failed", steps }, w2.fix());
  expect(Array.from(out2.deploy.log).length).toBeLessThanOrEqual(DEPLOY_LOG_MAX);
  expect(out2.deploy.log).toContain("[log cut: the first");
  expect(Array.from(out2.request?.text ?? "").length).toBeLessThanOrEqual(16_000);
});

test("a report that is not shaped like one is refused", () => {
  const w = world();
  const d = w.running("a");
  const bad = { outcome: "failed", steps: [{ step: "launch", outcome: "ok", log: "" }] };
  expect(() => reportDeploy(w.b.db, d.id, WORKER, bad as unknown as DeployReport, null)).toThrow(
    StoreError,
  );
  expect(getDeploy(w.b.db, d.id)?.state).toBe("running");
});
