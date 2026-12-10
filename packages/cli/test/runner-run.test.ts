/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One Run on this machine: a build with its checks against a real local
// repository, an ACP agent's session, the activity list, comment answers and
// the Coordinator's strict result (the Rust tests of runner_comments.rs,
// runner_shape_privacy.rs, runner_shape_json.rs and runner_shape_refusal.rs).

import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import { Feed } from "../src/run-activity.ts";
import { pick, runAcp } from "../src/runner-acp.ts";
import { build, handoffDenied } from "../src/runner-build.ts";
import { promptAt, readAnswers, shapeAnswers, validate } from "../src/runner-comments.ts";
import { parseRunnerConfig } from "../src/runner-config.ts";
import { Git } from "../src/runner-git.ts";
import { Job } from "../src/runner-job.ts";
import { openDir } from "../src/runner-report.ts";
import { parseResult, publicRefusal, recordRefusal, shapePrompt } from "../src/runner-shape.ts";
import { parseStrict } from "../src/runner-strict-json.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-run-"));
const never = new Promise<string>(() => {});
const SECRET = "private-personal-note";

async function origin(dir: string): Promise<string> {
  const g = new Git(["PATH", "HOME"], { name: "Test Owner", email: "owner@example.org" });
  const plain = async (cwd: string, list: string[]) =>
    Git.said(await g.run(cwd, undefined, list), list);
  const seed = join(dir, "seed");
  mkdirSync(seed, { recursive: true });
  await plain(seed, ["init", "--quiet", "-b", "main"]);
  writeFileSync(join(seed, "README.md"), "# web\n");
  await plain(seed, ["add", "--all"]);
  await plain(seed, ["commit", "--quiet", "-m", "first"]);
  await plain(dir, ["clone", "--quiet", "--bare", "--", seed, join(dir, "origin.git")]);
  return join(dir, "origin.git");
}

describe("a build Run", () => {
  test("the agent's files become one attributed commit on the base, checked in a clean copy", async () => {
    const d = tmp();
    const url = await origin(d);
    const checks = [
      ["sh", "-c", "test -f index.html && cat index.html"],
      ["sh", "-c", `printf %s ${"x".repeat(3000)}; echo; echo END; exit 3`],
    ];
    const digest = work.profileDigest("web", 1, "web", checks, 60);
    const cfg = parseRunnerConfig(
      "p",
      JSON.stringify({
        agent_id: "A",
        command: [
          "sh",
          "-c",
          'echo page > index.html; echo "did it" > "$HMU_RUN_REPORT"; echo "$0" | head -c 20 > /dev/null',
        ],
        repos: { web: { url, base: "main" } },
        profiles: { web: { rev: 1, sha256: digest } },
        git_env: ["PATH", "HOME"],
      }),
      "A",
      true,
    );
    const handoff = {
      run: { id: "R1", purpose: "build", ref: "refs/heads/hmu/web-1/r1", fence: 1 },
      repo: { name: "web", url, base: "main" },
      profile: { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 },
      author: { name: "Test Owner", email: "owner@example.org" },
      ticket: { name: "web#1", title: "The page", text: "make a page", criteria: [] },
      request: { code: "web", title: "Site", text: "a site" },
    };
    expect(handoffDenied(cfg, handoff)).toBeUndefined();
    const entries: unknown[] = [];
    const job = new Job({
      cfg,
      state: join(d, "state"),
      addr: "shop/builder",
      handoff,
      argv: cfg.command,
      managed: false,
      activity: (_, e) => entries.push(...e),
      cancel: never,
    });
    const [end, head] = await build(job);
    const result = end.result as Record<string, unknown>;
    expect(end.report).toBe("did it");
    expect(head).toBe(result.head_sha as string);
    const ran = result.checks as { exit: number; tail: string }[];
    expect(ran[0]).toMatchObject({ exit: 0, tail: "page" });
    // A failed check keeps the last 2000 characters of what it said: the next Run is told it.
    expect([ran[1]?.exit, ran[1]?.tail.length, ran[1]?.tail.endsWith("END")]).toEqual([
      3,
      2000,
      true,
    ]);
    expect(entries.length).toBeGreaterThan(0);
    // Another repository address is refused before anything runs.
    expect(
      handoffDenied(cfg, { ...handoff, repo: { name: "web", url: "elsewhere", base: "main" } }),
    ).toContain("repository");
  }, 30_000);

  test("an agent that changes nothing fails the Run, with its report", async () => {
    const d = tmp();
    const url = await origin(d);
    const digest = work.profileDigest("web", 1, "web", [], 60);
    const cfg = parseRunnerConfig(
      "p",
      JSON.stringify({
        agent_id: "A",
        command: ["sh", "-c", 'echo "nothing to do" > "$HMU_RUN_REPORT"'],
        repos: { web: { url, base: "main" } },
        profiles: { web: { rev: 1, sha256: digest } },
        git_env: ["PATH", "HOME"],
      }),
      "A",
      true,
    );
    const handoff = {
      run: { id: "R2", purpose: "build", ref: "refs/heads/hmu/web-1/r2" },
      repo: { name: "web", url, base: "main" },
      profile: { name: "web", rev: 1, repo: "web", checks: [], timeout_s: 60 },
      author: { name: "Test Owner", email: "owner@example.org" },
      ticket: { name: "web#1", title: "The page" },
      request: {},
    };
    const [end, head] = await build(
      new Job({
        cfg,
        state: join(d, "state"),
        addr: "a/b",
        handoff,
        argv: cfg.command,
        managed: false,
        cancel: never,
      }),
    );
    expect(head).toBeUndefined();
    expect(end).toEqual({ failed: "the agent changed nothing", report: "nothing to do" });
  }, 30_000);
});

/** A fake ACP agent: one session with a model option, one tool call, a permission request, a message. */
const FAKE_ACP = `
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (b) => {
  buf += b;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") send({ id: m.id, result: { sessionId: "S1", configOptions: [{ id: "model", category: "model", options: [{ value: "opus", name: "Opus" }] }] } });
    if (m.method === "session/set_config_option") send({ id: m.id, result: {} });
    if (m.method === "session/prompt") {
      const u = (update) => send({ method: "session/update", params: { sessionId: "S1", update } });
      u({ sessionUpdate: "tool_call", toolCallId: "t1", kind: "execute", title: "Terminal", rawInput: { command: ["ls", "-la"] }, status: "in_progress" });
      u({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: { stdout: "README.md" } });
      send({ id: 99, method: "session/request_permission", params: { toolCall: { title: "rm -rf /" } } });
      u({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All " } });
      u({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done." } });
      setTimeout(() => send({ id: m.id, result: { stopReason: "end_turn" } }), 50);
    }
    if (m.id === 99 && m.result) process.stderr.write("permission: " + m.result.outcome.outcome + "\\n");
  }
});
`;

describe("an ACP agent", () => {
  test("one session, the model set, updates in the list, a permission refused", async () => {
    const d = tmp();
    const script = join(d, "agent.js");
    writeFileSync(script, FAKE_ACP);
    const feed = new Feed("acp", d);
    const s = {
      cwd: d,
      prompt: "do it",
      options: {},
      feed,
      week: {},
      claude: {},
      want: { model: ["OPUS"] },
    };
    const done = await runAcp([process.execPath, script], [], s, 10_000, never);
    expect(done.ok()).toBe(true);
    expect(done.err).toContain("permission: cancelled");
    const titles = feed.take().map((e) => [e.kind, e.title, e.state ?? null, e.output ?? null]);
    expect(titles).toEqual([
      ["other", "model set to opus", null, null],
      ["command", "ls -la", "done", "README.md"],
      ["other", "permission refused: rm -rf /", "failed", null],
      ["message", "All done.", null, "All done."],
    ]);
    expect(feed.lastMessage).toBe("All done.");
  });

  test("an option is picked by id or name, case aside, from grouped values", () => {
    const options = [
      {
        id: "m",
        category: "model",
        options: [{ options: [{ value: "gpt-5", name: "GPT 5" }] }, { value: "o3" }],
      },
    ];
    expect(pick(options, "model", ["gpt 5"])).toEqual({ kind: "set", id: "m", value: "gpt-5" });
    expect(pick(options, "model", ["x"])).toEqual({ kind: "missing", offered: ["gpt-5", "o3"] });
    expect(pick(options, "thought_level", ["high"])).toEqual({ kind: "absent" });
  });
});

describe("the activity list", () => {
  test("Claude stream-json and Codex --json lines become entries", () => {
    const c = new Feed("claude_stream", "/w/tree");
    c.line(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "u1", name: "Edit", input: { file_path: "/w/tree/src/a.ts" } },
          ],
        },
      }),
      1,
    );
    c.line(
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "u1", is_error: true }] },
      }),
      2,
    );
    c.line(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "\nFixed it.\nMore." }] },
      }),
      3,
    );
    expect(c.take().map((e) => [e.kind, e.title, e.state ?? null])).toEqual([
      ["edit", "src/a.ts", "failed"],
      ["message", "Fixed it.", null],
    ]);
    expect(c.lastMessage).toBe("Fixed it.\nMore.");
    const x = new Feed("codex_json", "/w");
    x.line(
      JSON.stringify({
        type: "item.started",
        item: { id: "i1", type: "command_execution", command: "bun test" },
      }),
      1,
    );
    x.line(
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "i1",
          type: "command_execution",
          command: "bun test",
          aggregated_output: "3 pass",
        },
      }),
      2,
    );
    expect(x.take().map((e) => [e.title, e.state, e.output])).toEqual([
      ["bun test", "done", "3 pass"],
    ]);
  });
});

describe("comment answers", () => {
  const handoff = () => ({
    comments: [
      { id: "c1", target: "spec", quote: "old", body: "clarify", history: [{ body: "earlier" }] },
    ],
  });
  const answer = () => [{ id: "c1", disposition: "done", reason: "clarified" }];

  test("a large comment uses a file and keeps its entire quote", () => {
    const d = tmp();
    const full = "文".repeat(50_000);
    const text = promptAt({ comments: [{ id: "durable", quote: full }] }, "answers", d);
    expect(text.length < 4096 && text.includes("review-comments.json") && text.includes("c1")).toBe(
      true,
    );
    expect(JSON.parse(readFileSync(join(d, "review-comments.json"), "utf8"))[0].quote).toBe(full);
  });

  test("short ids are scoped to this hand-off", () => {
    const h = {
      comments: [
        { id: "thread-A", target: "spec" },
        { id: "thread-B", target: "report" },
      ],
    };
    const text = promptAt(h, "output", tmp());
    expect(text.includes("c1, c2") && !text.includes("thread-")).toBe(true);
    const mapped = validate(
      h,
      [
        { id: "c2", disposition: "done", reason: "Fixed." },
        { id: "c1", disposition: "not_done", reason: "A question." },
      ],
      false,
    ) as { id: string }[];
    expect(mapped.map((a) => a.id)).toEqual(["thread-B", "thread-A"]);
    expect(() => validate(h, [{ id: "other", disposition: "done", reason: "x" }], false)).toThrow(
      "comment_answers[1].id is unknown. Expected c1, c2.",
    );
  });

  test("answers need exact ids; question rounds take none", () => {
    const h = handoff();
    expect(validate(h, answer(), false)).toBeDefined();
    for (const v of [
      [],
      [answer()[0], answer()[0]],
      [{ id: "other", disposition: "done", reason: "yes" }],
      [{ id: "c1", disposition: "maybe", reason: "yes" }],
    ]) {
      expect(() => validate(h, v, false)).toThrow();
    }
    expect(() => validate(h, undefined, false)).toThrow();
    const [rest, kept] = shapeAnswers(h, { kind: "draft", comment_answers: answer() });
    expect(rest.comment_answers).toBeUndefined();
    expect(kept).toEqual(answer());
    expect(() => shapeAnswers(h, { kind: "questions", comment_answers: answer() })).toThrow();
    expect(shapeAnswers({}, { kind: "draft" })[1]).toBeUndefined();
  });

  test("the answers file is bounded, regular, and only for commented fixes", () => {
    const d = tmp();
    const dir = openDir(d);
    const h: Record<string, unknown> = handoff();
    expect(readAnswers(h, dir)).toBeUndefined();
    h.run = { purpose: "fix" };
    expect(() => readAnswers(h, dir)).toThrow();
    writeFileSync(join(d, "comment-answers.json"), JSON.stringify(answer()));
    expect(readAnswers(h, dir)).toEqual(answer());
  });
});

describe("the Coordinator's result", () => {
  const draft = () =>
    ({
      kind: "draft",
      spec: "spec",
      tickets: [{ title: "title", criteria: ["works"], profile: "default" }],
    }) as Record<string, any>;

  test("an out-of-range dependency value is only in the private diagnostic", () => {
    const input = draft();
    input.tickets[0].blocked_by = [987654321];
    try {
      parseResult({}, JSON.stringify(input));
      throw new Error("accepted");
    } catch (e: any) {
      expect(e.publicText).toBe(
        "Plan Ticket 1 blocked_by[1] must be a plan Ticket number from 1 to 1.",
      );
      expect(e.privateText).toContain("987654321");
    }
  });

  test("secrets in wrong-shape fields and comment answers stay private", () => {
    const cases: [(v: Record<string, any>) => void, string][] = [
      [
        (v) => {
          v.tickets[0].blocked_by = [SECRET];
        },
        "tickets[1].blocked_by[1]",
      ],
      [
        (v) => {
          v.tickets[0].title = { [SECRET]: SECRET };
        },
        "tickets[1].title",
      ],
      [
        (v) => {
          v.kind = SECRET;
        },
        "kind",
      ],
      [
        (v) => {
          v.tickets[0][SECRET] = true;
        },
        "unknown field",
      ],
    ];
    for (const [change, field] of cases) {
      const v = draft();
      change(v);
      try {
        parseResult({}, JSON.stringify(v));
        throw new Error("accepted");
      } catch (e: any) {
        expect(e.publicText).not.toContain(SECRET);
        expect(e.publicText).toContain(field);
      }
    }
    const h = { comments: [{ id: "immutable-thread-id" }] };
    for (const [field, value] of [
      ["disposition", SECRET],
      ["reason", { [SECRET]: SECRET }],
      [SECRET, true],
      ["id", SECRET],
    ] as const) {
      const v = draft();
      v.comment_answers = [{ id: "c1", disposition: "done", reason: "ok", [field]: value }];
      try {
        parseResult(h, JSON.stringify(v));
        throw new Error("accepted");
      } catch (e: any) {
        expect(e.publicText).not.toContain(SECRET);
        expect(e.publicText).not.toContain("immutable-thread-id");
        expect(e.publicText).toContain("c1");
      }
    }
  });

  test("an answer without work is taken only for a Request that came from another project", () => {
    const raw = JSON.stringify({ kind: "answer", text: "Use the v2 route." });
    const asked = { ask: { direction: "in", thread: [] } };
    expect(parseResult(asked, raw)[0]).toEqual({ kind: "answer", text: "Use the v2 route." });
    for (const h of [{}, { ask: { direction: "out" } }]) {
      try {
        parseResult(h, raw);
        throw new Error("accepted");
      } catch (e: any) {
        expect(e.publicText).toBe(
          "Only a Request that came from another project can be answered without work.",
        );
      }
    }
    try {
      parseResult(asked, JSON.stringify({ kind: "answer", text: "ok", extra: 1 }));
      throw new Error("accepted");
    } catch (e: any) {
      expect(e.publicText).toContain("unknown field");
    }
  });

  test("the prompt forbids criteria about the report and ties test criteria to the Runner's check", () => {
    const p = shapePrompt("d", "r", '"web"');
    expect(p).toContain("A criterion never asks for something to be in the report");
    expect(p).toContain(
      "a test criterion names the test files or the behaviour, and the Runner's check on the build node is its evidence",
    );
  });

  test("the prompt forbids whole-project 'all existing tests pass' criteria and allows named test files", () => {
    const p = shapePrompt("d", "r", '"web"');
    expect(p).toContain(
      "Do not write a criterion that all existing tests of the project pass: the full suite is run by CI or at the end of the group.",
    );
    expect(p).toContain(
      "A criterion may name concrete test files or a behaviour; the Runner's check runs the named files and the tests next to the changed code.",
    );
    expect(p).toContain("a test criterion names the test files or the behaviour");
  });

  test("the prompt offers an answer only to a Request that came from another project", () => {
    expect(shapePrompt("d", "r", '"web"')).not.toContain('"kind":"answer"');
    expect(shapePrompt("d", "r", '"web"', undefined, true)).toContain('"kind":"answer"');
  });

  test("malformed JSON reports only a position and a category; duplicate keys are refused", () => {
    for (const raw of [`{"${SECRET}":`, `{"${SECRET}":1,"${SECRET}":2}`]) {
      try {
        parseResult({}, raw);
        throw new Error("accepted");
      } catch (e: any) {
        expect(e.publicText).toContain("line 1, column");
        expect(e.publicText).not.toContain(SECRET);
      }
    }
    for (const raw of [
      '{"spec":"a","spec":"b"}',
      '{"t":[{"p":1,"p":2}]}',
      '{"comment_answers":[],"comment_\\u0061nswers":[]}',
      "{} {}",
    ]) {
      expect(() => parseStrict(raw)).toThrow();
    }
    expect(parseStrict('{"a":[null,true,1,-2,1.5,"s"]}')).toEqual({
      a: [null, true, 1, -2, 1.5, "s"],
    });
  });

  test("the private diagnostic is bounded by size and count and never changes the public refusal", () => {
    const d = tmp();
    for (let n = 0; n < 10; n++)
      recordRefusal(d, String(n).padStart(26, "0"), "too long", "🦀".repeat(12000));
    const dir = join(d, "refused-shapes");
    expect(readdirSync(dir).length).toBe(8);
    const v = JSON.parse(readFileSync(join(dir, `${"9".padStart(26, "0")}.json`), "utf8"));
    expect(v.truncated).toBe(true);
    expect(Buffer.byteLength(v.raw)).toBeLessThanOrEqual(32 * 1024);
    expect(statSync(join(dir, `${"9".padStart(26, "0")}.json`)).mode & 0o077).toBe(0);
    const state = join(d, "a-file");
    writeFileSync(state, "not a directory");
    try {
      parseResult({}, `{"kind":"${SECRET}"}`);
    } catch (e: any) {
      expect(publicRefusal(state, "00000000000000000000000001", e, "{}")).toBe(e.publicText);
    }
  });
});
