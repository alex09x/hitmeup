/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Approval of a machine's agent commands, and its migration
// (hitmeup-server tests/worker_agents/approval.rs).

import { expect, test } from "bun:test";
import { sweepOnce } from "../src/ticks.ts";
import {
  ACP,
  agent,
  agentsPath,
  at,
  create,
  IMPORT,
  imported,
  machineOf,
  named,
  sessionOf,
} from "./catalog.ts";
import { expectError, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";

const APPROVE = (n: string) => `/v1/worker/agents/${n}/approve`;
const FOUND = "/v1/worker/agents/codex/found";
const MISSING = { answered: false, reason: "program_missing" };
const withOpenai = (a: Json): Json => ({ ...a, family: "openai" });

test("a changed command waits for the machine and other edits keep the approval", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 22);
  const machine = await sessionOf(s, m);
  // Commands brought by the migration are approved; again changes nothing.
  let c = await ok(call(s, "POST", IMPORT, machine, imported()));
  expect(c.rev).toBe(1);
  expect([named(c, "claude-code").approval, named(c, "codex").approval]).toEqual([
    "approved",
    "approved",
  ]);
  expect(c.concurrency).toEqual({ total: 2, per_agent: { codex: 1 } });
  expect(await ok(call(s, "POST", IMPORT, machine, imported()))).toEqual(c);
  // Anything but the command keeps the approval.
  const one = agentsPath(m, "/claude-code");
  const base = agent("claude-code", ACP, ["--verbose"]);
  const edit = {
    ...base,
    description: "Builds and fixes code.",
    enabled: false,
    models: [
      {
        id: "sonnet",
        enabled: true,
        description: "fast",
        price: { input_usd: 3.0, output_usd: 20.0 },
      },
    ],
  };
  c = await ok(call(s, "PUT", one, owner, at(c.rev, edit)));
  expect(named(c, "claude-code").approval).toBe("approved");
  const first = named(c, "claude-code").digest;
  c = await ok(
    call(s, "PATCH", agentsPath(m), owner, { if_rev: c.rev, order: ["codex", "claude-code"] }),
  );
  expect(named(c, "claude-code").approval).toBe("approved");
  // A changed command waits; an approval of an older digest is refused.
  c = await ok(
    call(s, "PUT", one, owner, at(c.rev, agent("claude-code", ACP, ["--verbose", "--debug"]))),
  );
  const a = named(c, "claude-code");
  expect(a.approval).toBe("awaiting");
  expect(a.digest).not.toBe(first);
  const second = a.digest;
  expect(named(c, "codex").approval).toBe("approved");
  expect(
    named(await ok(call(s, "GET", "/v1/worker/agents", machine)), "claude-code").approval,
  ).toBe("awaiting");
  await expectError(
    await call(s, "POST", APPROVE("claude-code"), machine, { digest: first }),
    409,
    "work.stale",
  );
  expect((await call(s, "POST", APPROVE("claude-code"), owner, { digest: second })).status).toBe(
    401,
  );
  expect((await call(s, "POST", APPROVE("nobody"), machine, { digest: second })).status).toBe(404);
  c = await ok(call(s, "POST", APPROVE("claude-code"), machine, { digest: second }));
  expect(named(c, "claude-code").approval).toBe("approved");
  // Back to the first command: that is a change again, it waits again.
  c = await ok(call(s, "PUT", one, owner, at(c.rev, agent("claude-code", ACP, ["--verbose"]))));
  expect(named(c, "claude-code").approval).toBe("awaiting");
  // A new agent from the web waits; a rename is a new command too.
  c = await create(s, m, owner, c.rev, agent("gemini", "/opt/bin/gemini", ["--acp"]));
  expect(named(c, "gemini").approval).toBe("awaiting");
  const renamed = withOpenai(agent("codex-acp", "/opt/bin/codex-acp", []));
  c = await ok(call(s, "PUT", agentsPath(m, "/codex"), owner, at(c.rev, renamed)));
  expect(named(c, "codex-acp").approval).toBe("awaiting");
  // A migration run again does not bring back what the web removed or renamed, nor undo web edits.
  c = await ok(call(s, "DELETE", `${one}?if_rev=${c.rev}`, owner));
  expect(await ok(call(s, "POST", IMPORT, machine, imported()))).toEqual(c);
  expect((c.agents as Json[]).map((x) => x.name)).toEqual(["codex-acp", "gemini"]);
});

test("a migration keeps what the web set first", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 23);
  const machine = await sessionOf(s, m);
  let c = await ok(
    call(s, "PATCH", agentsPath(m), owner, { if_rev: 0, concurrency: { total: 7 } }),
  );
  // The web already has codex with another command, and claude-code as is.
  c = await create(s, m, owner, c.rev, agent("codex", "/usr/bin/codex-acp", []));
  await create(s, m, owner, c.rev, agent("claude-code", ACP, ["--verbose"]));
  c = await ok(call(s, "POST", IMPORT, machine, imported()));
  expect((c.concurrency as Json).total).toBe(7);
  const codex = named(c, "codex");
  expect([(codex.command as Json).program, codex.approval]).toEqual([
    "/usr/bin/codex-acp",
    "awaiting",
  ]);
  expect(named(c, "claude-code").approval).toBe("approved");
  expect((c.agents as Json[]).length).toBe(2);
  const bad = { agents: [{ name: "x" }], concurrency: { total: 1 } };
  expect((await call(s, "POST", IMPORT, machine, bad)).status).toBe(400);
});

test("a migrated agent without its adapter shows not connected, with a reason", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 25);
  const machine = await sessionOf(s, m);
  const c = await ok(call(s, "POST", IMPORT, machine, imported()));
  const digest = named(c, "codex").digest;
  const body = { digest, result: MISSING };
  const k = await ok(call(s, "POST", FOUND, machine, body));
  expect([k.state, k.reason]).toEqual(["done", "The program is not on the machine."]);
  const view = await ok(call(s, "GET", agentsPath(m), owner));
  const checks = view.checks as Json;
  const last = (checks.codex as Json).last as Json;
  expect([last.result, last.id]).toEqual([MISSING, k.id]);
  expect(checks["claude-code"]).toBeUndefined();
  // The same again changes nothing; only the machine says it, only for the command the agent has now.
  expect(await ok(call(s, "POST", FOUND, machine, body))).toEqual(k);
  expect((await call(s, "POST", FOUND, owner, body)).status).toBe(401);
  await expectError(
    await call(s, "POST", FOUND, machine, { digest: "0".repeat(64), result: MISSING }),
    409,
    "work.stale",
  );
  expect((await call(s, "POST", "/v1/worker/agents/nobody/found", machine, body)).status).toBe(404);
  expect(
    (await call(s, "POST", FOUND, machine, { digest, result: { answered: false } })).status,
  ).toBe(400);
});

test("a missing adapter found later replaces only its placeholder command", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 26);
  const machine = await sessionOf(s, m);
  // codex-acp was not found on the machine: its bare name, said missing.
  const first = imported();
  (((first.agents as Json[])[1] as Json).command as Json).program = "codex-acp";
  first.effort_descriptions = { medium: "Ordinary.", high: "Subtle." };
  let c = await ok(call(s, "POST", IMPORT, machine, first));
  expect((c.effort_descriptions as Json).high).toBe("Subtle.");
  await ok(call(s, "POST", FOUND, machine, { digest: named(c, "codex").digest, result: MISSING }));
  // The web edits its description meanwhile, not its command.
  const one = agentsPath(m, "/codex");
  const edit = {
    ...withOpenai(agent("codex", "codex-acp", [])),
    description: "Edited on the web.",
  };
  c = await ok(call(s, "PUT", one, owner, at(c.rev, edit)));
  expect(named(c, "codex").approval).toBe("approved");
  // Installed now: the machine brings the adapter where it found it.
  const later: Json = { ...imported(), effort_descriptions: { high: "Other." } };
  c = await ok(call(s, "POST", IMPORT, machine, later));
  const codex = named(c, "codex");
  expect([(codex.command as Json).program, codex.approval, codex.description]).toEqual([
    "/opt/bin/codex-acp",
    "approved",
    "Edited on the web.",
  ]);
  expect((c.checks as Json).codex).toBeUndefined();
  expect((c.effort_descriptions as Json).high).toBe("Subtle.");
  expect(await ok(call(s, "POST", IMPORT, machine, later))).toEqual(c);
  // A command the web set is never replaced, even when it is missing and the owner allowed it.
  c = await ok(
    call(s, "PUT", one, owner, at(c.rev, withOpenai(agent("codex", "/web/codex-acp", [])))),
  );
  let cx = named(c, "codex");
  c = await ok(
    call(s, "POST", APPROVE("codex"), machine, { digest: cx.digest, command_rev: cx.command_rev }),
  );
  expect(named(c, "codex").approval).toBe("approved");
  await ok(call(s, "POST", FOUND, machine, { digest: named(c, "codex").digest, result: MISSING }));
  (((later.agents as Json[])[1] as Json).command as Json).program = "/opt/new/codex-acp";
  c = await ok(call(s, "POST", IMPORT, machine, later));
  expect((named(c, "codex").command as Json).program).toBe("/web/codex-acp");
  // Nor one the web set back to the migration's own command: the same digest at a later revision is the web's.
  c = await ok(
    call(s, "PUT", one, owner, at(c.rev, withOpenai(agent("codex", "/opt/bin/codex-acp", [])))),
  );
  cx = named(c, "codex");
  c = await ok(
    call(s, "POST", APPROVE("codex"), machine, { digest: cx.digest, command_rev: cx.command_rev }),
  );
  expect(named(c, "codex").approval).toBe("approved");
  await ok(call(s, "POST", FOUND, machine, { digest: named(c, "codex").digest, result: MISSING }));
  c = await ok(call(s, "POST", IMPORT, machine, later));
  expect((named(c, "codex").command as Json).program).toBe("/opt/bin/codex-acp");
});

test("a check that expires keeps a missing adapter missing", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 28);
  const machine = await sessionOf(s, m);
  const first = imported();
  (((first.agents as Json[])[1] as Json).command as Json).program = "codex-acp";
  let c = await ok(call(s, "POST", IMPORT, machine, first));
  const digest = named(c, "codex").digest;
  const k = await ok(call(s, "POST", FOUND, machine, { digest, result: MISSING }));
  // A ms later: checks are listed by created_at, then by id, and two ULIDs
  // of the same real ms are in random order (Rust's Ulid::new too).
  s.clock.advance(1);
  // The owner asks for a check; the machine is off and it expires.
  expect((await call(s, "POST", agentsPath(m, "/codex/checks"), owner, { digest })).status).toBe(
    201,
  );
  s.clock.advance(2 * 60_000 + 1);
  sweepOnce(s.state);
  const view = await ok(call(s, "GET", agentsPath(m), owner));
  const codex = (view.checks as Json).codex as Json;
  expect((codex.last as Json).state).toBe("expired");
  expect([(codex.found as Json).id, (codex.found as Json).result]).toEqual([k.id, MISSING]);
  // Still the placeholder said missing: the adapter found later takes its place.
  c = await ok(call(s, "POST", IMPORT, machine, imported()));
  expect([(named(c, "codex").command as Json).program, named(c, "codex").approval]).toEqual([
    "/opt/bin/codex-acp",
    "approved",
  ]);
});

test("an approval holds only for the command revision the machine saw", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 24);
  const machine = await sessionOf(s, m);
  let c = await ok(call(s, "POST", IMPORT, machine, imported()));
  const codex = named(c, "codex");
  expect(codex.command_rev).toBe(1);
  const [digest, seen] = [codex.digest, codex.command_rev];
  // Another edit keeps the command's revision.
  const one = agentsPath(m, "/codex");
  const edit = {
    ...withOpenai(agent("codex", "/opt/bin/codex-acp", [])),
    description: "Reviews code.",
  };
  c = await ok(call(s, "PUT", one, owner, at(c.rev, edit)));
  expect([named(c, "codex").command_rev, named(c, "codex").approval]).toEqual([1, "approved"]);
  // Changed and put back: the same digest, a newer revision, waiting.
  c = await ok(
    call(
      s,
      "PUT",
      one,
      owner,
      at(c.rev, { ...edit, command: { program: "/opt/bin/codex-acp", args: ["--debug"] } }),
    ),
  );
  c = await ok(call(s, "PUT", one, owner, at(c.rev, edit)));
  const now = named(c, "codex");
  expect([now.digest, now.approval, now.command_rev]).toEqual([digest, "awaiting", c.rev]);
  // What the owner allowed before the change does not count.
  await expectError(
    await call(s, "POST", APPROVE("codex"), machine, { digest, command_rev: seen }),
    409,
    "work.stale",
  );
  c = await ok(
    call(s, "POST", APPROVE("codex"), machine, { digest, command_rev: now.command_rev }),
  );
  expect(named(c, "codex").approval).toBe("approved");
});
