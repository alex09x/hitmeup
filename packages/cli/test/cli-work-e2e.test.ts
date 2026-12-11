/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board from `hmu` against a real server (crates/hmu/tests/cli_work.rs
// and cli_work/title.rs): a Request and its Tickets are made and moved by
// hand; `hmu waiting` says what waits and how to clear it; an old revision
// changes nothing; a long title is split by the server.

import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { creds, EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

/** alex (logged in) owns project shop with group #dev (alex, bob); bob has his own token. */
async function shop(): Promise<[Harness, string]> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  h.out.take();
  const r = await fetch(`${h.srv.url}/v1/projects`, {
    method: "POST",
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.load(h.configDir())?.token}`,
    },
    body: JSON.stringify({ name: "shop" }),
  });
  const p = (await r.json()) as Json;
  const bob = await h.tokenFor("bob");
  const acc = accountByUsername(h.srv.db, "bob");
  if (acc === null) throw new Error("no bob");
  h.srv.addProjectMember(String(p.id), acc, "member");
  await ok(h, ["-p", "shop", "group", "new", "dev", "--members", "bob"]);
  return [h, bob];
}

function specFile(h: Harness): string {
  const path = join(h.configDir(), "SPEC.md");
  writeFileSync(path, "Goal: one page.\nNon-goals: a shop.\n");
  return path;
}

const S = ["-p", "shop"];

test("a request goes from a wish to an accepted ticket by hand", async () => {
  const [h, bob] = await shop();
  const made = await ok(h, [
    ...S,
    "request",
    "new",
    "#dev",
    "Site:",
    "a",
    "landing",
    "page",
    "--text",
    "One page.",
  ]);
  expect(made).toBe(
    "request site is in Inbox (#dev). Next: hmu -p shop request move site shaping\n",
  );
  let w = await ok(h, [...S, "waiting"]);
  expect(w).toContain("site  Site: a landing page");
  expect(w).toContain("    hmu -p shop request move site shaping");
  expect(await ok(h, [...S, "request", "move", "site", "shaping"])).toBe("site is in Shaping\n");
  const s = await ok(h, [...S, "request", "spec", "site", "--file", specFile(h)]);
  expect(s.startsWith("site: spec revision 1 is written.")).toBe(true);
  // An accept names the revision that was read: without it, a usage error
  // that says where the revision is printed.
  expect(await h.run([...S, "request", "move", "site", "building"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("--if-rev N (`hmu -p shop request show site`");
  w = await ok(h, [...S, "waiting"]);
  expect(w).toContain("    hmu -p shop request move site building --if-rev 3");
  await ok(h, [...S, "request", "move", "site", "building", "--if-rev", "3"]);
  const t = await ok(h, [
    ...S,
    "ticket",
    "new",
    "site",
    "Write",
    "the",
    "page",
    "-c",
    "index.html opens",
    "-c",
    "one h1",
  ]);
  expect(t).toBe("ticket site#1 is in Backlog\n");
  await ok(h, [...S, "ticket", "new", "site", "Cards", "--blocked-by", "site#1"]);
  // A blocked Ticket does not start; the refusal says what it waits for.
  expect(await h.run([...S, "ticket", "move", "site#2", "ready"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("site#1");
  await ok(h, [...S, "ticket", "move", "site#1", "ready"]);
  // bob takes it, works, and hands it to review.
  expect(await h.runAs(bob, [...S, "ticket", "take", "site#1"])).toBe(EXIT_OK);
  expect(h.out.take()).toBe("site#1 is in Running\n");
  expect(await h.runAs(bob, [...S, "ticket", "move", "site-1", "review"])).toBe(EXIT_OK);
  h.out.take();
  w = await ok(h, [...S, "waiting"]);
  expect(w).toContain("    hmu -p shop ticket accept site#1 --if-rev 4");
  expect(w).toContain("    hmu -p shop ticket return site#1 --if-rev 4");
  expect(await h.run([...S, "ticket", "return", "site#1", "--note", "The h1 is missing."])).toBe(
    EXIT_ERROR,
  );
  expect(h.err.take()).toContain("--if-rev N");
  const back = await ok(h, [
    ...S,
    "ticket",
    "return",
    "site#1",
    "--if-rev",
    "4",
    "--note",
    "The h1 is missing.",
  ]);
  // A person's return with a note starts the count of failed reviews again (370b1210).
  expect(back).toBe("site#1 is back in Ready for a fix (round 0)\n");
  expect(await h.runAs(bob, [...S, "ticket", "take", "site#1"])).toBe(EXIT_OK);
  expect(await h.runAs(bob, [...S, "ticket", "move", "site#1", "review"])).toBe(EXIT_OK);
  h.out.take();
  // Accepted at the revision that was read; an older one is refused.
  expect(await h.run([...S, "ticket", "accept", "site#1"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("say which revision you accept");
  expect(await h.run([...S, "ticket", "accept", "site#1", "--if-rev", "4"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("work.stale");
  expect(await ok(h, [...S, "ticket", "accept", "site#1", "--if-rev", "7"])).toBe(
    "site#1 is in Accepted\n",
  );
  // What the board shows.
  const board = await ok(h, [...S, "board"]);
  expect(board).toContain(
    "REQUESTS\n  site         Building  #dev     Site: a landing page  (0 of 2 tickets ended)",
  );
  expect(board).toContain("  site#2     Backlog   Cards  (waits for site#1)");
  expect(board).toContain("  site#1     Accepted  Write the page\n");
  const show = await ok(h, [...S, "ticket", "show", "site#1"]);
  expect(show).toContain("  c2  one h1");
  expect(show).toContain('Review → Ready, by @alex  "The h1 is missing."');
  const req = await ok(h, [...S, "request", "show", "site"]);
  expect(req).toContain("Spec (revision 1, accepted):\n  Goal: one page.\n  Non-goals: a shop.");
  expect(req).toContain("made, in Inbox, by @alex");
  // The thread of the Ticket has every change, as a chat shows it.
  const v = JSON.parse(await ok(h, ["--json", ...S, "ticket", "show", "site#1"])) as Json;
  const thread = await ok(h, [...S, "thread", String(v.thread_id)]);
  expect(thread).toContain("site#1: Review → Ready for a fix. The h1 is missing.");
  expect(await ok(h, [...S, "waiting"])).toBe("nothing waits for you\n");
});

test("an old revision changes nothing and bad names are said", async () => {
  const [h] = await shop();
  await ok(h, [...S, "request", "new", "#dev", "Site", "--code", "web"]);
  const v = JSON.parse(await ok(h, ["--json", ...S, "request", "show", "web"])) as Json;
  const rev = String(v.rev);
  await ok(h, [...S, "request", "move", "web", "shaping", "--if-rev", rev]);
  // Decided on a revision that is gone: refused, with the stable code.
  expect(
    await h.run(["--json", ...S, "request", "move", "web", "cancelled", "--if-rev", rev]),
  ).toBe(EXIT_ERROR);
  const e = JSON.parse(h.out.take().trim()) as { error: Json };
  expect([e.error.code, e.error.refetch]).toEqual(["work.stale", true]);
  h.err.take();
  const shaping = await ok(h, [...S, "request", "list", "--state", "shaping"]);
  expect(shaping.trimEnd().split("\n").length).toBe(1);
  expect(await ok(h, [...S, "request", "list", "--state", "done"])).toBe("no requests\n");
  // Done is not said by hand; a name that is no Ticket's is a usage error.
  expect(await h.run([...S, "request", "move", "web", "done"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("does not go from shaping to done");
  expect(await h.run([...S, "ticket", "show", "web"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("write it like site#2");
  expect((await ok(h, [...S, "board"])).trimEnd().split("\n").at(-1)).toBe("  none");
});

test("a long request title makes a request with the whole as its text", async () => {
  // Longer than 120 characters: the server splits it, the CLI makes it without an error.
  const [h] = await shop();
  h.err.take();
  const words = Array.from({ length: 40 }, (_, n) => `word${n}`);
  const whole = words.join(" ");
  expect(whole.length).toBeGreaterThan(120);
  const said = await ok(h, [
    ...S,
    "request",
    "new",
    "#dev",
    ...words,
    "--code",
    "web",
    "--text",
    "More of it.",
  ]);
  expect(said.startsWith("request web is in ")).toBe(true);
  expect(h.err.take()).toBe("");
  const v = JSON.parse(await ok(h, ["--json", ...S, "request", "show", "web"])) as Json;
  const title = String(v.title);
  expect([...title].length).toBeLessThanOrEqual(120);
  expect(title.endsWith("…")).toBe(true);
  const head = title.slice(0, -1);
  expect(whole.startsWith(head) && whole.slice(head.length).startsWith(" ")).toBe(true);
  expect(v.text).toBe(`${whole}\n\nMore of it.`);
  // Another refusal of `request new` prints as before.
  expect(await h.run([...S, "request", "new", "#dev", " ", "--code", "web2"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toBe(
    "hmu: request.invalid: `title` is empty. Fix the request body or parameters and send it again.\n",
  );
});
