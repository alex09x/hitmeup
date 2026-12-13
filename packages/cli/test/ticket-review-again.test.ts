/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu ticket review-again NAME` calls the review-again action once and
// reports it; a refusal of the server fails the command and shows the reason.

import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Env, EXIT_ERROR, EXIT_OK, run } from "../src/index.ts";

interface Seen {
  method: string;
  path: string;
  body: unknown;
}
const seen: Seen[] = [];
let refuse = false;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const text = await req.text();
    seen.push({ method: req.method, path: u.pathname, body: text ? JSON.parse(text) : undefined });
    if (u.pathname.endsWith("/review-again")) {
      if (refuse) {
        return Response.json(
          {
            error: {
              code: "work.move_refused",
              message: "Only a Ticket in Review can be reviewed again.",
            },
          },
          { status: 422 },
        );
      }
      return Response.json({ name: "site#1", state: "review", rev: 8 });
    }
    return Response.json({ name: "site#1", state: "review", rev: 7 });
  },
});
afterAll(() => server.stop(true));

let out = "";
let errText = "";
const dir = mkdtempSync(join(tmpdir(), "hmu-review-again-"));
const env = (): Env => ({
  configDir: dir,
  out: (s) => {
    out += s;
  },
  err: (s) => {
    errText += s;
  },
  write: (b) => {
    out += new TextDecoder().decode(b);
  },
  var: (k) =>
    ({ HMU_TOKEN: "t", HMU_SERVER: `http://127.0.0.1:${server.port}`, HMU_PROJECT: "shop" })[k],
  openUrl: () => false,
  sleep: async () => {},
  hostname: "laptop",
  prompt: () => undefined,
  now: () => 0,
});
const hmu = (...args: string[]) => run(args, env());
const again = () => seen.filter((s) => s.path.endsWith("/review-again"));

beforeEach(() => {
  out = "";
  errText = "";
  seen.length = 0;
  refuse = false;
});

test("review-again calls the action once for the Ticket and reports success", async () => {
  expect(await hmu("ticket", "review-again", "site#1", "--if-rev", "7")).toBe(EXIT_OK);
  expect(again()).toEqual([
    {
      method: "POST",
      path: "/v1/projects/shop/requests/site/tickets/1/review-again",
      body: { if_rev: 7 },
    },
  ]);
  expect(out).toBe("site#1: review of the current candidate is scheduled\n");
});

test("without --if-rev the Ticket's revision is read first", async () => {
  expect(await hmu("ticket", "review-again", "site#1")).toBe(EXIT_OK);
  expect(again()).toHaveLength(1);
  expect(again()[0]?.body).toEqual({ if_rev: 7 });
});

test("a refusal fails the command and shows the reason", async () => {
  refuse = true;
  expect(await hmu("ticket", "review-again", "site#1", "--if-rev", "7")).toBe(EXIT_ERROR);
  expect(errText).toContain("Only a Ticket in Review can be reviewed again.");
  expect(out).toBe("");
});
