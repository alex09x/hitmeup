/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The lead Run around the agent: the model (the setting lead_model, else the
// strongest by the stronger-agent rule, always at the highest effort), the
// claim by the Coordinator's Runner, and the end call with each decision or a
// failure, sent to the lead Run's own route with no route record.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@hitmeup/client";
import { type Agent, commandDigest, lead } from "@hitmeup/proto";
import { Stop } from "../src/host-stop.ts";
import { choose, RefusedError } from "../src/route.ts";
import { chooseRun } from "../src/route-catalog.ts";
import { leadOf } from "../src/route-stronger.ts";
import type { Runner } from "../src/runner.ts";
import { RunnerConfig } from "../src/runner-config.ts";
import { leadPass, STANDALONE } from "../src/runner-lead-claim.ts";
import { catalogRouter } from "../src/runner-lead-route.ts";
import { settle } from "../src/runner-settle.ts";
import * as kept from "../src/runner-state.ts";
import { type Cached, saveCatalog } from "../src/worker-catalog.ts";
import { Policy, savePolicy } from "../src/worker-policy.ts";
import { within } from "../src/worker-scope.ts";
import { DECISIONS, LEAD_RUN, leadHandoff } from "./runner-lead-support.ts";

const price = (out: number) => ({ input_usd: out / 5, output_usd: out });

const catalogAgent = (name: string, family: string, position: number, big: number): Agent => ({
  name,
  command: { program: `${name}-acp`, args: [] },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position,
  models: [
    {
      id: `${name}-small`,
      enabled: true,
      description: "",
      aliases: [],
      gone: false,
      price: price(5),
    },
    {
      id: `${name}-big`,
      enabled: true,
      description: "",
      aliases: [`${name}-large`],
      gone: false,
      price: price(big),
    },
  ],
  efforts: ["low", "medium", "high"],
  fallback_model: `${name}-small`,
});

function machine(agents: Agent[]) {
  const config = mkdtempSync(join(tmpdir(), "hmu-lead-route-"));
  const c: Cached = {
    rev: 1,
    catalog: { agents, concurrency: { total: 4, per_agent: {} }, effort_descriptions: {} },
    awaiting: [],
    revs: {},
    unconnected: {},
  };
  saveCatalog(config, c);
  const p = Policy.parse({});
  for (const a of agents) p.trust.agents[a.name] = commandDigest(a.command, a.name);
  savePolicy(config, p);
  return { config, c };
}

const none = () => undefined;
const two = () =>
  machine([catalogAgent("alpha", "fam-a", 0, 15), catalogAgent("beta", "fam-b", 1, 40)]);

describe("the lead's model", () => {
  test("a lead hand-off asks for its model; another Run asks for none", () => {
    expect(leadOf(leadHandoff({ model: " beta-small " }))).toEqual({ model: "beta-small" });
    expect(leadOf(leadHandoff())).toEqual({ model: "" });
    expect(leadOf({ run: { purpose: "build" }, model: "x" })).toBeUndefined();
  });

  test("with lead_model empty, the strongest model of the catalog at the highest effort", async () => {
    const { config, c } = two();
    const ch = await chooseRun(config, c, "shape", leadHandoff(), none, Date.now());
    expect(ch.route).toMatchObject({ tool: "beta", model: "beta-big", effort: "high" });
    expect(ch.route?.why).toBe("lead: the most capable model at the highest effort");
    ch.release?.();
  });

  test("with lead_model set, that model at the highest effort, even when another is stronger", async () => {
    const { config, c } = two();
    const ch = await chooseRun(
      config,
      c,
      "shape",
      leadHandoff({ model: "alpha-small" }),
      none,
      Date.now(),
    );
    expect(ch.route).toMatchObject({ tool: "alpha", model: "alpha-small", effort: "high" });
    expect(ch.route?.why).toContain("lead_model");
    ch.release?.();
  });

  test("lead_model may name a model by its alias", async () => {
    const { config, c } = two();
    const h = leadHandoff({ model: "ALPHA-LARGE" });
    const ch = await chooseRun(config, c, "shape", h, none, Date.now());
    expect(ch.route).toMatchObject({ tool: "alpha", model: "alpha-big" });
    ch.release?.();
  });

  test("a lead_model no agent here has is a refusal, not a weaker choice", async () => {
    const { config, c } = two();
    const h = leadHandoff({ model: "gamma-huge" });
    const err = await chooseRun(config, c, "shape", h, none, Date.now()).catch((e) => e);
    expect(err).toBeInstanceOf(RefusedError);
    expect((err as RefusedError).refused.stronger).toBeUndefined();
    expect((err as RefusedError).refused.kept).toContain("the lead model gamma-huge");
  });
});

/** A Runner of the Coordinator with a fake client that records every call. */
function runner(answer: (path: string, body: unknown) => unknown) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const said: string[] = [];
  const state = mkdtempSync(join(tmpdir(), "hmu-lead-state-"));
  const r = {
    env: { configDir: state, hostname: "box-one" },
    own: {
      key: { project_id: "P1" },
      client: {
        call: async (_m: string, path: string, o: { body: Record<string, unknown> }) => {
          calls.push({ path, body: o.body });
          return answer(path, o.body);
        },
      },
    },
    stop: new Stop(false),
    project: "/v1/projects/P1",
    state,
    cfg: RunnerConfig.parse({
      agent_id: "A1",
      repos: { bakery: { url: "/tmp/bakery.git", base: "main" } },
    }),
    say: (t: string) => said.push(t),
    endsAfter: () => {},
    take: async () => "ran" as const,
  } as unknown as Runner;
  return { r, calls, said, state };
}

describe("the end of a lead Run", () => {
  const ended = (path: string) =>
    path.endsWith("/end")
      ? {
          run: { id: LEAD_RUN, state: "ended", round: 1 },
          ticket: { name: "web#3", state: "ready", waits: null, rev: 9 },
          created: [],
          lead: null,
        }
      : {};

  for (const [kind, d] of Object.entries(DECISIONS)) {
    test(`a ${kind} goes to the lead Run's end with the fence and the key, and no route`, async () => {
      const { r, calls, said } = runner(ended);
      const k: kept.Kept = {
        handoff: leadHandoff(),
        end_key: "k".repeat(32),
        end: { decision: d, report: "Read the history." },
        push_refusals: 0,
        last_push_refusal: null,
      };
      kept.keep(r.state, k);
      await settle(r, k);
      expect(calls).toHaveLength(1);
      const [call] = calls;
      expect(call?.path).toBe(`/v1/projects/P1/lead-runs/${LEAD_RUN}/end`);
      expect(call?.body).toEqual({
        decision: d,
        report: "Read the history.",
        fence: 7,
        key: "k".repeat(32),
      });
      // The body is what the server reads strictly.
      expect(lead.EndBody.safeParse(call?.body).success).toBe(true);
      expect(said.at(-1)).toBe(`run ${LEAD_RUN} of web#3: ended; the Ticket is in ready`);
      expect(kept.all(r.state)).toEqual([]);
    });
  }

  test("a refused result ends the Run as failed with the refusal", async () => {
    const { r, calls, said } = runner(ended);
    const k: kept.Kept = {
      handoff: leadHandoff(),
      end_key: "e".repeat(32),
      end: { failed: "Lead decision contains an unknown field." },
      push_refusals: 0,
      last_push_refusal: null,
    };
    await settle(r, k);
    expect(calls[0]?.body).toEqual({
      failed: "Lead decision contains an unknown field.",
      fence: 7,
      key: "e".repeat(32),
    });
    expect(lead.EndBody.safeParse(calls[0]?.body).success).toBe(true);
    expect(said.at(-1)).toContain("failed (Lead decision contains an unknown field.)");
  });
});

describe("the claim of a lead Run", () => {
  /** `leadPass` as a worker's Coordinator role, whose router chooses among the catalog. */
  const asWorker = (r: Runner, replayOnly = false) =>
    within(
      {
        agentId: "A1",
        policy: join(r.state, "policy.toml"),
        state: r.state,
        router: {
          choose: async () => ({ argv: [], acp: true }),
          blocked: async () => undefined,
        },
      },
      () => leadPass(r, replayOnly, false),
    );

  test("the Coordinator's Runner claims with a kept key; nothing waiting spends it", async () => {
    const { r, calls, state } = runner(() => ({ run: null }));
    expect(await asWorker(r)).toBeUndefined();
    expect(calls[0]?.path).toBe("/v1/projects/P1/lead-runs/claim");
    expect(typeof calls[0]?.body.key).toBe("string");
    expect(calls[0]?.body.machine).toBe("box-one");
    expect(existsSync(join(state, kept.LEAD_ASKING))).toBe(false);
  });

  test("a claim that gets a Run is taken", async () => {
    const { r } = runner(() => leadHandoff());
    expect(await asWorker(r)).toBe("ran");
  });

  test("a drain asks only to replay a claim already made", async () => {
    const { r, calls } = runner(() => ({ run: null }));
    expect(await asWorker(r, true)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  test("a Coordinator started by hand on a machine with a catalog claims lead Runs", async () => {
    const { r, calls, said } = runner(() => leadHandoff({ model: "alpha-small" }));
    (r.env as { configDir: string }).configDir = two().config;
    expect(await leadPass(r, false, false)).toBe("ran");
    expect(calls[0]?.path).toBe("/v1/projects/P1/lead-runs/claim");
    expect(said).toEqual([]);
  });

  test("outside a worker, a lead Run's model is lead_model, else the strongest, from the catalog", async () => {
    const { config } = two();
    const env = { configDir: config, var: none, out: () => {} };
    const set = await choose(
      [],
      leadHandoff({ model: "alpha-small" }),
      Date.now(),
      catalogRouter(env),
    );
    expect(set.route).toMatchObject({ tool: "alpha", model: "alpha-small", effort: "high" });
    set.release?.();
    const strongest = await choose(["own-agent"], leadHandoff(), Date.now(), catalogRouter(env));
    expect(strongest.route).toMatchObject({ tool: "beta", model: "beta-big", effort: "high" });
    expect(strongest.argv).not.toContain("own-agent");
    strongest.release?.();
    // A catalog that went away is a refusal, never the Runner's own command.
    const gone = { ...env, configDir: mkdtempSync(join(tmpdir(), "hmu-lead-nocat-")) };
    const err = await choose(["own-agent"], leadHandoff(), Date.now(), catalogRouter(gone)).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(RefusedError);
    expect((err as RefusedError).refused.kept).toBe(STANDALONE);
  });

  test("a Runner started by hand without a catalog takes no lead Run: it could not use lead_model or the strongest model", async () => {
    const { r, calls, said } = runner(() => leadHandoff({ model: "alpha-small" }));
    expect(await leadPass(r, false, false)).toBeUndefined();
    expect(await leadPass(r, false, false)).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(said).toEqual([`no lead Run taken: ${STANDALONE}`]);
  });

  test("a runner without the coordinator role is told once and takes nothing", async () => {
    const forbidden = ClientError.fromServer({
      code: "scope.forbidden",
      message: "Not allowed.",
      hint: null,
      retryable: false,
      refetch: false,
      retry_after_s: null,
      docs: null,
      status: 403,
    });
    const { r, said } = runner(() => {
      throw forbidden;
    });
    expect(await asWorker(r)).toBeUndefined();
    expect(await asWorker(r)).toBeUndefined();
    expect(said.filter((s) => s.startsWith("no lead Run taken"))).toHaveLength(1);
  });
});
