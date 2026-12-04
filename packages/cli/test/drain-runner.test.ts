/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu runner` under a drain, against a real server, a real git remote and a
// stub agent: a drain takes no new claim, a Run already going is not cut and
// is settled as without it, and a real stop still cuts the Run.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import { serveRunner } from "../src/runner.ts";
import { runnerConfigPath } from "../src/runner-config.ts";
import { within } from "../src/worker-scope.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, results, shop, ticket } from "./runner-support.ts";

setDefaultTimeout(90_000);

const checks = () => [["test", "-f", "index.html"]];

/** The Runner of shop/builder, until it ends of itself or by `stop`. */
function serve(h: Harness, stop: Stop): [Promise<void>, () => string] {
  const env = h.env();
  // Its own output: the harness's is what the test's commands read.
  const out: string[] = [];
  env.out = (t) => out.push(t);
  env.err = (t) => out.push(t);
  env.sleep = (ms) => Bun.sleep(Math.min(ms, 100));
  return [serveRunner(env, "shop/builder", false, false, false, stop), () => out.join("")];
}

const until = async (f: () => boolean) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > 40_000) throw new Error("never happened");
    await Bun.sleep(50);
  }
};

/** The agent says `started`, waits for `go`, then writes its page. */
const waiting = (h: Harness) =>
  agent(
    h.dir,
    "agent-wait",
    `touch ${h.dir}/started; while [ ! -f ${h.dir}/go ]; do sleep 0.05; done; echo '<h1>web</h1>' > index.html`,
  );

test("a runner that is draining claims nothing and returns", async () => {
  const h = await Harness.start();
  const origin = await shop(h, waiting(h), checks());
  const stop = new Stop(false);
  stop.drain();
  const [done, said] = serve(h, stop);
  await done;
  expect((await ticket(h)).state).toBe("ready");
  expect(existsSync(join(h.dir, "started"))).toBe(false);
  expect(results(origin)).toEqual([]);
  expect(said()).toContain("drained: the runner takes no new work");
});

test("a drain that arrives while the route check is pending claims nothing", async () => {
  const h = await Harness.start();
  const origin = await shop(h, waiting(h), checks());
  const stop = new Stop(false);
  const env = h.env();
  const out: string[] = [];
  env.out = (t) => out.push(t);
  env.err = (t) => out.push(t);
  env.sleep = (ms) => Bun.sleep(Math.min(ms, 100));
  let asked = 0;
  const slot = {
    agentId: "unused",
    policy: runnerConfigPath(env.configDir, "shop", "builder"),
    state: join(h.dir, "slot-state"),
    router: {
      choose: () => Promise.reject(new Error("a Run was chosen after the drain")),
      blocked: async () => {
        asked++;
        await Bun.sleep(100);
        stop.drain();
        return undefined;
      },
    },
  };
  await within(slot, () => serveRunner(env, "shop/builder", false, false, false, stop));
  expect(asked).toBe(1);
  expect((await ticket(h)).state).toBe("ready");
  expect(existsSync(join(h.dir, "started"))).toBe(false);
  expect(results(origin)).toEqual([]);
  expect(out.join("")).toContain("drained: the runner takes no new work");
});

test("a drain during a Run lets it finish and be recorded, and the next Ticket waits", async () => {
  const h = await Harness.start();
  const origin = await shop(h, waiting(h), checks());
  await ok(h, [
    "-p",
    "shop",
    "ticket",
    "new",
    "site",
    "Write",
    "more",
    "-c",
    "more",
    "--profile",
    "web",
  ]);
  await ok(h, ["-p", "shop", "ticket", "move", "site#2", "ready"]);
  const stop = new Stop(false);
  const [done, said] = serve(h, stop);
  await until(() => existsSync(join(h.dir, "started")));
  stop.drain();
  // The Run is not cut by the drain: it still goes on.
  await Bun.sleep(300);
  expect(results(origin)).toEqual([]);
  writeFileSync(join(h.dir, "go"), "");
  await done;
  expect(said()).toContain("ended; the Ticket is in review");
  expect((await ticket(h)).state).toBe("review");
  expect(results(origin).length).toBe(1);
  // The other Ready Ticket was not taken.
  const second = JSON.parse(
    await ok(h, ["-p", "shop", "--json", "ticket", "show", "site#2"]),
  ) as Record<string, unknown>;
  expect(second.state).toBe("ready");
  expect(said()).toContain("drained: the runner takes no new work");
});

test("a stop during a Run still cuts it", async () => {
  const h = await Harness.start();
  const origin = await shop(h, waiting(h), checks());
  const stop = new Stop(false);
  const [done, said] = serve(h, stop);
  await until(() => existsSync(join(h.dir, "started")));
  stop.drain();
  stop.trigger();
  await done;
  expect(said()).not.toContain("ended; the Ticket is in review");
  expect((await ticket(h)).state).not.toBe("review");
  expect(results(origin)).toEqual([]);
});
