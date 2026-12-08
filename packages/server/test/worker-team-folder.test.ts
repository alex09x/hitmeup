/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The working folder of a GitHub project is a path on the owner's machine: the
// worker-team API shows it only where it shows the repository URL, never to an
// ordinary member or to the owner of another machine.

import { expect, test } from "bun:test";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { getAuth, testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";
import { project, setup, teamMachine } from "./worker.ts";

const PATH = "/v1/projects/alpha/worker-team";
const FOLDER = "/Users/owner/Documents/workspace/shop";

test("the machine folder is shown only to those who see the repository URL", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const [other, otherId] = login(s, "other");
  const [member, memberId] = login(s, "member");
  const a = await project(s, owner, "alpha");
  const admin = accountById(s.db, otherId);
  const reader = accountById(s.db, memberId);
  if (admin === null || reader === null) throw new Error("accounts");
  s.addProjectMember(a, admin, "admin");
  s.addProjectMember(a, reader, "member");
  const [id, token] = await teamMachine(s, owner, 51);
  const body = setup(id) as { repo: Json };
  body.repo = {
    ...body.repo,
    github: "https://github.com/Acme/Shop.git",
    folder: FOLDER,
    landing: "pr_green",
  };
  const repoOf = (v: Json) => v.repo as Json;
  const link = { github: "https://github.com/acme/shop", landing: "pr_green" };

  // The machine's owner: the answer to the save, the project's team and the machine's own list.
  const saved = await ok(call(s, "PUT", PATH, owner, body));
  expect(repoOf(saved)).toMatchObject({ ...link, folder: FOLDER, url: body.repo.url });
  const mine = await ok(getAuth(s, PATH, owner));
  expect(repoOf(mine)).toMatchObject({ ...link, folder: FOLDER, url: body.repo.url });
  const grants = (await ok(getAuth(s, "/v1/worker/grants", token))).items as Json[];
  expect(repoOf(grants[0] as Json)).toMatchObject({ ...link, folder: FOLDER });

  // Another admin (the owner of another machine) and an ordinary member see no url and no folder.
  for (const who of [other, member]) {
    const v = await ok(getAuth(s, PATH, who));
    expect(repoOf(v).url).toBeUndefined();
    expect(repoOf(v).folder).toBeUndefined();
    expect(repoOf(v)).toMatchObject(link);
    expect(JSON.stringify(v)).not.toContain(FOLDER);
    expect(JSON.stringify(v)).not.toContain("Documents");
  }
  // The admin's list of repositories names the URL but not another machine's folder.
  const listed = ((await ok(getAuth(s, PATH, other))).available_repos as Json[])[0] as Json;
  expect(listed.url).toBe(body.repo.url);
  expect(listed).toMatchObject(link);
  expect(listed.folder).toBeUndefined();
  const own = ((mine.available_repos as Json[])[0] ?? {}) as Json;
  expect(own.folder).toBe(FOLDER);
  // The same holds when the repository has a folder and nothing else of the link.
  const only = { ...body, repo: { ...body.repo, github: null, landing: null } };
  await ok(call(s, "PUT", PATH, owner, only));
  const v = await ok(getAuth(s, PATH, member));
  expect(repoOf(v).folder).toBeUndefined();
  expect(JSON.stringify(v)).not.toContain(FOLDER);
  expect(repoOf(v).github).toBeUndefined();
});
