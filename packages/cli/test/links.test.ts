/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Links and seats, as the Rust tests of links_seats.rs check them, and the
// approve flow against a recording server.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Env, EXIT_OK, run } from "../src/index.ts";
import { approvePath, pick } from "../src/links.ts";

describe("seats", () => {
  test("a seat is approved by its id or a name only one has", () => {
    const items = [
      { principal: "P1", name: "alex" },
      { principal: "P2", name: "alex" },
      { principal: "P3", name: "bob" },
      { principal: "P4", name: "P3" },
    ];
    expect(pick(items, "bob")).toMatchObject({ principal: "P3" });
    expect(pick(items, "P2")).toMatchObject({ principal: "P2" });
    // An exact id wins over a name that looks like it.
    expect(pick(items, "P3")).toMatchObject({ principal: "P3" });
    expect(() => pick(items, "alex")).toThrow(
      /2 seats named alex wait; approve one by its id: P1, P2/,
    );
    expect(() => pick(items, "carol")).toThrow(/no seat of carol/);
  });

  test("an approval goes to the link the seat was listed on", () => {
    const list = { link: "01J5Z3K8M2N4P6Q8R0S2T4V6W8", group: "G", items: [] };
    expect(approvePath("/v1/projects/shop/links", list, "#review")).toBe(
      "/v1/projects/shop/links/01J5Z3K8M2N4P6Q8R0S2T4V6W8/seats/review/approve",
    );
    for (const bad of [
      {},
      { link: "" },
      { link: "a/b" },
      { link: 7 },
      { link: "home" },
      { link: "01j5z3k8m2n4p6q8r0s2t4v6w8" },
      { link: "01JL1NK0000000000000000000" },
      { link: "81J5Z3K8M2N4P6Q8R0S2T4V6W8" },
    ]) {
      expect(() => approvePath("/v1/projects/shop/links", bad, "#review")).toThrow();
    }
  });
});

describe("link commands", () => {
  const seen: { method: string; path: string; body: unknown }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const text = await req.text();
      seen.push({
        method: req.method,
        path: u.pathname,
        body: text ? JSON.parse(text) : undefined,
      });
      if (req.method === "GET" && u.pathname.endsWith("/seats/review")) {
        return Response.json({
          link: "01J5Z3K8M2N4P6Q8R0S2T4V6W8",
          items: [{ principal: "P9", name: "carol", grant_epoch: 2, approval_gen: 5 }],
        });
      }
      return Response.json({ ok: true });
    },
  });
  afterAll(() => server.stop(true));
  let out = "";
  let err = "";
  const env: Env = {
    configDir: mkdtempSync(join(tmpdir(), "hmu-links-")),
    out: (s) => {
      out += s;
    },
    err: (s) => {
      err += s;
    },
    write: () => {},
    var: (k) =>
      ({ HMU_TOKEN: "t", HMU_SERVER: `http://127.0.0.1:${server.port}`, HMU_PROJECT: "shop" })[k],
    openUrl: () => false,
    sleep: async () => {},
    hostname: "laptop",
    prompt: () => undefined,
    now: () => 0,
  };

  test("approve names the grant and generation listed, on the listed link", async () => {
    expect(await run(["link", "approve", "vendor", "#review", "@carol"], env)).toBe(EXIT_OK);
    expect(seen.at(-1)).toEqual({
      method: "POST",
      path: "/v1/projects/shop/links/01J5Z3K8M2N4P6Q8R0S2T4V6W8/seats/review/approve",
      body: { principal: "P9", grant_epoch: 2, approval_gen: 5 },
    });
    expect(out).toBe("approved: carol may post in #review\n");
  });

  test("only a name goes into the path; seats say what they allow", async () => {
    for (const bad of ["a/b", "a?x", "a#b", "..", "a b"]) {
      err = "";
      expect(await run(["link", "waiting", bad, "#review"], env)).toBe(1);
      expect(err).toContain("is not a name");
    }
    out = "";
    await run(["link", "seats", "vendor", "#review", "--max", "3", "--approve-each"], env);
    expect(seen.at(-1)?.body).toEqual({ group: "#review", max_seats: 3, approval: "owner" });
    expect(out).toBe(
      "vendor may seat up to 3 of its people in #review; each waits for you: hmu link waiting vendor '#review'\n",
    );
  });
});
