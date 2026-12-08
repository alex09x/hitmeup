/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The client's rules calls against a real hmud: read, save, history, and the
// refusals of a member and of a body that breaks a limit.

import { expect, test } from "bun:test";
import { admin, Client, type ClientError, work } from "@hitmeup/client";
import { RULES_KEY_ERROR } from "@hitmeup/proto";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { Harness } from "./harness.ts";

type Json = Record<string, unknown>;

async function refused(p: Promise<unknown>): Promise<ClientError> {
  try {
    await p;
  } catch (e) {
    return e as ClientError;
  }
  throw new Error("the call was not refused");
}

test("the client reads, saves and lists the rules of a project", async () => {
  const h = await Harness.start();
  const owner = new Client(h.srv.url).withToken(await h.tokenFor("owner"));
  const project = (await admin.createProject(owner, "shop")) as Json;
  const member = new Client(h.srv.url).withToken(await h.tokenFor("mia"));
  const account = accountByUsername(h.srv.db, "mia");
  if (account === null) throw new Error("no account");
  h.srv.addProjectMember(String(project.id), account, "member");

  // No rules yet: the empty answer, for a member too.
  const none = { revision: 0, text: "", keys: [], author: null, at: null };
  expect(await work.rulesGet(member, "shop")).toEqual(none);
  expect(await work.rulesRevisions(member, "shop")).toEqual({ current: null, revisions: [] });

  const first = (await work.rulesSave(owner, "shop", {
    base: 0,
    text: "Run bun test.",
    keys: ["prod-code-release-runbook"],
  })) as Json;
  expect(first).toMatchObject({ revision: 1, author: "owner", text: "Run bun test." });
  expect(await work.rulesGet(member, "shop")).toEqual(first);
  const second = (await work.rulesSave(owner, "shop", {
    base: 1,
    text: "Second.",
    keys: [],
  })) as Json;
  expect(second.revision).toBe(2);

  const history = (await work.rulesRevisions(member, "shop")) as {
    current: Json;
    revisions: Json[];
  };
  expect(history.current).toEqual(second);
  expect(history.revisions.map((r) => [r.revision, r.author])).toEqual([
    [2, "owner"],
    [1, "owner"],
  ]);

  // A member may not save; a bad key and an old base are refused with the server's codes.
  const no = await refused(work.rulesSave(member, "shop", { base: 2, text: "Mine.", keys: [] }));
  expect([no.code, no.server?.status]).toEqual(["scope.forbidden", 403]);
  const bad = await refused(
    work.rulesSave(owner, "shop", { base: 2, text: "", keys: ["No Good"] }),
  );
  expect(bad.code).toBe("request.invalid");
  expect(bad.detail).toContain(RULES_KEY_ERROR);
  const stale = await refused(work.rulesSave(owner, "shop", { base: 1, text: "Late.", keys: [] }));
  expect(stale.code).toBe("work.stale");
  expect(((await work.rulesGet(owner, "shop")) as Json).revision).toBe(2);
});
