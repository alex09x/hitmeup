/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A hosted run's answer is kept on disk until its message is acked
// (crates/hmu/tests/cli_host_restart.rs): a host that ends anywhere after
// the run (at a named step, as a crash would), or whose token the server
// refuses, goes on from the kept answer. The command runs once, and one
// reply is posted.

import { expect, setDefaultTimeout, test } from "bun:test";
import { EXIT_AUTH, EXIT_OK } from "../src/index.ts";
import {
  dm,
  hostEndingAfter,
  hostOnce,
  hostWith,
  kept,
  ok,
  replies,
  runs,
  shop,
  stub,
  untilSettled,
  waitsForBuilder,
} from "./hosting.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

test("a host that ended after its reply never runs the message again", async () => {
  // The reply accepted and known (`accepted`), then accepted with its
  // answer lost (`reply`): the restart acks, or sends the same request
  // again under the same key. One run, one reply.
  for (const step of ["accepted", "reply"]) {
    const h = await shop();
    stub(h, 1, false);
    const id = await dm(h, "do it once");
    await hostEndingAfter(h, step);
    // The server took it; not acked yet.
    expect([step, (await replies(h, id)).length]).toEqual([step, 1]);
    expect([step, await waitsForBuilder(h, id)]).toEqual([step, true]);
    expect([step, kept(h)]).toEqual([step, 1]);
    // While the ended host's lease holds nothing is run or sent again; the
    // answer is settled once it lapsed.
    expect(await untilSettled(h)).toContain(`answered ${id} from @alex`);
    expect([step, runs(h.dir), (await replies(h, id)).length]).toEqual([step, 1, 1]);
    expect([step, await waitsForBuilder(h, id), kept(h)]).toEqual([step, false, 0]);
    // Nothing is left for another pass.
    expect((await hostOnce(h))[0]).toBe(EXIT_OK);
    expect([runs(h.dir), (await replies(h, id)).length]).toEqual([1, 1]);
  }
});

test("a long answer computed before the host ended is stored and sent after", async () => {
  const h = await shop();
  // Longer than one message (16000 characters): attached.
  stub(h, 800, false);
  const id = await dm(h, "write a lot");
  // Ended right after the run: nothing stored or posted yet.
  await hostEndingAfter(h, "run");
  expect(await replies(h, id)).toEqual([]);
  expect(kept(h)).toBe(1);
  expect(await untilSettled(h)).toContain(`answered ${id}`);
  const r = await replies(h, id);
  expect(r.length).toBe(1);
  expect(r[0]?.[0].endsWith("(full answer attached)")).toBe(true);
  expect(r[0]?.[1]).toBe(1);
  expect([runs(h.dir), kept(h)]).toEqual([1, 0]);
});

test("a token refused after the run is answered by signing in again", async () => {
  // The owner pauses and resumes the agent during the run: its sessions
  // ended, as a token that expired while the server was away. The device is
  // still enrolled, so the host signs in again, takes the lease with the new
  // session and sends the kept answer.
  const h = await shop();
  stub(h, 1, true);
  const id = await dm(h, "do it once");
  const code = await hostWith(h, async () => {
    await ok(h, ["-p", "shop", "agent", "pause", "builder"]);
    await ok(h, ["-p", "shop", "agent", "resume", "builder"]);
  });
  // Signed in again in this run. With the new session it either answered,
  // or found the ended session's lease still held and kept the answer.
  expect(code).toBe(EXIT_OK);
  const out = h.out.take();
  if (kept(h) === 0) expect(out).toContain(`answered ${id}`);
  else {
    expect(out).toContain(`${id} kept (`);
    await untilSettled(h);
  }
  expect([runs(h.dir), (await replies(h, id)).length]).toEqual([1, 1]);
  expect(await waitsForBuilder(h, id)).toBe(false);
});

test("a paused agent ends the host, and its answer is sent once it is resumed", async () => {
  const h = await shop();
  stub(h, 1, true);
  const id = await dm(h, "do it once");
  const code = await hostWith(h, () =>
    ok(h, ["-p", "shop", "agent", "pause", "builder"]).then(() => {}),
  );
  // A lost login.
  expect(code).toBe(EXIT_AUTH);
  h.err.take();
  h.out.take();
  expect(await replies(h, id)).toEqual([]);
  // The answer is kept.
  expect(kept(h)).toBe(1);
  await ok(h, ["-p", "shop", "agent", "resume", "builder"]);
  await untilSettled(h);
  expect([runs(h.dir), (await replies(h, id)).length]).toEqual([1, 1]);
});

test("an idle host whose token expired signs in again and goes on", async () => {
  // The server was away for longer than a session token lives (15 min):
  // the first answer the host gets is a refused token. The device is still
  // enrolled, so that is not a lost login.
  const h = await shop();
  stub(h, 1, false);
  let ended: number | undefined;
  const hosting = h.run(["--as", "shop/builder", "host"]).then((c) => {
    ended = c;
  });
  try {
    // Its session is open (it says so) before the clock moves: the token
    // that expires is this host's, not one opened after.
    let said = "";
    for (let i = 0; i < 200 && !said.includes("hosting shop/builder"); i++) {
      said += h.out.take();
      if (!said.includes("hosting shop/builder")) await Bun.sleep(50);
    }
    expect(said).toContain("hosting shop/builder");
    h.clock.advance(16 * 60_000);
    const id = await dm(h, "still there?");
    let answered = false;
    for (let i = 0; i < 150 && !answered && ended === undefined; i++) {
      answered = (await replies(h, id)).length === 1;
      if (!answered) await Bun.sleep(100);
    }
    expect(ended).toBeUndefined();
    expect(answered).toBe(true);
    expect(runs(h.dir)).toBe(1);
  } finally {
    process.emit("SIGTERM");
    await hosting;
  }
});
