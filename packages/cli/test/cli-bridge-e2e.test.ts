/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The OpenCode bridge against a fake `opencode serve` (crates/hmu/tests/
// cli_bridge.rs and cli_bridge_settle.rs): one notice turn to exactly the
// given session; a notice that did not arrive is offered again, an accepted
// one never posted twice, across restarts; only safe URLs and models.

import { expect, setDefaultTimeout, test } from "bun:test";
import { runHook } from "../src/hook.ts";
import { EXIT_OK } from "../src/index.ts";
import { fakeOpencode, knobs, opencodeAnswer } from "./fake-opencode.ts";
import type { Harness } from "./harness.ts";
import { dm, shop } from "./hosting.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

/** The prompt digest of conversation `ses_abc` (empty when nothing new). */
async function digest(h: Harness): Promise<string> {
  h.out.take();
  await runHook(
    h.env(),
    "shop/builder",
    "prompt",
    0,
    "exit",
    JSON.stringify({ session_id: "ses_abc" }),
  );
  const out = h.out.take();
  if (out.trim() === "") return "";
  return String(((JSON.parse(out.trim()) as Json).hookSpecificOutput as Json).additionalContext);
}

/** One `bridge --once` run (a process start); its exit code. */
const bridge = (h: Harness, url: string, more: string[] = []) =>
  h.run([
    "--as",
    "shop/builder",
    "bridge",
    "opencode",
    "--url",
    url,
    "--session",
    "ses_abc",
    "--once",
    ...more,
  ]);

const posts = (seen: [string, string][]) =>
  seen.filter(([l]) => l.startsWith("POST")).map(([, b]) => b);

test("a notice is offered again only when it did not arrive", async () => {
  const h = await shop();
  const k = knobs({ status: 503 });
  const [url, seen] = fakeOpencode(k);
  // Never connected (nothing listens there): given back at once.
  const free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const dead = `http://127.0.0.1:${free.port}`;
  free.stop(true);
  const id = await dm(h, "opencode, rebuild please");
  expect(await bridge(h, dead)).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("trying again later");
  expect(h.out.take()).toContain("bridging shop/builder");
  expect(await digest(h)).toContain(id);
  // A gateway error, a redirect (never followed), a 200 that is not OpenCode's answer: held back.
  const held: string[] = [];
  for (const [code, body, why] of [
    [503, "{}", "503"],
    [307, "{}", "307"],
    [200, "<html>sign in</html>", "not as OpenCode"],
  ] as const) {
    k.status = code;
    k.answer = body;
    held.push(await dm(h, `case ${code}`));
    expect(await bridge(h, url)).not.toBe(EXIT_OK);
    const e = h.err.take();
    expect(e).toContain(why);
    expect(e).toContain("can't tell whether it arrived");
    expect([code, await digest(h)]).toEqual([code, ""]);
  }
  // The window (35 min) passes with no proof: offered again, at least once.
  h.clock.advance(35 * 60_000);
  const d = await digest(h);
  for (const x of held) expect(d).toContain(x);
  // OpenCode stored the turn, then a proxy lost its answer (504): it counts and is not posted again.
  k.status = 504;
  k.store = true;
  await dm(h, "committed, answer lost");
  let before = posts(seen).length;
  expect(await bridge(h, url)).not.toBe(EXIT_OK);
  let e = h.err.take();
  expect(e).toContain("the notice is in the session");
  expect(e).toContain("not posted again");
  expect(await digest(h)).toBe("");
  expect(posts(seen).length - before).toBe(1);
  // The answer proves nothing and the session can't be read: held back, offered again only after the window.
  k.store = false;
  k.getFails = true;
  const who = await dm(h, "who knows?");
  expect(await bridge(h, url)).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("can't tell whether it arrived");
  expect(await digest(h)).toBe("");
  h.clock.advance(61_000);
  // A lapsed claim is not enough.
  expect(await digest(h)).toBe("");
  h.clock.advance(35 * 60_000);
  expect(await digest(h)).toContain(who);
  k.getFails = false;
  k.status = 200;
  // OpenCode took the notice, then its model failed: it is NOT posted again.
  k.answer = opencodeAnswer({ name: "UnknownError" });
  await dm(h, "still there?");
  before = posts(seen).length;
  expect(await bridge(h, url)).not.toBe(EXIT_OK);
  e = h.err.take();
  expect(e).toContain("the turn failed");
  expect(e).toContain("not posted again");
  expect(await digest(h)).toBe("");
  expect(posts(seen).length - before).toBe(1);
  // A turn that works.
  k.answer = opencodeAnswer();
  await dm(h, "and the docs");
  expect(await bridge(h, url)).toBe(EXIT_OK);
  const [line, body] = seen.at(-1) ?? ["", "{}"];
  expect(line).toBe("POST /session/ses_abc/message HTTP/1.1");
  const v = JSON.parse(body) as Json;
  expect(
    String(((v.parts as Json[])[0] as Json).text).startsWith("hitmeup: 1 new for @builder"),
  ).toBe(true);
  expect(h.out.take()).toContain("woke ses_abc");
  // None given, none known: the default.
  expect(v.model ?? null).toBeNull();
  // A model given goes with the turn.
  await dm(h, "and the changelog");
  expect(await bridge(h, url, ["--model", "anthropic/claude-haiku-4-5"])).toBe(EXIT_OK);
  const m = JSON.parse((seen.at(-1) ?? ["", "{}"])[1]) as Json;
  expect(m.model).toEqual({ providerID: "anthropic", modelID: "claude-haiku-4-5" });
}, 60_000);

test("unsafe URLs and bad models are refused", async () => {
  const h = await shop();
  for (const url of [
    "http://example.com",
    "http://localhost.attacker.example",
    "http://127.0.0.1@evil.example",
    "http://user:pw@127.0.0.1:4096",
    "https://opencode.example/proxy",
    "ftp://127.0.0.1",
  ]) {
    expect([url, await bridge(h, url)]).not.toEqual([url, EXIT_OK]);
    expect(h.err.take()).toContain("--url");
  }
  for (const model of ["anthropic", "anthropic/", "/haiku", "a b/c", "a/b\nc"]) {
    expect([model, await bridge(h, "http://127.0.0.1:9", ["--model", model])]).not.toEqual([
      model,
      EXIT_OK,
    ]);
    expect(h.err.take()).toContain("--model");
  }
  const code = await h.run([
    "--as",
    "shop/builder",
    "bridge",
    "opencode",
    "--url",
    "http://127.0.0.1:9",
    "--session",
    "../x",
    "--once",
  ]);
  expect(code).not.toBe(EXIT_OK);
});

test("a lost answer across a restart posts once", async () => {
  const h = await shop();
  const k = knobs({ status: 504, store: true, getFails: true });
  const [url, seen] = fakeOpencode(k);
  const id = await dm(h, "rebuild arm64");
  expect(await bridge(h, url)).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("can't tell whether it arrived");
  // The notice names its delivery, so a later duplicate can be told apart.
  const first = JSON.parse(posts(seen)[0] ?? "{}") as Json;
  expect(String(((first.parts as Json[])[0] as Json).text)).toContain(`[deliveries: ${id}]`);
  // Restarted while the session is still unreadable: nothing new posted.
  h.clock.advance(5 * 60_000);
  expect(await bridge(h, url)).toBe(EXIT_OK);
  expect(posts(seen).length).toBe(1);
  expect(await digest(h)).toBe("");
  // Readable again: the notice is found and counts as delivered.
  k.getFails = false;
  expect(await bridge(h, url)).toBe(EXIT_OK);
  expect(h.err.take()).toContain("arrived after all");
  expect(posts(seen).length).toBe(1);
  h.clock.advance(40 * 60_000);
  // Delivered: never offered again.
  expect(await digest(h)).toBe("");
});

test("a commit after the look is not posted twice", async () => {
  const h = await shop();
  const k = knobs({ status: 504 });
  const [url, seen] = fakeOpencode(k);
  await dm(h, "rebuild arm64");
  expect(await bridge(h, url)).not.toBe(EXIT_OK);
  const e = h.err.take();
  expect(e).toContain("not in the session (yet)");
  expect(e).toContain("can't tell");
  // Held, not given back.
  expect(await digest(h)).toBe("");
  // Now the POST commits (late).
  const body = JSON.parse(posts(seen)[0] ?? "{}") as Json;
  k.stored.push(String(((body.parts as Json[])[0] as Json).text));
  expect(await bridge(h, url)).toBe(EXIT_OK);
  expect(h.err.take()).toContain("arrived after all");
  expect(posts(seen).length).toBe(1);
});
