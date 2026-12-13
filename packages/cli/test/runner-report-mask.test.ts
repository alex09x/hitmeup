/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type activity, forgetSecret, registerSecret } from "@hitmeup/proto";
import type { KeyAgent } from "../src/agent-key.ts";
import type { Runner } from "../src/runner.ts";
import { watch } from "../src/runner-detach.ts";
import { FORMAT, readRecord, writeRecord } from "../src/runner-handover.ts";
import { Job } from "../src/runner-job.ts";
import { closeDir, openDir, readReport } from "../src/runner-report.ts";
import { settle } from "../src/runner-settle.ts";
import { type Kept, keep } from "../src/runner-state.ts";
import { never, setup } from "./detach-helpers.ts";

const SECRET = "Q7!";

const adapter = String.raw`
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const value = process.env.FAKE_VALUE;
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") send({ id, result: { sessionId: "fake", configOptions: [] } });
  if (method === "session/prompt") {
    for (const text of ["stdout ", value.slice(0, 1), value.slice(1) + " " + value]) {
      send({
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
      });
    }
    writeFileSync("../report.md", "first line " + value + "\nsecond line " + value + "\n");
    process.stderr.write("stderr " + value + "\n", () => {
      send({ id, error: { code: -32603, message: "agent error " + value } });
    });
  }
}
`;

test("a failed agent's registered value is masked in the Done, activity, Run report and journal", async () => {
  const s = setup();
  registerSecret(SECRET);
  try {
    const entries: activity.Entry[] = [];
    const job = new Job({
      ...s.job.j,
      cfg: { ...s.job.cfg, protocol: "acp" },
      activity: (_, batch) => entries.push(...batch),
    });
    const done = await job.agent([process.execPath, "-e", adapter], s.cwd, "go", 5000, [
      ["FAKE_VALUE", SECRET],
    ]);
    expect(done.exit).toBe(1);
    expect(done.tail(500)).toBe("stdout *** ***\nstderr ***");
    expect(done.why("agent")).toContain("agent error ***");
    expect(
      entries.some(({ title, output }) => title === "stdout *** ***" && output === title),
    ).toBe(true);
    expect(JSON.stringify(entries)).not.toContain(SECRET);
    const dir = openDir(dirname(s.cwd));
    try {
      expect(readReport(dir)).toBe("first line ***\nsecond line ***\n");
    } finally {
      closeDir(dir);
    }

    const kept: Kept = {
      handoff: s.handoff,
      end_key: "test-end",
      end: {
        failed: done.why("agent"),
        // Pass the raw report to exercise the two final boundaries independently.
        report: readFileSync(join(dirname(s.cwd), "report.md"), "utf8"),
      },
      push_refusals: 0,
      last_push_refusal: null,
    };
    keep(s.state, kept);
    const journal = readFileSync(join(s.state, "runs", "R1.json"), "utf8");
    expect(journal).not.toContain(SECRET);
    expect(JSON.parse(journal).end.report).toBe("first line ***\nsecond line ***\n");

    let sent: unknown;
    const runner = {
      env: { configDir: s.state },
      state: s.state,
      project: "/v1/projects/test",
      stop: { isSet: false, stopped: () => never },
      endsAfter: () => {},
      own: {
        client: {
          call: async (_method: string, _path: string, { body }: { body: unknown }) => {
            sent = body;
            throw new Error("test server disconnected");
          },
        },
      },
    } as unknown as Runner;
    await expect(settle(runner, kept)).rejects.toThrow("test server disconnected");
    expect(sent).toMatchObject({ report: "first line ***\nsecond line ***\n", key: "test-end" });
    expect(JSON.stringify(sent)).not.toContain(SECRET);
  } finally {
    forgetSecret(SECRET);
    rmSync(s.state, { recursive: true, force: true });
  }
});

test("the handover writer masks argv and the waiter masks older output files", async () => {
  const s = setup();
  registerSecret(SECRET);
  try {
    const dir = dirname(s.cwd);
    const files = {
      stdin: "/dev/null",
      stdout: join(dir, "stdout"),
      stderr: join(dir, "stderr"),
      exit: join(dir, "exit"),
    };
    const started = Date.now();
    const path = writeRecord(dir, {
      format: FORMAT,
      run: "R1",
      pid: process.pid,
      pgid: process.pid,
      start: "exited",
      cwd: s.cwd,
      files,
      started,
      deadline: started + 5000,
      max_output: 1000,
      kind: "none",
      argv: ["program", `prompt ${SECRET}`],
    });
    expect(readFileSync(path, "utf8")).not.toContain(SECRET);
    const record = readRecord(path);
    if (record === undefined) throw new Error("missing handover record");
    expect(record.argv).toEqual(["program", "prompt ***"]);
    writeFileSync(files.stdout, `stdout ${SECRET}\n`);
    writeFileSync(files.stderr, `stderr ${SECRET}\n`);
    writeFileSync(files.exit, "1\n");
    const done = await watch(record, { cancel: never, release: new Promise<void>(() => {}) });
    expect(done.tail(500)).toBe("stdout ***\nstderr ***");
  } finally {
    forgetSecret(SECRET);
    rmSync(s.state, { recursive: true, force: true });
  }
});

test("a protected stream agent keeps its output in pipes and still reports activity", async () => {
  const s = setup();
  registerSecret(SECRET);
  try {
    const command = join(s.state, "claude");
    writeFileSync(
      command,
      String.raw`#!/bin/sh
printf '{"type":"assistant","message":{"content":[{"type":"text","text":"stdout %s"}]}}\n' "$FAKE_VALUE"
printf 'stderr %s\n' "$FAKE_VALUE" >&2
exit 1
`,
      { mode: 0o700 },
    );
    const entries: activity.Entry[] = [];
    // Only a Run whose agent holds a key stays in pipes (a subscription agent of another Run
    // keeps its detached start): the key agent is a stand-in that hands out the secret.
    const key: KeyAgent = {
      root: s.state,
      agent: "api-stand-in",
      service: "hitmeup-stand-in",
      launch: async () => ({
        credential: SECRET,
        set: [["FAKE_VALUE", SECRET]],
        home: "",
        mask: async () => {},
        after: async () => true,
      }),
      forget: () => {},
    };
    const job = new Job({ ...s.job.j, key, activity: (_, batch) => entries.push(...batch) });
    const done = await job.agent([command, "stream-json"], s.cwd, undefined, 5000, []);
    expect(done.exit).toBe(1);
    expect(done.tail(500)).toBe("stdout ***\nstderr ***");
    expect(entries.some(({ title }) => title === "stdout ***")).toBe(true);
    expect(job.canHandOver([command, "stream-json"])).toBe(false);
    expect(existsSync(s.record)).toBe(false);
    expect(existsSync(join(dirname(s.cwd), "agent-output.jsonl"))).toBe(false);
    expect(existsSync(join(dirname(s.record), "stderr.txt"))).toBe(false);
  } finally {
    forgetSecret(SECRET);
    rmSync(s.state, { recursive: true, force: true });
  }
});
