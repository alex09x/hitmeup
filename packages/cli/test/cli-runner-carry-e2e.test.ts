/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Runner whose worker state holds a carry-over of the Ticket it claims
// delivers that saved work as its own Run: the end goes once, with the new
// Run's own key and fence, and the carry-over is marked taken.

import { expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Socket } from "bun";
import { EXIT_OK } from "../src/index.ts";
import { listSalvaged, salvageRoot } from "../src/salvage.ts";
import { carryOver, git, savedRun } from "./carry-over-support.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, pass, point, shop, state, ticket } from "./runner-support.ts";

setDefaultTimeout(90_000);

type Json = Record<string, unknown>;

/** A forwarder to `server` that keeps every request a client sends: [method, path, body]. */
function sniffer(server: string) {
  const [host, port] = server
    .replace(/^http:\/\//, "")
    .replace(/\/$/, "")
    .split(":");
  const sent: Buffer[] = [];
  type Side = { up?: Socket<unknown>; queued: Uint8Array[]; i: number };
  const listener = Bun.listen<Side>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(c) {
        c.data = { queued: [], i: sent.push(Buffer.alloc(0)) - 1 };
        Bun.connect({
          hostname: host ?? "127.0.0.1",
          port: Number(port),
          socket: {
            open(up) {
              c.data.up = up;
              for (const b of c.data.queued.splice(0)) up.write(b);
            },
            data(_, b) {
              c.write(b);
            },
            close() {
              c.end();
            },
            error() {
              c.end();
            },
          },
        }).catch(() => c.end());
      },
      data(c, b) {
        const i = c.data.i;
        sent[i] = Buffer.concat([sent[i] ?? Buffer.alloc(0), Buffer.from(b)]);
        if (c.data.up === undefined) c.data.queued.push(new Uint8Array(b));
        else c.data.up.write(b);
      },
      close(c) {
        c.data.up?.end();
      },
    },
  });
  const requests = (): [string, string, string][] => {
    const out: [string, string, string][] = [];
    for (const conn of sent) {
      let rest = conn;
      for (;;) {
        const end = rest.indexOf("\r\n\r\n");
        if (end < 0) break;
        const head = rest.subarray(0, end).toString("latin1").split("\r\n");
        const [method, path] = (head[0] ?? "").split(" ");
        const len = Number(
          head.find((l) => l.toLowerCase().startsWith("content-length:"))?.split(":")[1] ?? 0,
        );
        out.push([method ?? "", path ?? "", rest.subarray(end + 4, end + 4 + len).toString()]);
        rest = rest.subarray(end + 4 + len);
      }
    }
    return out;
  };
  return { url: `http://127.0.0.1:${listener.port}`, requests, stop: () => listener.stop(true) };
}

test("the next Run of the Ticket delivers the carry-over with its own end key and fence, once", async () => {
  const h = await Harness.start();
  // The agent finds the earlier agent's file and adds to it.
  const bin = agent(h.dir, "agent-carry", "echo 'added now' >> earlier.txt");
  const origin = await shop(h, bin, []);
  const t = await ticket(h);
  const start = git(h.dir, ["--git-dir", origin, "rev-parse", "refs/heads/main"]);
  const saved = await savedRun(h.dir, origin, {
    files: { "earlier.txt": "written before\n" },
    report: "half done\n",
    subject: String(t.id),
  });
  carryOver(salvageRoot(h.configDir()), saved, start, String(t.id));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  try {
    // The end is kept and the result pushed, then the Runner ends as a crash would.
    const [first] = await pass(h, { HMU_RUNNER_ENDS_AFTER: "pushed" });
    expect(first).not.toBe(EXIT_OK);
    expect(h.err.take()).toContain("ended after pushed");
    const runs = join(state(h), "runs");
    const [file] = readdirSync(runs);
    const k = JSON.parse(readFileSync(join(runs, file ?? ""), "utf8")) as Json;
    const run = (k.handoff as Json).run as Json;
    expect(run.id).not.toBe("R-OLD");
    const [code] = await pass(h);
    expect(code).toBe(EXIT_OK);
    const ends = s.requests().filter(([m, p]) => m === "POST" && p.endsWith("/end"));
    expect(ends.length).toBe(1);
    const [, path, body] = ends[0] ?? ["", "", "{}"];
    expect(path).toContain(`/runs/${String(run.id)}/end`);
    const sentEnd = JSON.parse(body) as Json;
    expect(sentEnd.key).toBe(k.end_key);
    expect(sentEnd.fence).toBe(run.fence);
    const head = String(((k.end as Json).result as Json).head_sha);
    expect(git(h.dir, ["--git-dir", origin, "show", `${head}:earlier.txt`])).toBe(
      "written before\nadded now",
    );
  } finally {
    point(h, server);
    s.stop();
  }
  expect((await ticket(h)).state).toBe("review");
  expect(listSalvaged(salvageRoot(h.configDir()))[0]?.note?.used_by).toBe(
    JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", "site#1"])).candidate,
  );
});

test("a Run that took the carry-over and crashed before its end is done again with it, not ended as interrupted", async () => {
  const h = await Harness.start();
  const bin = agent(h.dir, "agent-crash", "echo 'added now' >> earlier.txt");
  const origin = await shop(h, bin, []);
  const t = await ticket(h);
  const start = git(h.dir, ["--git-dir", origin, "rev-parse", "refs/heads/main"]);
  const saved = await savedRun(h.dir, origin, {
    files: { "earlier.txt": "written before\n" },
    report: "half done\n",
    subject: String(t.id),
  });
  const root = salvageRoot(h.configDir());
  carryOver(root, saved, start, String(t.id));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  try {
    // The agent ran with the carry-over; the Runner ends before the end is kept, as a crash would.
    const [first] = await pass(h, { HMU_RUNNER_ENDS_AFTER: "built" });
    expect(first).not.toBe(EXIT_OK);
    expect(h.err.take()).toContain("ended after built");
    const runs = join(state(h), "runs");
    const [file] = readdirSync(runs);
    const k = JSON.parse(readFileSync(join(runs, file ?? ""), "utf8")) as Json;
    expect(k.end).toBeNull();
    const run = (k.handoff as Json).run as Json;
    expect(listSalvaged(root)[0]?.note?.used_by).toBe(String(run.id));
    const [code, out] = await pass(h);
    expect(code).toBe(EXIT_OK);
    expect(out).toContain("it is done again with the carry-over it took");
    const ends = s.requests().filter(([m, p]) => m === "POST" && p.endsWith("/end"));
    expect(ends.length).toBe(1);
    const [, path, body] = ends[0] ?? ["", "", "{}"];
    expect(path).toContain(`/runs/${String(run.id)}/end`);
    const sentEnd = JSON.parse(body) as Json;
    expect(sentEnd.failed).toBeUndefined();
    expect(sentEnd.key).toBe(k.end_key);
    expect(sentEnd.fence).toBe(run.fence);
    const head = String((sentEnd.result as Json).head_sha);
    expect(git(h.dir, ["--git-dir", origin, "show", `${head}:earlier.txt`])).toBe(
      "written before\nadded now",
    );
  } finally {
    point(h, server);
    s.stop();
  }
  expect((await ticket(h)).state).toBe("review");
});
