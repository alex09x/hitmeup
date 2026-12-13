/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The choice of a Run's agent among the machine's catalog: Jev's answer, the
// fallback without it, the family rule of a review, the weekly threshold,
// the seats; and the catalog, the approvals and the machine's limits.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, commandDigest } from "@hitmeup/proto";
import { RefusedError } from "../src/route.ts";
import { catalogBlocked, chooseRun, workText } from "../src/route-catalog.ts";
import { readAnswers } from "../src/route-jev.ts";
import { addLimits } from "../src/route-limits.ts";
import { save as saveWeek } from "../src/route-quota.ts";
import { softOptions } from "../src/runner-job.ts";
import { type Cached, parseCatalog, saveCatalog, stale } from "../src/worker-catalog.ts";
import { runningOf, takeSeat } from "../src/worker-lanes-util.ts";
import { allowRepo, gitNamespace, Policy, report, savePolicy } from "../src/worker-policy.ts";
import { persist } from "../src/worker-state.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-route-"));

const agent = (
  name: string,
  family: string,
  position: number,
  more: Partial<Agent> = {},
): Agent => ({
  name,
  command: { program: name === "claude" ? "claude-agent-acp" : "codex-acp", args: [] },
  protocol: "acp",
  family,
  description: `${name} agent`,
  enabled: true,
  position,
  models: [
    { id: `${name}-small`, enabled: true, description: "", aliases: [], gone: false },
    { id: `${name}-big`, enabled: true, description: "the big one", aliases: [], gone: false },
  ],
  efforts: ["low", "medium", "high"],
  fallback_model: `${name}-small`,
  ...more,
});

function machine(agents: Agent[], extra: Record<string, unknown> = {}) {
  const config = tmp();
  const c: Cached = {
    rev: 3,
    catalog: { agents, concurrency: { total: 4, per_agent: {} }, effort_descriptions: {} },
    awaiting: [],
    revs: {},
    unconnected: {},
  };
  saveCatalog(config, c);
  const p = Policy.parse({});
  for (const a of agents) p.trust.agents[a.name] = commandDigest(a.command, a.name);
  savePolicy(config, p);
  if (Object.keys(extra).length > 0) persist(config, "routing.json", JSON.stringify(extra));
  return { config, c };
}

const ticket = {
  run: { purpose: "build" },
  ticket: { title: "Fix it", text: "the bug", criteria: [{ text: "it works" }] },
};
const none = () => undefined;

describe("the choice without Jev", () => {
  test("the first candidate in order, its fallback model, effort medium, and why", async () => {
    const { config, c } = machine([agent("claude", "anthropic", 0), agent("codex", "openai", 1)]);
    const ch = await chooseRun(config, c, "build", ticket, none, Date.now());
    expect(ch.argv).toEqual(["claude-agent-acp"]);
    expect(ch.route).toMatchObject({
      tool: "claude",
      family: "anthropic",
      model: "claude-small",
      effort: "medium",
      source: "default",
    });
    expect(ch.route?.why).toBe("Jev did not answer: no TypeSafe key");
    expect(ch.route?.sent_to).toBeUndefined();
    expect(runningOf(config, "claude")).toBe(1);
    ch.release?.();
    expect(runningOf(config, "claude")).toBe(0);
  });

  test("a review goes to another family than the build, and a blank family refuses", async () => {
    const { config, c } = machine([agent("claude", "anthropic", 0), agent("codex", "openai", 1)]);
    const review = { ...ticket, run: { purpose: "review" }, candidate: { family: "Anthropic" } };
    const ch = await chooseRun(config, c, "review", review, none, Date.now());
    expect(ch.route?.tool).toBe("codex");
    ch.release?.();
    expect(
      chooseRun(config, c, "review", { ...review, candidate: {} }, none, Date.now()),
    ).rejects.toThrow("family of the build is missing");
    const solo = machine([agent("claude", "anthropic", 0)]);
    expect(chooseRun(solo.config, solo.c, "review", review, none, Date.now())).rejects.toThrow(
      "of a family other than Anthropic",
    );
  });

  test("a catalog agent's Run takes the role's mode only if it offers it", async () => {
    // The stand's codex-reviews role had the mode of Codex; its review ran claude-code.
    const { config, c } = machine([agent("claude", "anthropic", 0), agent("codex", "openai", 1)]);
    const review = { ...ticket, run: { purpose: "review" }, candidate: { family: "openai" } };
    const ch = await chooseRun(config, c, "review", review, none, Date.now());
    expect([ch.agent, ch.route?.family]).toEqual(["claude", "anthropic"]);
    ch.release?.();
    // The mode is set when the agent offers it and left to the agent otherwise (it does not fail
    // the Run); a role's own command (no catalog) must have the mode it names.
    expect(softOptions(ch.agent !== undefined)).toEqual(["mode"]);
    expect(softOptions(false)).toEqual([]);
  });

  test("an agent under its weekly threshold is passed by; when all are, the reset is said", async () => {
    const { config, c } = machine([
      agent("claude", "anthropic", 0, { weekly_threshold: 0.2 }),
      agent("codex", "openai", 1),
    ]);
    const now = Date.now();
    saveWeek(config, "claude", {
      weekly_left: 0.1,
      resets_at: Math.floor(now / 1000) + 3600,
      at: now,
    });
    const ch = await chooseRun(config, c, "build", ticket, none, now);
    expect(ch.route?.tool).toBe("codex");
    ch.release?.();
    saveWeek(config, "codex", { weekly_left: 0.01, resets_at: null, at: now + 1 });
    try {
      await chooseRun(config, c, "build", ticket, none, now);
      throw new Error("chosen");
    } catch (e) {
      expect(e).toBeInstanceOf(RefusedError);
      expect((e as RefusedError).refused.kept).toMatch(
        /^the claude weekly limit has 10 % left until \d{4}-\d\d-\d\d \d\d:\d\d UTC, under the floor of 20 %$/,
      );
    }
    expect(catalogBlocked(config, c, now)).toContain("no work is taken");
  });

  test("an agent at its limit of parallel Runs takes no seat", async () => {
    const { config, c } = machine([agent("claude", "anthropic", 0)]);
    c.catalog.concurrency.per_agent.claude = 1;
    saveCatalog(config, c);
    const release = takeSeat(config, "claude", 1, 4);
    expect(chooseRun(config, c, "build", ticket, none, Date.now())).rejects.toThrow(
      "as many Runs as the limits allow",
    );
    release?.();
  });

  test("an agent whose command is not allowed here is never a candidate", async () => {
    const { config, c } = machine([agent("claude", "anthropic", 0)]);
    savePolicy(config, Policy.parse({}));
    expect(chooseRun(config, c, "build", ticket, none, Date.now())).rejects.toThrow(
      "not approved on this machine",
    );
  });
});

describe("Jev", () => {
  let asked: unknown;
  const jev = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      asked = await req.json();
      return Response.json({
        answers: {
          model: {
            choice: "codex/codex-big",
            confidence: 0.4,
            probabilities: { "codex/codex-big": 0.4, "claude/claude-small": 0.6 },
          },
          effort: { score: 2.4 },
        },
      });
    },
  });
  afterAll(() => jev.stop(true));

  test("the more probable choice runs, the named one is said, with the effort and where the work went", async () => {
    const { config, c } = machine([agent("claude", "anthropic", 0), agent("codex", "openai", 1)], {
      jev: { endpoint: `http://127.0.0.1:${jev.port}/v1` },
    });
    const v = (k: string) => (k === "TYPESAFE_API_KEY" ? "test-key" : undefined);
    const ch = await chooseRun(config, c, "build", ticket, v, Date.now());
    expect(ch.route).toMatchObject({
      tool: "claude",
      model: "claude-small",
      effort: "high",
      source: "jev",
      confidence: 0.6,
      sent_to: `127.0.0.1:${jev.port}`,
    });
    expect(ch.route?.second).toEqual({ model: "codex-big", probability: 0.4 });
    expect(ch.route?.why).toBe(
      "Jev named codex/codex-big (confidence 0.40); the more probable choice runs",
    );
    expect(ch.want).toEqual({ model: ["claude-small"], effort: "high" });
    ch.release?.();
    const body = asked as {
      state: { prompt: string; role: string };
      questions: { model: { criteria: Record<string, string> } };
    };
    expect(body.state).toEqual({ prompt: workText(ticket), role: "build" });
    expect(Object.keys(body.questions.model.criteria)).toEqual([
      "claude/claude-small",
      "claude/claude-big",
      "codex/codex-small",
      "codex/codex-big",
    ]);
    expect(body.questions.model.criteria["claude/claude-big"]).toBe(
      "claude agent (anthropic family): the big one.",
    );
  });

  test("none of Jev's choices can run, a fallback does: the route is no choice of Jev", async () => {
    const now = Date.now();
    let codexWeek = () => {};
    const jevHere = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        // While Jev answers, another Run takes claude's last seat, and a newer week comes: codex,
        // held back at first, may run again.
        codexWeek();
        return Response.json({
          answers: {
            model: {
              choice: "claude/claude-small",
              confidence: 0.7,
              probabilities: { "claude/claude-small": 0.7, "claude/claude-big": 0.3 },
            },
            effort: { score: 1 },
          },
        });
      },
    });
    try {
      const { config, c } = machine(
        [agent("claude", "anthropic", 0), agent("codex", "openai", 1, { weekly_threshold: 0.2 })],
        { jev: { endpoint: `http://127.0.0.1:${jevHere.port}/v1` } },
      );
      c.catalog.concurrency.per_agent.claude = 1;
      saveCatalog(config, c);
      saveWeek(config, "codex", { weekly_left: 0.1, resets_at: null, at: now });
      let seat: (() => void) | undefined;
      codexWeek = () => {
        seat = takeSeat(config, "claude", 1, 4);
        saveWeek(config, "codex", { weekly_left: 0.9, resets_at: null, at: now + 1 });
      };
      // Jev's choices are all claude's, and claude has no seat left once Jev answers.
      const v = (k: string) => (k === "TYPESAFE_API_KEY" ? "test-key" : undefined);
      const ch = await chooseRun(config, c, "build", ticket, v, now);
      expect(ch.route).toMatchObject({ tool: "codex", model: "codex-small", source: "default" });
      expect(ch.route?.confidence).toBeUndefined();
      expect(ch.route?.second).toBeUndefined();
      expect(ch.route?.why).toStartWith("none of Jev's choices could run now");
      ch.release?.();
      seat?.();
    } finally {
      jevHere.stop(true);
    }
  });

  test("an answer that names no offered model, or has no effort, is no answer", () => {
    expect(() =>
      readAnswers({ model: { choice: "x/y" }, effort: { score: 1 } }, ["a/b"], 3),
    ).toThrow("not offered");
    expect(() => readAnswers({ model: { choice: "a/b" } }, ["a/b"], 3)).toThrow("no effort score");
    expect(
      readAnswers(
        { model: { choice: "a/b", confidence: 7 }, effort: { score: -3 } },
        ["a/b", "c/d"],
        3,
      ),
    ).toEqual({
      models: [
        ["a/b", 1],
        ["c/d", 0],
      ],
      confidence: 1,
      effort: 0,
    });
  });
});

describe("the catalog, the approvals and the limits", () => {
  test("the server's view is kept without its own fields; waiting, revisions and missing programs are read", () => {
    const a = agent("claude", "anthropic", 0);
    const c = parseCatalog({
      rev: 5,
      agents: [{ ...a, digest: "x", approval: "waiting", command_rev: 4 }],
      concurrency: { total: 2, per_agent: {} },
      checks: {
        claude: { last: { state: "done", result: { answered: false, reason: "program_missing" } } },
      },
    });
    expect(c.catalog.agents[0]).toEqual(a);
    expect([c.awaiting, c.revs, c.unconnected]).toEqual([
      ["claude"],
      { claude: 4 },
      { claude: "program_missing" },
    ]);
  });

  test("an approval no longer holds for another command, nor once the server set it again", () => {
    const a = agent("claude", "anthropic", 0);
    const c: Cached = {
      rev: 2,
      catalog: { agents: [a], concurrency: { total: 1, per_agent: {} }, effort_descriptions: {} },
      awaiting: [],
      revs: { claude: 3 },
      unconnected: {},
    };
    const t = Policy.parse({}).trust;
    t.agents.claude = commandDigest(a.command, a.name);
    expect(stale(t, c)).toEqual([]);
    t.unreported.claude = 2;
    expect(stale(t, c)).toEqual(["claude"]);
    t.agents.claude = "another";
    t.unreported = {};
    expect(stale(t, c)).toEqual(["claude"]);
  });

  test("a machine report carries the stored weeks of its providers with the agents' thresholds", () => {
    const { config, c } = machine([agent("codex", "openai", 0, { weekly_threshold: 0.3 })]);
    const now = Date.now();
    saveWeek(config, "codex", { weekly_left: 0.25, resets_at: 1_900_000_000, at: now });
    const p = Policy.parse({});
    p.trust.agents.codex = commandDigest((c.catalog.agents[0] as Agent).command, "codex");
    const r = report(p);
    addLimits(r, config, c, p, now);
    expect(r.limits).toEqual([
      {
        tool: "codex",
        left: 0.25,
        resets_at: 1_900_000_000,
        read_at: Math.floor(now / 1000),
        threshold: 0.3,
        paused: true,
      },
    ]);
  });

  test("repositories are trusted by folder or by Git host namespace only", () => {
    const t = Policy.parse({}).trust;
    t.namespaces.push({ host: "github.com", namespace: "acme" });
    allowRepo(t, "git@github.com:acme/web.git");
    allowRepo(t, "https://github.com/acme/tools/api");
    expect(() => allowRepo(t, "https://github.com/other/web")).toThrow("outside");
    expect(() => gitNamespace("https://u:p@github.com/acme/web")).toThrow("credentials");
    expect(() => gitNamespace("https://github.com/acme/../x")).toThrow();
  });
});

describe("defaults of parsed files", () => {
  test("owner review command is validated and survives grants", async () => {
    const { allow, parseRunnerConfig } = await import("../src/runner-config.ts");
    const review = { argv: ["ocr", "review", "BASE", "HEAD"], timeout_s: 600 };
    const parse = (value: unknown) => parseRunnerConfig("policy", JSON.stringify(value), "A", true);
    expect(parse({ agent_id: "A", command: ["x"] }).review).toBeUndefined();
    expect(parse({ agent_id: "A", command: ["x"], review }).review).toEqual(review);
    for (const argv of [[], [""]]) {
      expect(() => parse({ agent_id: "A", command: ["x"], review: { argv } })).toThrow(
        "review.argv",
      );
    }
    for (const timeout_s of [0, -1]) {
      expect(() =>
        parse({ agent_id: "A", command: ["x"], review: { ...review, timeout_s } }),
      ).toThrow("review.timeout_s");
    }
    const file = join(tmp(), "policy.json");
    writeFileSync(file, JSON.stringify({ agent_id: "A", command: ["x"], review }));
    await allow(file, "A", "web", { repo: { url: "u", base: "main" } });
    await allow(file, "A", "web", { profile: { rev: 1, sha256: "hash" } });
    expect(JSON.parse(readFileSync(file, "utf8")).review).toEqual(review);
  });

  test("a default is a fresh value for each file read: a change to one never reaches the next", async () => {
    const { parseRunnerConfig } = await import("../src/runner-config.ts");
    const one = parseRunnerConfig(
      "p",
      JSON.stringify({ agent_id: "A", command: ["x"] }),
      "A",
      true,
    );
    one.repos.web = { url: "u", base: "main" };
    one.git_env.push("PATH");
    const two = parseRunnerConfig(
      "p",
      JSON.stringify({ agent_id: "A", command: ["x"] }),
      "A",
      true,
    );
    expect([two.repos, two.git_env]).toEqual([{}, []]);
    const p = Policy.parse({});
    p.trust.agents.x = "d";
    expect(Policy.parse({}).trust.agents).toEqual({});
  });
});
