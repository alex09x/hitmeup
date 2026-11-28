/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An archived project is not listed: nothing in it opens any more.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store";
import { testServer } from "./support.ts";
import { call, login, ok } from "./team.ts";

test("an archived project leaves the project list", async () => {
  const srv = testServer();
  const [alex] = login(srv, "alex");
  const old = await ok(call(srv, "POST", "/v1/projects", alex, { name: "old" }));
  await ok(call(srv, "POST", "/v1/projects", alex, { name: "main" }));
  write(srv.db, (c) =>
    c.query("UPDATE projects SET state='archived' WHERE id=?1").run(String(old.id)),
  );
  const v = await ok(call(srv, "GET", "/v1/projects", alex));
  expect(v.items?.map((x) => x.name)).toEqual(["main"]);
});
