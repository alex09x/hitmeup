/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run whose agent offers no such model is not failed: it is made again with
// another model of the agent; with none left the choice waits for an agent.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { chooseRun } from "../src/route-catalog.ts";
import { forgetNotOffered } from "../src/route-gone.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Job } from "../src/runner-job.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";
import { handoffOf } from "./runner-end-kinds-support.ts";
import {
  endsOf,
  keptOf,
  killAll,
  machine as plan,
  starts,
  worker,
} from "./runner-plan-recover-support.ts";

afterEach(() => {
  forgetNotOffered();
  killAll();
});

const never = new Promise<string>(() => {});
const fixture = join(import.meta.dir, "fixtures/fixture-acp.ts");

const agent = (ids: string[], name = "claude"): Agent => ({
  name,
  command: { program: "claude-agent-acp", args: [] },
  protocol: "acp",
  family: "anthropic",
  description: "claude agent",
  enabled: true,
  position: 0,
  models: ids.map((id) => ({ id, enabled: true, description: "", aliases: [], gone: false })),
  efforts: ["low", "medium", "high"],
  fallback_model: ids[0] ?? "",
});

function machine(ids: string[], others: string[] = []) {
  const config = mkdtempSync(join(tmpdir(), "hmu-not-offered-"));
  const a = agent(ids);
  const more = others.length > 0 ? [{ ...agent(others, "codex"), position: 1 }] : [];
  const c: Cached = {
    rev: 3,
    catalog: {
      agents: [a, ...more],
      concurrency: { total: 4, per_agent: {} },
      effort_descriptions: {},
    },
    awaiting: [],
    revs: {},
    unconnected: {},
  };
  saveCatalog(config, c);
  const p = Policy.parse({});
  for (const x of [a, ...more]) p.trust.agents[x.name] = commandDigest(x.command, x.name);
  savePolicy(config, p);
  return { config, c };
}

/** Run the fixture agent asking for `model`; its Job and a kept record of the Run. */
async function ask(model: string, configured?: string) {
  const dir = mkdtempSync(join(tmpdir(), "hmu-not-offered-job-"));
  const cfg = parseRunnerConfig(
    "p",
    JSON.stringify({
      agent_id: "A",
      command: ["unused"],
      protocol: "acp",
      git_env: ["PATH"],
      session_options: configured ? { model: configured } : {},
    }),
    "A",
    true,
  );
  const state = join(dir, "state");
  const job = new Job({
    cfg,
    state,
    addr: "shop/builder",
    handoff: { run: { id: "R1" }, repo: { name: "web" } },
    argv: [process.execPath, fixture],
    managed: true,
    catalog: true,
    want: { model: [model] },
    cancel: never,
  });
  await job.agent([process.execPath, fixture], await job.fresh("tree"), "do it", 20_000, []);
  return { job };
}

/** A shape hand-off of Run `id`: the Runner takes it as its worker does. */
const shapeOf = (id: string) => ({
  ...handoffOf(id, "shape", []),
  request: { id: "R1", name: "web", code: "web", title: "Site", text: "a site" },
});

/**
 * A worker whose choice is the real catalog choice (`ids` of agent claude) and whose
 * agent program is the fixture ACP agent: it appends the model it was given to `starts`.
 */
function runnerOf(ids: string[]) {
  const m = plan();
  const { config, c } = machine(ids, ["other-model"]);
  const script = join(m.dir, "work.sh");
  writeFileSync(
    script,
    `echo started >> '${m.dir}/starts'\nprintf '%s' '{"kind":"questions","questions":[{"text":"Which page?","options":["A","B"],"recommended":1}]}' > "$HMU_SHAPE_RESULT"\n`,
  );
  writeFileSync(
    m.bin,
    `#!/bin/sh\nFIXTURE_ACP_DO='sh ${script}' exec '${process.execPath}' '${fixture}' "$@"\n`,
    { mode: 0o755 },
  );
  const models: string[] = [];
  const agents: (string | undefined)[] = [];
  const w = worker(m, async (h) => {
    const ch = await chooseRun(config, c, "build", h, () => undefined, Date.now());
    models.push(ch.route?.model ?? "");
    agents.push(ch.agent);
    return { ...ch, argv: [m.bin], acp: true };
  });
  return { m, w, models, agents };
}

test("c3: a model the agent does not offer starts the Run again with another model of that agent, with no failed end", async () => {
  const { m, w, models, agents } = runnerOf(["no-such-model", "sonnet"]);
  // The first start: the agent refuses the model. No end is sent, the record begins again.
  expect(await w.as(() => w.r.take(shapeOf("S1"), performance.now(), () => {}))).toBe("ran");
  expect(models).toEqual(["no-such-model"]);
  expect(endsOf(m)).toEqual([]);
  expect(starts(m)).toEqual([]);
  expect(keptOf(m)?.restart).toBe(true);
  forgetNotOffered(); // a replacement worker has no in-memory pins
  // The next pass makes the Run again: the same agent, its other model, and its agent starts.
  await w.as(() => w.r.pass());
  expect(models).toEqual(["no-such-model", "sonnet"]);
  expect(starts(m)).toEqual(["started"]);
  const ends = endsOf(m);
  expect(ends).toHaveLength(1);
  expect((ends[0]?.[1].route as { model: string }).model).toBe("sonnet");
  expect(ends[0]?.[0]).toBe("/v1/projects/P1/shape-runs/S1/end");
  expect(ends[0]?.[1].failed).toBeUndefined();
  expect(JSON.stringify(ends[0]?.[1].shape)).toContain("Which page?");
  expect(agents).toEqual(["claude", "claude"]);
  w.close();
});

test("c4: with no other model left the Run ends as Waiting for an agent, not as a failure", async () => {
  const { m, w, models } = runnerOf(["no-such-model"]);
  expect(await w.as(() => w.r.take(shapeOf("S2"), performance.now(), () => {}))).toBe("ran");
  expect(models).toEqual(["no-such-model"]);
  expect(keptOf(m)?.restart).toBe(true);
  await w.as(() => w.r.pass());
  // The choice found no model left: the Run ends with the waiting text, and no agent started.
  expect(starts(m)).toEqual([]);
  const ends = endsOf(m);
  expect(ends).toHaveLength(1);
  expect(String(ends[0]?.[1].failed)).toStartWith("Waiting for an agent: ");
  expect(String(ends[0]?.[1].failed)).toContain("no model switched on");
  w.close();
});

test("a refusal of a role option does not blacklist the routed model", async () => {
  const { job } = await ask("sonnet", "not-a-role-model");
  expect(job.notOffered).toBeUndefined();
});

test("an agent that offers the model starts the Run with no repeat", async () => {
  const { job } = await ask("sonnet");
  expect(job.notOffered).toBeUndefined();
});
