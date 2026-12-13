/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Agents section end to end, across the server and `hmu`, with fake ACP
// agents only (crates/hmu/tests/cli_agents_flow.rs and cli_agents_flow/
// upgrade.rs): a machine's old recipes, models file and routing file are
// brought into its catalog; a connection check answers; a model edited on
// the web changes the route of the next Run; a review waits, with the reason
// on the board, while only the builder's family is enabled, and goes to the
// other family once it is back; role files of the old worker are kept after
// the upgrade. The old `claude -p` and `codex exec` never run.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  catalog,
  edit,
  logged,
  named,
  oldRan,
  ROLES,
  stand,
  step,
  ticketOf,
} from "./agents-flow-support.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { ANY_OS, web } from "./worker-team-support.ts";

// Worker passes run many agents: minutes, not seconds.
setDefaultTimeout(420_000);

type Json = Record<string, unknown>;

const show = async (h: Harness, kind: string, code: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", kind, "show", code])) as Json;

function runOf(ticket: Json, purpose: string): Json {
  const r = [...((ticket.runs as Json[]) ?? [])]
    .reverse()
    .find((x) => x.purpose === purpose && x.state !== "failed");
  if (r === undefined) throw new Error(`no ${purpose} Run: ${JSON.stringify(ticket)}`);
  return r;
}

/** The first pass brings the recipes' tools as two ordinary ACP agents. */
async function migrated(h: Harness): Promise<void> {
  expect(await ok(h, ["worker", "run", "--once"])).toContain(
    "agent catalog: the 2 agents of this machine's recipes were brought",
  );
  const [, c] = await catalog(h);
  const claude = named(c, "claude-code");
  expect([claude.approval, claude.family]).toEqual(["approved", "anthropic"]);
  expect((claude.command as Json).program).toBe(join(h.dir, "bin", "claude-agent-acp"));
  expect(claude.fallback_model).toBe("claude-sonnet-5-5");
  const models = claude.models as Json[];
  expect(models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  expect(((models[0] as Json).price as Json).output_usd).toBe(25.0);
  const codex = named(c, "codex");
  expect([codex.approval, codex.family, codex.weekly_threshold]).toEqual([
    "approved",
    "openai",
    0.05,
  ]);
  expect(c.concurrency).toEqual({ total: 3, per_agent: { codex: 1 } });
  // Again: nothing is brought twice.
  expect(await ok(h, ["worker", "run", "--once"])).not.toContain("were brought");
  const routing = JSON.parse(
    readFileSync(join(h.configDir(), "worker/routing.json"), "utf8"),
  ) as Json;
  expect([typeof routing.codex, typeof routing.models]).toEqual(["string", "string"]);
}

/** A connection check asked on the web: the machine starts the adapter and the web shows its answer. */
async function checked(h: Harness): Promise<void> {
  const [path, c] = await catalog(h);
  const made = await web(h, "POST", `${path}/claude-code/checks`, {
    digest: named(c, "claude-code").digest,
  });
  expect(made.state).toBe("pending");
  let checks: Json = {};
  for (let i = 0; i < 10; i++) {
    await ok(h, ["worker", "run", "--once"]);
    checks = (((await catalog(h))[1].checks as Json)["claude-code"] as Json) ?? {};
    if ((checks.last as Json | undefined)?.state === "done") break;
  }
  const result = (checks.last as Json).result as Json;
  expect([result.answered, result.version]).toEqual([true, "9.9.9"]);
  expect((result.models as Json[]).map((m) => m.id)).toContain("claude-opus-5-5");
}

async function planned(h: Harness): Promise<Json> {
  await ok(h, ["-p", "shop", "request", "new", "#dev", "Deliver one file", "--code", "site"]);
  let draft: Json = {};
  for (let i = 0; i < 30; i++) {
    await step(h);
    draft = await show(h, "request", "site");
    if ((draft.shape as Json | undefined)?.status === "draft") break;
  }
  expect((draft.shape as Json).status).toBe("draft");
  return draft;
}

test("migrated agents are checked, routed by the catalog, and review crosses families", async () => {
  const h = await Harness.start();
  h.vars = { ...ANY_OS };
  await stand(h);
  await migrated(h);
  await checked(h);
  // A Request: its plan runs on the first agent at its fallback model.
  const draft = await planned(h);
  const board = await web(h, "GET", "/v1/projects/shop/board");
  const plan = ((board.requests as Json[])[0] as Json).route as Json;
  expect([plan.tool, plan.model]).toEqual(["claude-code", "claude-sonnet-5-5"]);
  // The owner moves the fallback to opus, and leaves only the builder's
  // family on: the build follows the edit, the review waits.
  await edit(h, "claude-code", (a) => {
    a.fallback_model = "claude-opus-5-5";
  });
  await edit(h, "codex", (a) => {
    a.enabled = false;
  });
  await ok(h, ["-p", "shop", "request", "move", "site", "building", "--if-rev", String(draft.rev)]);
  // Review eligibility is checked before a claim. The board carries the wait,
  // while the Ticket has no refused Run and therefore no refusal reason.
  const reviewWait = async () => {
    const current = await web(h, "GET", "/v1/projects/shop/board");
    const request = (current.requests as Json[]).find((r) => r.code === "site") as Json;
    expect(request).toBeDefined();
    const card = (request.tickets as Json[]).find((t) => t.name === "site#1") as Json;
    expect(card).toBeDefined();
    return card.limit_wait as Json | undefined;
  };
  let reason: unknown;
  for (let i = 0; i < 10 && reason === undefined; i++) {
    await step(h);
    reason = (await reviewWait())?.reason;
  }
  expect(reason).toContain("a different anthropic model can review after the 300s fallback delay");
  expect((await ticketOf(h)).wait_reason ?? null).toBeNull();
  const build = runOf(await show(h, "ticket", "site#1"), "build").route as Json;
  expect([build.tool, build.model, build.family]).toEqual([
    "claude-code",
    "claude-opus-5-5",
    "anthropic",
  ]);
  // The session got the edited model.
  const sets = logged(h).flatMap((l) => (l.set === undefined ? [] : [l.set]));
  expect(sets).toContainEqual(["model", "claude-opus-5-5"]);
  // The other family is back: the review goes to it.
  await edit(h, "codex", (a) => {
    a.enabled = true;
  });
  let shown: Json = {};
  for (let i = 0; i < 40; i++) {
    await step(h);
    shown = await show(h, "ticket", "site#1");
    if (["queue", "done"].includes(String(shown.state))) break;
  }
  const review = runOf(shown, "review");
  expect([(review.route as Json).tool, (review.route as Json).family]).toEqual(["codex", "openai"]);
  expect((((review.verdict as Json).criteria as Json[])[0] as Json).outcome).toBe("met");
  expect(await reviewWait()).toBeUndefined();
  expect((await ticketOf(h)).wait_reason ?? null).toBeNull();
  // Web edits stay through every pass; the old programs never ran.
  const [, c] = await catalog(h);
  expect(named(c, "claude-code").fallback_model).toBe("claude-opus-5-5");
  expect((c.agents as Json[]).length).toBe(2);
  expect(existsSync(oldRan(h))).toBe(false);
});

test("role files of the old worker are kept after the upgrade", async () => {
  // A machine upgraded from a worker of before the agent catalog: its
  // installed role files still carry the recipe's command and provider. The
  // next pass keeps every role, writes the files in the new shape, and the
  // roles work: a Request gets its plan.
  const h = await Harness.start();
  h.vars = { ...ANY_OS };
  await stand(h);
  await step(h);
  // The files as the old worker wrote them: with the recipe's agent.
  const installed = JSON.parse(
    readFileSync(join(h.configDir(), "worker/installed.json"), "utf8"),
  ) as Json[];
  expect(installed.length).toBe(ROLES.length);
  const files = installed.map((s) => {
    const r = s.role as Json;
    return [
      String(r.role),
      join(
        h.configDir(),
        "worker/roles",
        String((s.grant as Json).project),
        String(r.role),
        String(r.agent_id),
        String(r.device_id),
        `${r.recipe}.json`,
      ),
    ] as const;
  });
  for (const [role, file] of files) {
    const v = JSON.parse(readFileSync(file, "utf8")) as Json;
    expect(v.command).toBeUndefined();
    // The Queue never had an agent.
    if (role === "queue") continue;
    const [, , tool, model] = ROLES.find((r) => r[0] === role) ?? [];
    v.command = [join(h.dir, "bin/claude"), "-p"];
    v.provider = { tool, model };
    writeFileSync(file, JSON.stringify(v, null, 2));
  }
  // The upgraded worker: no role goes off, and no manual step is asked.
  const said = await ok(h, ["worker", "run", "--once"]);
  expect(said).not.toContain("unavailable");
  expect(said).not.toContain("differs from the recipe");
  for (const [, file] of files) {
    const v = JSON.parse(readFileSync(file, "utf8")) as Json;
    expect([file, v.command, v.provider]).toEqual([file, undefined, undefined]);
  }
  // The roles work: a Request is planned by the catalog's agent.
  await planned(h);
  expect(existsSync(oldRan(h))).toBe(false);
});
