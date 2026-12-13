/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "@hitmeup/proto";
import { keyAgentOf } from "../src/agent-key.ts";
import { KEY_CLEANUP, keyCleanupEntries } from "../src/agent-key-cleanup.ts";
import { workerStateRoot } from "../src/agent-key-route.ts";
import { Runner } from "../src/runner.ts";
import { processStart } from "../src/runner-handover.ts";
import { noteStart } from "../src/runner-recover.ts";
import * as kept from "../src/runner-state.ts";
import { saveCatalog } from "../src/worker-catalog.ts";
import { within } from "../src/worker-scope.ts";
import { SERVICE } from "./agent-key-support.ts";
import { base, cfgFor, handoffOf } from "./runner-end-kinds-support.ts";
import { machine, until, worker } from "./runner-plan-recover-support.ts";

export const KEY = "sk-test-launch-only-value";
export const ID = "RKEY";
export const SETTING = { keychain: SERVICE, budget_usd: 200 };
export const cleanup: (() => void)[] = [];
export function closeFixtures(): void {
  for (const finish of cleanup.splice(0).reverse()) finish();
}

function putCatalog(config: string) {
  const a: Agent = {
    name: "fake-keyed",
    command: { program: "claude", args: ["-p"] },
    family: "anthropic",
    protocol: "acp",
    description: "Test agent",
    enabled: true,
    models: [{ id: "fake-model", enabled: true, description: "", aliases: [], gone: false }],
    efforts: [],
    position: 0,
    api_key: SETTING,
  };
  saveCatalog(config, {
    rev: 1,
    awaiting: [],
    revs: {},
    unconnected: {},
    catalog: {
      agents: [a],
      concurrency: { total: 1, per_agent: {} },
      effort_descriptions: {},
    },
  });
}

export function fixture() {
  const m = machine();
  const root = join(m.state, "work", ID.toLowerCase());
  const scope = join(root, "agent");
  const cwd = join(scope, "tree");
  const note = join(m.state, KEY_CLEANUP, `${ID.toLowerCase()}.json`);
  const program = join(m.dir, "claude");
  const security = join(m.dir, "security");
  const lookups = join(m.dir, "lookups");
  const value = join(m.dir, "test-value");
  const marker = join(m.dir, "started");
  const observed = join(m.dir, "startup-note");
  const home = join(workerStateRoot(m.configDir), "agent-home", "fake-keyed");
  const report = join(scope, "report.md");
  const handoff = handoffOf(ID, "build", []);
  writeFileSync(value, KEY);
  putCatalog(m.configDir);
  const securityScript = (check = "") =>
    writeFileSync(
      security,
      `#!/bin/sh
printf '%s\\n' "$*" >> '${lookups}'
[ "$1" = find-generic-password ] && [ "$2" = -s ] && [ "$3" = '${SERVICE}' ] && [ "$4" = -w ] || exit 2
${check}
cat '${value}'
echo
`,
      { mode: 0o700 },
    );
  securityScript();
  const script = (body: string) =>
    writeFileSync(
      program,
      `#!/bin/sh
cp '${note}' '${observed}'
printf 'report %s\\n' "$ANTHROPIC_API_KEY" > ../report.md
mkdir -p ../agent
printf 'output %s\\n' "$ANTHROPIC_API_KEY" > ../agent/stdout.txt
printf 'checkout file\\n' > file.txt
${body}
`,
      { mode: 0o700 },
    );
  const queued: kept.Kept = {
    handoff,
    end_key: "end-key",
    end: null,
    push_refusals: 0,
    last_push_refusal: null,
  };
  function runner(keyed = true, acp = false) {
    const w = worker(m);
    cleanup.push(w.close);
    const cfg = cfgFor([program, "-p"], []);
    const env = {
      ...w.r.env,
      var: (n: string) => (n === "HMU_WORKER_RECOVER_ONLY" ? "1" : undefined),
    };
    const r = new Runner(
      env,
      w.r.own,
      w.stop,
      w.r.addr,
      cfg,
      m.state,
      false,
      w.r.lock,
      false,
      security,
    );
    const key = keyAgentOf("fake-keyed", SETTING, workerStateRoot(m.configDir), {
      programs: { security },
      switchOff: () => {},
    });
    const as = <T>(f: () => Promise<T>) =>
      within(
        {
          agentId: "A",
          policy: join(m.dir, "policy.json"),
          state: m.state,
          router: {
            choose: async () => ({
              argv: cfg.command,
              acp,
              ...(keyed ? { key, release: () => key.forget() } : {}),
            }),
            blocked: async () => undefined,
          },
        },
        f,
      );
    return { ...w, as, r, pass: () => as(() => r.pass()) };
  }
  return {
    m,
    root,
    scope,
    cwd,
    note,
    program,
    security,
    lookups,
    value,
    marker,
    observed,
    home,
    report,
    handoff,
    queued,
    securityScript,
    script,
    runner,
  };
}

/** Crash the owner of an actual Job.agent, leaving its separate process group alive. */
export async function crash(t: ReturnType<typeof fixture>, body: string) {
  t.script(body);
  mkdirSync(t.cwd, { recursive: true });
  noteStart(t.scope, base);
  kept.keep(t.m.state, t.queued);
  const src = join(import.meta.dir, "../src");
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { Job } from ${JSON.stringify(join(src, "runner-job.ts"))};
    import { keyAgentOf } from ${JSON.stringify(join(src, "agent-key.ts"))};
    const p = JSON.parse(process.env.HMU_TEST_JOB);
    const key = keyAgentOf("fake-keyed", p.setting, p.home, {
      programs: { security: p.security }, switchOff() {},
    });
    const job = new Job({ cfg: { max_output_bytes: 100000 }, state: p.state,
      handoff: p.handoff, key, cancel: new Promise(() => {}), managed: false });
    await job.agent([p.program, "-p"], p.cwd, undefined, 60000, []);
  `,
    ],
    {
      env: {
        ...process.env,
        HMU_TEST_JOB: JSON.stringify({
          setting: SETTING,
          home: workerStateRoot(t.m.configDir),
          security: t.security,
          state: t.m.state,
          handoff: t.handoff,
          program: t.program,
          cwd: t.cwd,
        }),
      },
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  cleanup.push(() => child.kill("SIGKILL"));
  await until(() => existsSync(t.marker), 5000);
  const entry = keyCleanupEntries(t.m.state)[0];
  const record = entry !== undefined && "record" in entry ? entry.record : undefined;
  if (record === undefined || record.process === null)
    throw new Error("the live launch note is missing");
  const group = record.process;
  cleanup.push(() => {
    if (processStart(group.pid) === group.start) process.kill(-group.pgid, "SIGKILL");
  });
  child.kill("SIGKILL");
  await child.exited;
  return { record, group };
}
