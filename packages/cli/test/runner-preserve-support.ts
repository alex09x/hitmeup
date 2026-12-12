/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run of shop/builder served in this process, so a test can preserve
// it (Stop.preserve) or stop it while its agent works: agents that work and
// then hold (an ACP fixture, a stream-json `claude` program), and what such a
// Run leaves on this machine (its kept record and its folder).

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Stop } from "../src/host-stop.ts";
import { serveRunner } from "../src/runner.ts";
import { runDir } from "../src/runner-place.ts";
import type { Harness } from "./harness.ts";
import { agent, shop, state } from "./runner-support.ts";

type Json = Record<string, unknown>;

/** The Runner of shop/builder in this process, until it ends of itself or by `stop`; what it said. */
export function serve(h: Harness, stop: Stop): [Promise<void>, () => string] {
  const env = h.env();
  const out: string[] = [];
  env.out = (t) => out.push(t);
  env.err = (t) => out.push(t);
  env.sleep = (ms) => Bun.sleep(Math.min(ms, 100));
  return [serveRunner(env, "shop/builder", false, false, false, stop), () => out.join("")];
}

export const until = async (f: () => boolean, ms = 40_000) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error("never happened");
    await Bun.sleep(50);
  }
};

/** Whether process `pid` is still there. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The one kept record of the Runner of shop/builder, if any. */
export function keptRecord(h: Harness): Json | undefined {
  const runs = join(state(h), "runs");
  const [file] = existsSync(runs) ? readdirSync(runs) : [];
  return file === undefined
    ? undefined
    : (JSON.parse(readFileSync(join(runs, file), "utf8")) as Json);
}

/** The id of kept record `k`'s Run. */
export const runIdOf = (k: Json | undefined) => String(((k?.handoff as Json).run as Json).id);

/** The folder of Run `id` of the Runner of shop/builder. */
export const folderOf = (h: Harness, id: string) => runDir(state(h), "web", id);

/** Change the Runner policy of shop/builder. */
export function editPolicy(h: Harness, f: (c: Json) => void): void {
  const file = join(h.configDir(), "runner/shop/builder.json");
  const c = JSON.parse(readFileSync(file, "utf8")) as Json;
  f(c);
  writeFileSync(file, JSON.stringify(c));
}

/**
 * Shop with an ACP agent (the fixture) that writes index.html, adds a line to
 * README.md and commits it, writes notes.txt and its report, starts a child
 * (its pid in `child.pid`), says `held`, and holds; it notes each TERM in
 * `term` and ignores it. The remote's address.
 */
export async function acpHolding(h: Harness, checks: unknown[] = []): Promise<string> {
  const fixture = join(import.meta.dir, "fixtures/fixture-acp.ts");
  const hold = join(h.dir, "hold.sh");
  writeFileSync(
    hold,
    [
      "printf 'more\\n' >> README.md",
      "git -c user.name=a -c user.email=a@a.invalid commit -q -am 'agent commit'",
      "printf 'notes\\n' > notes.txt",
      "printf 'half done\\n' > ../report.md",
      "sleep 300 >/dev/null 2>&1 &",
      `echo $! > '${h.dir}/child.pid'`,
      `touch '${h.dir}/held'`,
      "",
    ].join("\n"),
  );
  const wrapper = join(h.dir, "run-agent.sh");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nFIXTURE_ACP_HOLD='sh ${hold}' FIXTURE_ACP_TERM='${h.dir}/term' exec '${process.execPath}' '${fixture}' "$@"\n`,
    { mode: 0o755 },
  );
  const origin = await shop(h, wrapper, checks);
  editPolicy(h, (c) => {
    c.protocol = "acp";
  });
  return origin;
}

/** Shop with a stream-json `claude` program that writes index.html and its report, says `held`, and holds. */
export async function streamHolding(h: Harness): Promise<string> {
  const bin = join(h.dir, "bin");
  mkdirSync(bin, { recursive: true });
  const program = agent(
    bin,
    "claude",
    [
      "echo '<h1>web</h1>' > index.html",
      "printf 'half done\\n' > ../report.md",
      `echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Writing."}]}}'`,
      `touch '${h.dir}/held'`,
      "sleep 300",
    ].join("\n"),
  );
  const origin = await shop(h, program, []);
  editPolicy(h, (c) => {
    c.command = [program, "-p", "--output-format", "stream-json", "--verbose"];
  });
  return origin;
}
