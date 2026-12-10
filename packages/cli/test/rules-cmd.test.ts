/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu rules` against a real hmud: show (with none, then with rules and
// keys), set from words and from a file, the keys alone, the revision list,
// and the refusal of a member, which prints the server's text and fails.

import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { admin, Client } from "@hitmeup/client";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";

type Json = Record<string, unknown>;

async function setup() {
  const h = await Harness.start();
  const owner = await h.tokenFor("owner");
  const project = (await admin.createProject(
    new Client(h.srv.url).withToken(owner),
    "shop",
  )) as Json;
  const mia = await h.tokenFor("mia");
  const account = accountByUsername(h.srv.db, "mia");
  if (account === null) throw new Error("no account");
  h.srv.addProjectMember(String(project.id), account, "member");
  const as = async (token: string, args: string[]) => {
    const code = await h.runAs(token, ["-p", "shop", ...args]);
    return { code, out: h.out.take(), err: h.err.take() };
  };
  return { h, owner, mia, as };
}

test("rules help describes knowledge-base entries and uses an invented key", async () => {
  const { owner, as } = await setup();
  const help = await as(owner, ["rules", "--help"]);
  expect(help.code).toBe(EXIT_OK);
  expect(help.out).toContain("knowledge-base entries");
  expect(help.out).toContain("hmu rules keys release-runbook");
});

test("show says plainly when there are no rules, then prints the text and the keys", async () => {
  const { owner, mia, as } = await setup();
  const none = await as(mia, ["rules", "show"]);
  expect(none.code).toBe(EXIT_OK);
  expect(none.out).toBe("Project shop has no rules.\n");
  expect((await as(mia, ["rules", "revisions"])).out).toContain("no rules, so no revisions");

  const saved = await as(owner, [
    "rules",
    "set",
    "Run",
    "bun",
    "test.",
    "--key",
    "release-runbook",
    "--key",
    "second-entry",
  ]);
  expect(saved).toMatchObject({ code: EXIT_OK, out: "rules of shop are at revision 1.\n" });

  const shown = await as(mia, ["rules", "show"]);
  expect(shown.out).toContain("Rules of shop, revision 1, saved by owner at ");
  expect(shown.out).toContain("Run bun test.\n");
  expect(shown.out).toContain("release-runbook  (read it with your knowledge-base tool)");
  expect(shown.out).toContain("second-entry");
  const json = JSON.parse((await as(mia, ["--json", "rules", "show"])).out) as Json;
  expect(json).toMatchObject({ revision: 1, keys: ["release-runbook", "second-entry"] });
});

test("set reads a file, keeps what is not given, and keys change only the keys", async () => {
  const { h, owner, as } = await setup();
  const file = join(h.dir, "rules.md");
  writeFileSync(file, "From a file.\nSecond line.\n");
  expect((await as(owner, ["rules", "set", "--file", file, "--key", "a-key"])).out).toContain(
    "revision 1",
  );
  // Keys alone: the text stays.
  expect((await as(owner, ["rules", "keys", "b-key", "c-key"])).out).toContain("revision 2");
  let cur = JSON.parse((await as(owner, ["--json", "rules", "show"])).out) as Json;
  expect(cur).toMatchObject({
    revision: 2,
    text: "From a file.\nSecond line.\n",
    keys: ["b-key", "c-key"],
  });
  // Text alone: the keys stay. The same again changes nothing.
  expect((await as(owner, ["rules", "set", "New", "text."])).out).toContain("revision 3");
  expect((await as(owner, ["rules", "set", "New", "text."])).out).toContain("nothing changed");
  cur = JSON.parse((await as(owner, ["--json", "rules", "show"])).out) as Json;
  expect(cur).toMatchObject({ revision: 3, text: "New text.", keys: ["b-key", "c-key"] });
  // No keys at all.
  expect((await as(owner, ["rules", "set", "--no-keys"])).out).toContain("revision 4");
  expect((await as(owner, ["rules", "show"])).out).toContain("Knowledge-base keys: none");

  // Usage errors and a stale base.
  expect((await as(owner, ["rules", "set"])).code).toBe(EXIT_ERROR);
  expect((await as(owner, ["rules", "keys"])).code).toBe(EXIT_ERROR);
  const stale = await as(owner, ["rules", "set", "Late.", "--if-rev", "1"]);
  expect(stale.code).toBe(EXIT_ERROR);
  expect(stale.err).not.toBe("");
  expect((JSON.parse((await as(owner, ["--json", "rules", "show"])).out) as Json).revision).toBe(4);
});

test("revisions lists author, time and revision number, newest first", async () => {
  const { owner, mia, as } = await setup();
  await as(owner, ["rules", "set", "One."]);
  await as(owner, ["rules", "set", "Two.", "--key", "k-one"]);
  const out = (await as(mia, ["rules", "revisions"])).out;
  const lines = out.trim().split("\n");
  expect(lines[0]).toBe("Revisions of the rules of shop, newest first:");
  expect(lines[1]).toMatch(/^ {2}revision 2 {2}owner {2}\d{4}-\d\d-\d\dT[\d:.]+Z {2}keys: k-one$/);
  expect(lines[2]).toMatch(/^ {2}revision 1 {2}owner {2}\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  const json = JSON.parse((await as(mia, ["--json", "rules", "revisions"])).out) as {
    revisions: Json[];
  };
  expect(json.revisions.map((r) => r.revision)).toEqual([2, 1]);
});

test("a member's save is refused: the server's text is printed and the exit is a failure", async () => {
  const { owner, mia, as } = await setup();
  await as(owner, ["rules", "set", "Owner's rules."]);
  const no = await as(mia, ["rules", "set", "Mine."]);
  expect(no.code).toBe(EXIT_ERROR);
  expect(no.out).toBe("");
  expect(no.err).toContain("Only a person who owns or administers the project saves its rules.");
  const keys = await as(mia, ["rules", "keys", "x-key"]);
  expect(keys.code).toBe(EXIT_ERROR);
  expect((JSON.parse((await as(mia, ["--json", "rules", "show"])).out) as Json).text).toBe(
    "Owner's rules.",
  );
});
