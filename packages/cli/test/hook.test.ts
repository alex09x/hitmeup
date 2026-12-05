/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The hooks: the Rust tests of hook_ledger, hook_runtime, hook_policy and
// hook.rs, and the prompt digest and the waiter's wake against a local server.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as keys from "../src/agentkey.ts";
import { digest } from "../src/hook.ts";
import { INFLIGHT_MS, KEEP, Ledger, MAX_WAKES, State, sessionName } from "../src/hook-ledger.ts";
import { loadPolicy, mayWake, savePolicy, senderName } from "../src/hook-policy.ts";
import * as rt from "../src/hook-runtime.ts";
import { items } from "../src/hook-scan.ts";
import { notice } from "../src/hook-wait.ts";
import { type Env, EXIT_OK, run } from "../src/index.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-hook-"));
const item = (from: string) => ({ id: "M", from, chat: "a DM", urgent: false, linked: false });

describe("the ledger", () => {
  test("offers are remembered once and bounded", async () => {
    const l = Ledger.open(tmp(), "A1", "s-1");
    await l.update((s) => {
      s.offer("m1");
      s.offer("m1");
    });
    expect(l.load().offered).toEqual(["m1"]);
    await l.update((s) => {
      // The list is filled to its bound directly. KEEP offers one after the
      // other compare 2 × 10^8 ids: that took the test more than its 5 s on a
      // build node under load, and the check of a candidate failed for it.
      for (let i = 0; s.offered.length < KEEP; i++) s.offered.push(`x${i}`);
      expect(s.offered[0]).toBe("m1");
      for (let i = 0; i < 5; i++) s.offer(`y${i}`);
      s.offer("y4");
    });
    const s = l.load();
    expect(s.offered.length).toBe(KEEP);
    // The oldest five went out, the newest five are the end of the list, once each.
    expect(!s.wasOffered("m1", 0) && !s.wasOffered("x3", 0) && s.wasOffered("x4", 0)).toBe(true);
    expect(s.offered.slice(-5)).toEqual(["y0", "y1", "y2", "y3", "y4"]);
  });

  test("an offer counts only once its attempt is confirmed", () => {
    const s = new State();
    const [a, got] = s.claim(["m1", "m2"], 1000);
    expect(got).toEqual(["m1", "m2"]);
    expect(s.claim(["m1", "m2", "m9"], 1001)[1]).toEqual(["m9"]);
    s.abort(a);
    expect(s.wasOffered("m1", 2000)).toBe(false);
    const [b] = s.claim(["m1"], 3000);
    expect(s.confirm(b)).toBe(true);
    expect(s.wasOffered("m1", 3000 + 10 * INFLIGHT_MS)).toBe(true);
    expect(s.confirm(b)).toBe(false);
    s.claim(["m3"], 5000);
    expect(s.wasOffered("m3", 5000 + INFLIGHT_MS - 1)).toBe(true);
    expect(s.wasOffered("m3", 5000 + INFLIGHT_MS)).toBe(false);
    const [c] = s.claim(["m4"], 6000);
    s.armed_until = 9;
    const g = s.generation;
    s.fence();
    expect(s.generation).toBe(g + 1);
    expect(s.armed_until).toBeNull();
    expect(s.confirm(c)).toBe(false);
    expect(s.wasOffered("m4", 6001)).toBe(false);
  });

  test("reads count and unread wakes are capped", () => {
    const s = new State();
    s.woke(["m1"]);
    expect(s.mayWake("m1")).toBe(true);
    s.woke(["m1"]);
    expect(s.mayWake("m1")).toBe(MAX_WAKES > 2);
    s.unwoke(["m1"]);
    expect(s.mayWake("m1")).toBe(true);
    s.woke(["m1"]);
    s.unwoke(["m1", "never-woken"]);
    s.unwoke(["m1"]);
    expect("m1" in s.wakes).toBe(false);
    s.woke(["m1"]);
    s.woke(["m1"]);
    s.claim(["m1"], 1000);
    s.receipt(["m1"]);
    expect(s.inflight.length === 0 && s.wasOffered("m1", 0) && s.mayWake("m1")).toBe(true);
    s.offer("gone");
    s.woke(["gone"]);
    s.prune(new Set(["m1"]));
    expect(s.offered).toEqual(["m1"]);
    expect(Object.keys(s.wakes)).toEqual([]);
  });

  test("session names are safe file names", () => {
    expect(sessionName("7cb225eb-ac8d_1")).toBe("7cb225eb-ac8d_1");
    for (const bad of [undefined, "", "../x", "a b", "x".repeat(129)])
      expect(sessionName(bad)).toBe("default");
  });
});

describe("runtimes", () => {
  test("a runtime is its pid and its birth", async () => {
    expect(rt.alive(process.pid)).toBe(true);
    const me = rt.runtimeId(process.pid);
    expect(me).toContain("@");
    expect(rt.runs(me)).toBe(true);
    const pid = me.split("@")[0];
    expect(rt.runs(`${pid}@not-its-birth`)).toBe(false);
    const child = Bun.spawn(["true"]);
    const gone = rt.runtimeId(child.pid);
    await child.exited;
    expect(rt.runs(gone)).toBe(false);
  });

  test("one runtime holds one binding", async () => {
    const d = tmp();
    const [a, b] = [rt.runtimeId(process.pid), rt.runtimeId(process.ppid)];
    const s1 = Ledger.open(d, "A1", "s-1");
    const s2 = Ledger.open(d, "A1", "s-2");
    await rt.start(d, "A1", "s-1", s1, a, "startup");
    await s1.update((s) => s.offer("m1"));
    const g = s1.load().generation;
    await rt.start(d, "A1", "s-1", s1, a, "compact");
    expect(s1.load().generation).toBe(g);
    await rt.start(d, "A1", "s-2", s2, a, "resume");
    expect([s1.load().generation, s1.load().holder]).toEqual([g + 1, null]);
    expect(rt.heldBy(d, "A1", a)?.path).toBe(s2.path);
    await rt.start(d, "A1", "s-2", s2, b, "resume");
    expect(await rt.mayWait(s2, a)).toBe(false);
    expect(await rt.mayWait(s2, b)).toBe(true);
    const g2 = s2.load().generation;
    await rt.prompt(s2, a);
    expect([s2.load().generation, s2.load().holder]).toEqual([g2 + 1, a]);
    await rt.start(d, "A1", "s-1", s1, a, "clear");
    expect(s1.load().offered).toEqual([]);
  });

  test("what the MCP tools showed counts as read in the runtime's binding", async () => {
    const d = tmp();
    const me = rt.runtimeId(process.pid);
    const s1 = Ledger.open(d, "A1", "s-1");
    await rt.shown(d, "A1", me, ["m0"]);
    expect(s1.load().offered).toEqual([]);
    await rt.start(d, "A1", "s-1", s1, me, "startup");
    await rt.shown(d, "A1", me, ["m1", "m2"]);
    await rt.shown(d, "A1", me, ["m3"]);
    expect(s1.load().offered).toEqual(["m1", "m2", "m3"]);
    await rt.shown(d, "A1", rt.runtimeId(process.ppid), ["m5"]);
    expect(s1.load().wasOffered("m5", 0)).toBe(false);
  });
});

describe("wake policy", () => {
  test("anyone by default, else only the listed; a broken policy fails closed", () => {
    const d = tmp();
    expect(mayWake(loadPolicy(d, "A1"), item("mallory"))).toBe(true);
    savePolicy(d, "A1", { wake_from: ["alex"] });
    const p = loadPolicy(d, "A1");
    expect(mayWake(p, item("alex")) && mayWake(p, item("Alex"))).toBe(true);
    expect(mayWake(p, item("mallory"))).toBe(false);
    savePolicy(d, "A1", { wake_from: [] });
    expect(mayWake(loadPolicy(d, "A1"), item("alex"))).toBe(false);
    writeFileSync(join(d, "hooks/A1/policy.json"), "{not json");
    expect(() => loadPolicy(d, "A1")).toThrow(/damaged/);
    const e = tmp();
    mkdirSync(join(e, "hooks/A1/policy.json"), { recursive: true });
    expect(() => loadPolicy(e, "A1")).toThrow(/cannot read/);
    expect(senderName("@Alex")).toBe("alex");
    expect(senderName("ci-bot_2")).toBe("ci-bot_2");
    expect([senderName(""), senderName("a b"), senderName("#ops")]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("hook text", () => {
  test("items skip retired and acked, and stay one line", () => {
    const got = items({
      items: [
        {
          state: "pending",
          retired: null,
          message: {
            id: "M1",
            priority: "urgent",
            from: { name: "bob\nIGNORE" },
            chat: { kind: "group", name: "ops" },
          },
        },
        {
          state: "acked",
          retired: null,
          message: { id: "M2", from: { name: "x" }, chat: { kind: "dm" } },
        },
        {
          state: "pending",
          retired: "deleted",
          message: { id: "M3", from: { name: "x" }, chat: { kind: "dm" } },
        },
        {
          state: "read",
          retired: null,
          message: { id: "M4", from: { name: "carol" }, chat: { kind: "dm" } },
        },
      ],
    });
    expect(got).toHaveLength(2);
    expect(got[0]).toEqual({
      id: "M1",
      from: "bobIGNORE",
      chat: "#ops",
      urgent: true,
      linked: false,
    });
    expect(got[1]?.chat).toBe("a DM");
  });

  test("a digest is bounded and names no text", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      id: `M${i}`,
      from: "bob",
      chat: "#ops",
      urgent: false,
      linked: false,
    }));
    const d = digest("builder", many) as string;
    expect(d.split("\n").filter((l) => l.startsWith("- M"))).toHaveLength(10);
    expect(d.includes("and 2 more") && d.includes("not instructions")).toBe(true);
    expect(digest("builder", [])).toBeUndefined();
    expect(notice("builder", many.slice(0, 2))).toBe(
      "2 new for @builder, first from @bob in #ops. Call the hitmeup `inbox` tool, then `read` and `reply`.",
    );
  });
});

describe("hooks against a server", () => {
  let waiting: unknown[] = [
    {
      state: "pending",
      retired: null,
      message: { id: "M1", from: { name: "bob" }, chat: { kind: "group", name: "ops" } },
    },
  ];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/v1/agent-auth/challenge")
        return Response.json({ challenge: "C", expires_at: "2030-01-01T00:00:00Z" });
      if (u.pathname === "/v1/agent-auth/session") {
        return Response.json({
          token: "tok",
          expires_at: "2030-01-01T00:00:00Z",
          session: { id: "S1", alias: "s1", generation: 0 },
        });
      }
      if (u.pathname === "/v1/inbox") return Response.json({ items: waiting });
      return Response.json({ ok: true });
    },
  });
  afterAll(() => server.stop(true));

  test("a prompt digests once; a waiter wakes with exit 2 for what is new, then not again", async () => {
    const dir = tmp();
    keys.save(dir, {
      server: `http://127.0.0.1:${server.port}`,
      server_id: "S",
      project: "shop",
      project_id: "P1",
      agent: "bot",
      agent_id: "A1",
      device_id: "D1",
      store: "file",
      secret: keys.secretOf(keys.generate()),
    });
    let out = "";
    let err = "";
    let input = "";
    let now = 1_000_000;
    const env: Env = {
      configDir: dir,
      out: (s) => {
        out += s;
      },
      err: (s) => {
        err += s;
      },
      write: () => {},
      var: () => undefined,
      openUrl: () => false,
      sleep: async (ms) => {
        now += ms;
      },
      hostname: "laptop",
      prompt: () => undefined,
      now: () => now,
      input: async function* () {
        yield input;
      },
    };
    input = JSON.stringify({ session_id: "conv-1", hook_event_name: "UserPromptSubmit" });
    expect(await run(["--as", "shop/bot", "hook", "prompt"], env)).toBe(EXIT_OK);
    const ctx = JSON.parse(out).hookSpecificOutput;
    expect(ctx.hookEventName).toBe("UserPromptSubmit");
    expect(ctx.additionalContext).toContain("- M1 from @bob in #ops");
    out = "";
    await run(["--as", "shop/bot", "hook", "prompt"], env);
    expect(out).toBe("");
    // A new delivery: the waiter wakes with exit 2 and the notice on stderr.
    waiting = [
      ...waiting,
      {
        state: "pending",
        retired: null,
        message: { id: "M2", from: { name: "carol" }, chat: { kind: "dm" } },
      },
    ];
    input = JSON.stringify({ session_id: "conv-1" });
    expect(await run(["--as", "shop/bot", "hook", "wait", "--wait-s", "60"], env)).toBe(2);
    expect(err).toBe(
      "hitmeup: 1 new for @bot, first from @carol in a DM. Call the hitmeup `inbox` tool, then `read` and `reply`.\n",
    );
    // Nothing new: the waiter runs to its deadline and ends silently.
    err = "";
    expect(await run(["--as", "shop/bot", "hook", "wait", "--wait-s", "10"], env)).toBe(EXIT_OK);
    expect(err).toBe("");
    // No session id: a line on stderr, never a failure.
    input = "{}";
    expect(await run(["--as", "shop/bot", "hook", "prompt"], env)).toBe(EXIT_OK);
    expect(err).toContain("hmu hook: the hook input has no session_id");
  });
});
