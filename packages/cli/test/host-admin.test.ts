/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The operator's commands: `host --answers|--retry|--discard|--rerun` on a
// parked answer, and `runner trust repo|profile` against a local server.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { work } from "@hitmeup/proto";
import * as keys from "../src/agentkey.ts";
import * as answers from "../src/host-answers.ts";
import { type Env, run } from "../src/index.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hmu-admin-"));

describe("the operator's commands", () => {
  const acked: string[] = [];
  const checks = [["bun", "test"]];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = new URL(req.url).pathname;
      const json = (v: unknown) => Response.json(v);
      if (p === "/v1/agent-auth/challenge")
        return json({ challenge: "C", expires_at: "2030-01-01T00:00:00Z" });
      if (p === "/v1/agent-auth/session")
        return json({
          token: "tok",
          expires_at: "2030-01-01T00:00:00Z",
          session: { id: "S1", alias: "s1", generation: 0 },
        });
      if (p.endsWith("/take")) return json({ state: "taken" });
      if (p.endsWith("/ack")) {
        acked.push(p);
        return json({ state: "acked" });
      }
      if (p === "/v1/projects/P1/repos")
        return json({ items: [{ name: "Web", url: "git@github.com:acme/web.git", base: "main" }] });
      if (p === "/v1/projects/P1/profiles/web")
        return json({
          name: "web",
          repo: "Web",
          rev: 2,
          timeout_s: 60,
          checks,
          sha256: work.profileDigest("web", 2, "Web", checks, 60),
        });
      return Response.json({ error: { code: "not_found", message: p } }, { status: 404 });
    },
  });
  afterAll(() => server.stop(true));

  const setup = () => {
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
    const out: string[] = [];
    const env: Env = {
      configDir: dir,
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      write: () => {},
      var: () => undefined,
      openUrl: () => false,
      sleep: () => Bun.sleep(1),
      hostname: "box",
      prompt: () => undefined,
      now: () => Date.now(),
    };
    return { dir, env, out };
  };

  const park = async (dir: string, id: string, tried = false) => {
    const a: answers.Answer = {
      id,
      from: "alex",
      secs: 1,
      failed: null,
      request: { chat: "#ops", body: "x", reply_to: id, attachments: [] },
      full: null,
      sent: null,
      tried,
      tried_at: tried ? Date.now() : null,
      parked: { code: "style.too_long", why: "refused" },
      rev: 0,
      born: 0,
      doubt: false,
    };
    await answers.create(dir, "A1", a);
  };

  test("a parked answer is listed with what can be done, and each command acts only on a parked one", async () => {
    const { dir, env, out } = setup();
    await park(dir, "M1");
    await park(dir, "M2", true);
    await park(dir, "M3");
    expect(await run(["--as", "shop/bot", "host", "--answers"], env)).toBe(0);
    const listed = out.join("");
    expect(listed).toContain("M1 from @alex: parked (style.too_long): refused");
    expect(listed).toContain(
      "-> hmu --as shop/bot host --retry M2   send the same reply again (it may then be there twice)",
    );
    expect(await run(["--as", "shop/bot", "host", "--rerun", "M1"], env)).toBe(0);
    expect(answers.get(dir, "A1", "M1")).toBeUndefined();
    expect(await run(["--as", "shop/bot", "host", "--retry", "M2"], env)).toBe(0);
    expect(answers.get(dir, "A1", "M2")).toMatchObject({ parked: null, tried: false, doubt: true });
    expect(await run(["--as", "shop/bot", "host", "--retry", "M2"], env)).not.toBe(0);
    expect(out.join("")).toContain("M2 is not parked");
    expect(await run(["--as", "shop/bot", "host", "--discard", "M3"], env)).toBe(0);
    expect(out.join("")).toContain("M3: left unanswered; acked, its answer is dropped");
    expect(acked).toEqual(["/v1/projects/P1/deliveries/M3/ack"]);
    expect(answers.get(dir, "A1", "M3")).toBeUndefined();
  });

  test("runner trust shows a repository and a profile, then writes only what was shown", async () => {
    const { dir, env, out } = setup();
    mkdirSync(join(dir, "runner", "shop"), { recursive: true });
    const policy = join(dir, "runner", "shop", "bot.json");
    writeFileSync(policy, JSON.stringify({ agent_id: "A1", command: ["claude"] }));
    expect(await run(["--as", "shop/bot", "runner", "trust", "repo", "web"], env)).not.toBe(0);
    expect(out.join("")).toContain("nothing was written");
    expect(await run(["--as", "shop/bot", "runner", "trust", "repo", "web", "--yes"], env)).toBe(0);
    expect(await run(["--as", "shop/bot", "runner", "trust", "profile", "web", "--yes"], env)).toBe(
      0,
    );
    const said = out.join("");
    expect(said).toContain('Repository "Web": address "git@github.com:acme/web.git", base "main"');
    expect(said).toContain("These commands will run on this machine for Tickets of shop/bot.");
    const saved = JSON.parse(readFileSync(policy, "utf8"));
    expect(saved.repos).toEqual({ Web: { url: "git@github.com:acme/web.git", base: "main" } });
    expect(saved.profiles).toEqual({
      web: { rev: 2, sha256: work.profileDigest("web", 2, "Web", checks, 60) },
    });
    expect(saved.command).toEqual(["claude"]);
  });
});
