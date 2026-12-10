/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker adopt` signed in as a plain member: the server says scope.forbidden,
// and the CLI names the missing right and the way out. Code and exit status stay.

import { expect, setDefaultTimeout, test } from "bun:test";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import * as creds from "../src/creds.ts";
import { EXIT_ERROR } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { setup } from "./worker-team-support.ts";

setDefaultTimeout(120_000);

const ADOPT = ["worker", "adopt", "shop", "--repo", "web", "--template", "web", "--group", "dev"];

test("adopt as a member says which right is missing and what to do", async () => {
  const h = await Harness.start();
  await setup(h);
  const alex = creds.load(h.configDir());
  if (alex === undefined) throw new Error("not logged in");
  const bob = await h.tokenFor("bob");
  const acc = accountByUsername(h.srv.db, "bob");
  if (acc === null) throw new Error("no bob");
  const project = (await (
    await fetch(`${h.srv.url}/v1/projects/shop`, {
      headers: { "Hmu-Version": "1", authorization: `Bearer ${alex.token}` },
    })
  ).json()) as { id: string };
  h.srv.addProjectMember(project.id, acc, "member");
  creds.save(h.configDir(), { ...alex, token: bob, username: "bob" });
  expect(await h.run(ADOPT)).toBe(EXIT_ERROR);
  const said = h.err.take();
  expect(said).toContain("scope.forbidden");
  expect(said).toContain("admin or owner");
  expect(said).toContain("Settings -> Team as the project owner");
});
