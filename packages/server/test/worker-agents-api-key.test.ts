/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The API-key setting of a catalog agent through the server's agent API.

import { expect, test } from "bun:test";
import { ACP, agent, agentsPath, at, machineOf, named, sessionOf } from "./catalog.ts";
import { testServer } from "./support.ts";
import { call, type Json, login, ok } from "./team.ts";

test("c1: an api_key setting round-trips through create, update, show, import and the machine", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 33);
  const key = { keychain: "hitmeup-test", budget_usd: 150, expires_at: 1800000000 };
  let c = await ok(
    call(s, "POST", agentsPath(m), owner, at(0, { ...agent("api-one", ACP, []), api_key: key })),
  );
  expect(named(c, "api-one").api_key).toEqual(key);
  expect(named(await ok(call(s, "GET", agentsPath(m), owner)), "api-one").api_key).toEqual(key);
  const machine = await sessionOf(s, m);
  const seen = await ok(call(s, "GET", "/v1/worker/agents", machine));
  expect(named(seen, "api-one").api_key).toEqual(key);
  const next = { keychain: "hitmeup-test", budget_usd: 90 };
  c = await ok(
    call(
      s,
      "PUT",
      agentsPath(m, "/api-one"),
      owner,
      at(c.rev, { ...agent("api-one", ACP, []), api_key: next }),
    ),
  );
  expect(named(c, "api-one").api_key).toEqual(next);
  const bad = await call(
    s,
    "PUT",
    agentsPath(m, "/api-one"),
    owner,
    at(c.rev, { ...agent("api-one", ACP, []), api_key: { keychain: "plain" } }),
  );
  expect(bad.status).toBe(400);
  const imp = await ok(
    call(s, "POST", "/v1/worker/agents/import", machine, {
      agents: [
        {
          ...agent("api-two", ACP, []),
          position: 1,
          protocol: "acp",
          api_key: { keychain: "hitmeup-two", budget_usd: 200 },
        },
      ],
      concurrency: { total: 2, per_agent: { "api-two": 1 } },
    }),
  );
  expect(named(imp, "api-two").api_key).toEqual({ keychain: "hitmeup-two", budget_usd: 200 });
});

test("an update that leaves api_key out keeps it; null removes it", async () => {
  const s = testServer();
  const [owner] = login(s, "owner");
  const m = await machineOf(s, owner, 34);
  const key = { keychain: "hitmeup-keep", budget_usd: 200 };
  let c = await ok(
    call(s, "POST", agentsPath(m), owner, at(0, { ...agent("api-k", ACP, []), api_key: key })),
  );
  const put = (body: Json) => ok(call(s, "PUT", agentsPath(m, "/api-k"), owner, at(c.rev, body)));
  c = await put({ ...agent("api-k", ACP, []), description: "edited" });
  expect(named(c, "api-k").api_key).toEqual(key);
  c = await put({ ...agent("api-k", ACP, []), api_key: null });
  expect(named(c, "api-k").api_key).toBeUndefined();
});
