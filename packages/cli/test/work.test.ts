/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board as text (the Rust tests of work_fmt.rs and its parts, and of
// runner_cmd.rs), and board commands against a recording server.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@hitmeup/client";
import { ticketList } from "../src/board-ops.ts";
import { type Env, EXIT_OK, run } from "../src/index.ts";
import * as fmt from "../src/work-fmt.ts";
import { activity, checks, route, shapeText } from "../src/work-fmt-parts.ts";

describe("board text", () => {
  test("a wait lists each criterion not met on its own line", () => {
    const v = {
      items: [
        {
          name: "req2#1",
          title: "Reload",
          why: "Fix rounds used.",
          do: [],
          open: [
            { id: "c1", reason: "No reload" },
            { id: "c2", reason: "a\nb" },
          ],
        },
      ],
    };
    const text = fmt.waiting(v);
    expect(text).toContain("\n  not met c1: No reload\n");
    expect(text.split("\n").filter((l) => l.includes("not met c2"))).toHaveLength(1);
  });

  test("the last ten activity entries with their states", () => {
    const entries = Array.from({ length: 12 }, (_, n) => ({
      n,
      at: 1_796_000_000_000 + n * 1000,
      kind: "edit",
      title: `f${n}.rs`,
      state: "done",
    }));
    const text = activity({ activity: { source: "claude_stream", entries, total: 12 } });
    expect(text.startsWith("  activity, the last 10 of 12:\n    ")).toBe(true);
    expect(text.includes(" edit    f11.rs (done)\n") && !text.includes("f1.rs")).toBe(true);
    expect(activity({ activity: { source: "none", entries: [], total: 0 } })).toBe(
      "  activity: none, its program gives no event stream\n",
    );
    expect(activity({ activity: null })).toBe("");
  });

  test("the newest command shows its last five lines", () => {
    const out = Array.from({ length: 7 }, (_, i) => `step ${i + 1}\n`).join("");
    const entries = [
      { n: 0, at: 1_796_000_000_000, kind: "command", title: "make", state: "done", output: "old" },
      {
        n: 1,
        at: 1_796_000_001_000,
        kind: "command",
        title: "cargo test",
        state: "running",
        output: out,
      },
      { n: 2, at: 1_796_000_002_000, kind: "edit", title: "a.rs", state: "done" },
    ];
    const text = activity({ activity: { source: "none", entries, total: 3 } });
    expect(
      text.startsWith("  activity: none, its program gives no event stream\n  activity:\n"),
    ).toBe(true);
    expect(
      text.endsWith(
        "  output:\n    | step 3\n    | step 4\n    | step 5\n    | step 6\n    | step 7\n",
      ),
    ).toBe(true);
    expect(text.includes("old")).toBe(false);
  });

  test("a check shows how it ended and the end of what it said safely", () => {
    const list = [
      {
        argv: ["/bin/check"],
        exit: 1,
        tail: "one\ntwo\n\nthree\x1b[2J\r\n  CHECK site: FAILED at: test\n\n",
      },
      { argv: ["true"], exit: 0, tail: "" },
      { argv: ["later"], exit: null, skipped: true, tail: "A check before it failed" },
      { argv: ["slow"], exit: null, tail: "slow ran longer than 1 s and was stopped" },
    ];
    expect(checks(list)).toBe(
      `${[
        "  failed (1): /bin/check",
        "    | one",
        "    | two",
        "    | three [2J",
        "    | CHECK site: FAILED at: test",
        "  passed: true",
        "  not run: later",
        "  stopped: slow",
        "    | slow ran longer than 1 s and was stopped",
      ].join("\n")}\n`,
    );
  });

  test("the model line says what ran and who chose it", () => {
    const jev = {
      route: {
        tool: "claude",
        model: "claude-sonnet-5-5",
        effort: "medium",
        source: "jev",
        confidence: 0.77,
        second: { model: "claude-opus-5-5", probability: 0.12 },
        sent_to: "api.typesafe.ai",
        quota: { weekly_left: 0.41, resets_at: 1_796_004_000 },
      },
    };
    expect(route(jev, "America/Los_Angeles")).toBe(
      "  model: claude claude-sonnet-5-5, effort medium; chosen by Jev (confidence 0.77; next claude-opus-5-5 0.12); the work text went to api.typesafe.ai; weekly limit 41 % left until 2026-11-29 18:00 -08:00\n",
    );
    expect(route(jev, "UTC").endsWith("left until 2026-11-30 02:00 +00:00\n")).toBe(true);
    const fallback = {
      route: {
        tool: "codex",
        model: "gpt-6-luna",
        effort: "medium",
        source: "default",
        why: "Jev did not answer: no TypeSafe key",
      },
    };
    expect(route(fallback, "America/Los_Angeles")).toBe(
      "  model: codex gpt-6-luna, effort medium; recipe default: Jev did not answer: no TypeSafe key\n",
    );
    expect(route({ route: null })).toBe("");
    const unknown = {
      route: {
        tool: "claude",
        model: "claude-opus-5-5",
        source: "default",
        quota: { weekly_left: 0.41 },
      },
    };
    expect(route(unknown)).toBe(
      "  model: claude claude-opus-5-5; recipe default; weekly limit 41 % left\n",
    );
  });

  test("question and plan text is whole, and an answer is visible", () => {
    const question = "q".repeat(240);
    const option = "o".repeat(150);
    const v = {
      round: 1,
      answers: [2, 1],
      questions: [
        { text: question, options: [option, "B"], recommended: 1 },
        { text: "Another", options: ["A", "B"], recommended: 2 },
      ],
      plan: [
        {
          title: "Write it",
          text: `${"t".repeat(600)}\x1b[31m`,
          criteria: ["Done"],
          profile: "web",
        },
      ],
    };
    const out = shapeText(v);
    expect(out.includes("answered: 1b, 2a") && out.includes(question) && out.includes(option)).toBe(
      true,
    );
    expect(out.includes("t".repeat(600)) && !out.includes("\x1b")).toBe(true);
  });

  test("the board lists Tickets by state with what they wait for", () => {
    const v = {
      requests: [
        {
          code: "site",
          state: "building",
          chat: "#dev",
          title: "Site",
          tickets: [
            {
              name: "site#2",
              state: "ready",
              title: "Page",
              blocked_by: [{ name: "site#1", state: "running" }],
            },
            { name: "site#1", state: "running", title: "Base", holder: "builder" },
          ],
        },
      ],
    };
    expect(fmt.board(v, undefined, true)).toBe(
      "REQUESTS\n  site         Building  #dev     Site  (0 of 2 tickets ended)\nTICKETS\n  site#2     Ready     Page  (waits for site#1)\n  site#1     Running   Base  (held by @builder)\n",
    );
    expect(fmt.board(v, "other", false)).toBe("the board is empty\n");
  });
});

const BOARD = {
  requests: [
    { code: "site", title: "Site", state: "plan", tickets: [] },
    { code: "other", title: "Other", state: "plan", tickets: [] },
  ],
};

describe("board commands", () => {
  const seen: { method: string; path: string; body: unknown }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const text = await req.text();
      seen.push({
        method: req.method,
        path: u.pathname,
        body: text ? JSON.parse(text) : undefined,
      });
      if (u.pathname.endsWith("/board")) return Response.json(BOARD);
      if (u.pathname.endsWith("/release-train"))
        return Response.json({
          waiting: [{ code: "g1", requests: ["site"], urgent: true }],
          due: { at: 0, reason: "urgent", label: "urgent" },
          train: { code: "t1", state: "releasing", steps: [{ name: "tag" }] },
        });
      if (u.pathname.endsWith("/release-train/now")) return Response.json({ code: "t1" });
      if (u.pathname.endsWith("/request-groups/g1/urgent")) return Response.json({ code: "g1" });
      if (u.pathname.endsWith("/request-groups/refused/urgent"))
        return Response.json(
          { error: { code: "forbidden", message: "Not allowed" } },
          { status: 403 },
        );
      if (u.pathname.endsWith("/request-groups/g2/merge"))
        return Response.json(
          { status: "pending", source: { code: "g2" }, target: { code: "g1" } },
          { status: 202 },
        );
      if (u.pathname.endsWith("/tickets/2") && req.method === "GET")
        return Response.json({ name: "site#2", state: "review", rev: 7 });
      if (u.pathname.endsWith("/move"))
        return Response.json({
          name: "site#2",
          state: "ready",
          rev: 8,
          fix_round: 1,
          log: [{ from: "review", to: "ready" }],
        });
      return Response.json({ name: "site#3", state: "backlog" });
    },
  });
  afterAll(() => server.stop(true));
  let out = "";
  let err = "";
  const env: Env = {
    configDir: mkdtempSync(join(tmpdir(), "hmu-work-")),
    out: (s) => {
      out += s;
    },
    err: (s) => {
      err += s;
    },
    write: () => {},
    var: (k) =>
      ({ HMU_TOKEN: "t", HMU_SERVER: `http://127.0.0.1:${server.port}`, HMU_PROJECT: "shop" })[k],
    openUrl: () => false,
    sleep: async () => {},
    hostname: "laptop",
    prompt: () => undefined,
    now: () => 0,
  };

  test("group merge calls the Request group route and prints the pending result", async () => {
    const before = out.length;
    expect(await run(["group", "merge", "g2", "g1"], env)).toBe(EXIT_OK);
    expect(seen.at(-1)).toEqual({
      method: "POST",
      path: "/v1/projects/shop/request-groups/g2/merge",
      body: { to: "g1" },
    });
    expect(out.slice(before)).toBe("Merge of g2 into g1 is pending.\n");
    out = "";
  });

  test("release status shows waiting groups, due time and open train", async () => {
    const before = out.length;
    expect(await run(["release", "status"], env)).toBe(EXIT_OK);
    expect(seen.at(-1)?.path).toBe("/v1/projects/shop/release-train");
    expect(out.slice(before)).toContain("g1 (site) urgent");
    expect(out.slice(before)).toContain("1970-01-01T00:00:00.000Z (urgent; urgent)");
    expect(out.slice(before)).toContain('Open train: t1 (releasing)\nSteps: [{"name":"tag"}]');
    out = "";
  });

  test("release now and urgent set and clear call their routes", async () => {
    const before = out.length;
    expect(await run(["release", "now"], env)).toBe(EXIT_OK);
    expect(seen.at(-1)?.path).toBe("/v1/projects/shop/release-train/now");
    expect(out.slice(before)).toContain("Release train t1 started.");
    for (const [setting, urgent] of [
      ["on", true],
      ["off", false],
    ] as const) {
      const start = out.length;
      expect(await run(["group", "urgent", "g1", setting], env)).toBe(EXIT_OK);
      expect(seen.at(-1)).toEqual({
        method: "POST",
        path: "/v1/projects/shop/request-groups/g1/urgent",
        body: { urgent },
      });
      expect(out.slice(start)).toContain(`g1: urgent ${setting}.`);
    }
    const start = err.length;
    expect(await run(["group", "urgent", "refused", "on"], env)).not.toBe(EXIT_OK);
    expect(err.slice(start)).toContain("Not allowed");
    out = "";
    err = "";
  });

  test("group resume posts the note and prints the result", async () => {
    const before = out.length;
    expect(await run(["group", "resume", "g2", "--note", "text"], env)).toBe(EXIT_OK);
    expect(seen.at(-1)).toEqual({
      method: "POST",
      path: "/v1/projects/shop/request-groups/g2/resume",
      body: { note: "text" },
    });
    expect(out.slice(before)).toContain("g2");
    out = "";
  });

  test("ticket new, accept needs a revision, return goes back for a fix", async () => {
    expect(
      await run(
        ["ticket", "new", "site", "Write", "it", "-c", "works", "--blocked-by", "site#1"],
        env,
      ),
    ).toBe(EXIT_OK);
    expect(seen.at(-1)?.body).toEqual({
      title: "Write it",
      text: "",
      criteria: ["works"],
      profile: null,
      blocked_by: ["site#1"],
    });
    expect(out).toBe("ticket site#3 is in Backlog\n");
    expect(await run(["ticket", "accept", "site#2"], env)).toBe(1);
    expect(err).toContain("say which revision you accept: --if-rev N");
    out = "";
    expect(
      await run(["ticket", "return", "site#2", "--note", "fix it", "--if-rev", "7"], env),
    ).toBe(EXIT_OK);
    expect(seen.at(-1)?.body).toEqual({ to: "ready", if_rev: 7, note: "fix it" });
    expect(out).toBe("site#2 is back in Ready for a fix (round 1)\n");
    await run(["ticket", "move", "site-2", "backlog"], env);
    expect(seen.at(-2)?.method).toBe("GET");
    expect(seen.at(-1)?.body).toEqual({ to: "backlog", if_rev: 7, note: null });
  });

  test("ticket list CODE --json is one board read and the server's JSON", async () => {
    const boards = () => seen.filter((r) => r.path.endsWith("/board")).length;
    const before = boards();
    out = "";
    expect(await run(["ticket", "list", "SITE", "--json"], env)).toBe(EXIT_OK);
    expect(boards() - before).toBe(1);
    expect(JSON.parse(out)).toEqual(BOARD);
  });

  test("ops.ticketList returns the server's JSON unchanged", async () => {
    const client = new Client(`http://127.0.0.1:${server.port}`).withToken("t");
    expect(await ticketList(client, "shop")).toEqual(BOARD);
  });

  test("a profile's checks: split at spaces, as JSON, or none", async () => {
    await run(
      ["profile", "set", "hm", "--repo", "web", "--check", "bun  test", "--timeout-s", "60"],
      env,
    );
    expect(seen.at(-1)?.body).toEqual({ repo: "web", checks: [["bun", "test"]], timeout_s: 60 });
    await run(["profile", "set", "hm", "--repo", "web", "--no-checks"], env);
    expect(seen.at(-1)?.body).toEqual({ repo: "web", checks: [], timeout_s: null });
    err = "";
    expect(await run(["profile", "set", "hm", "--repo", "web"], env)).toBe(1);
    expect(err).toContain("give at least one --check or --check-json, or --no-checks");
  });
});
