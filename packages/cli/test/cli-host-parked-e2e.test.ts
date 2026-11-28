/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A kept answer the host can do nothing more for is parked, never dropped
// (crates/hmu/tests/cli_host_parked.rs): a reply the server refuses for
// good, and one with no answer once the server no longer remembers its key.
// The command is not run again; the operator decides (`hmu host
// --answers`). And a long answer stored a day before its reply is stored
// again.

import { expect, setDefaultTimeout, test } from "bun:test";
import { creds, EXIT_OK } from "../src/index.ts";
import type { Harness } from "./harness.ts";
import {
  dm,
  hostEndingAfter,
  hostOnce,
  hostWith,
  jsonOf,
  kept,
  keyOf,
  moveServer,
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

type Json = Record<string, unknown>;

const DAY_MS = 24 * 3_600_000;
/**
 * Past the time a reply with no answer is sent again (23 h), and still
 * inside the day the server remembers its key: the host is the one that
 * stops, before the server would post it twice.
 */
const LATE_MS = 23 * 3_600_000 + 60_000;

const answers = (h: Harness) => ok(h, ["--as", "shop/builder", "host", "--answers"]);
const both = (h: Harness, n: Promise<number> | number) => Promise.all([n, runs(h.dir)]);

test("a reply the server refuses for good is parked and never run again", async () => {
  const h = await shop();
  await ok(h, ["-p", "shop", "group", "new", "ops"]);
  await ok(h, ["-p", "shop", "group", "add", "ops", "builder"]);
  stub(h, 1, true);
  const id = String(
    (
      jsonOf(await ok(h, ["-p", "shop", "--json", "send", "#ops", "@builder do it once"]))
        .message as Json
    ).id,
  );
  // During the run builder is taken out of #ops: its reply there is
  // refused, for a reason the host cannot mend.
  const builder = keyOf(h).agent_id;
  const token = creds.load(h.configDir())?.token ?? "";
  const code = await hostWith(h, async () => {
    const r = await fetch(`${h.srv.url}/v1/projects/shop/groups/ops/members/${builder}`, {
      method: "DELETE",
      headers: { "Hmu-Version": "1", Authorization: `Bearer ${token}` },
    });
    expect(r.ok).toBe(true);
  });
  // This message ended for the host; the host itself goes on.
  expect(code).toBe(EXIT_OK);
  expect(h.out.take()).toContain(`${id} parked: its reply was refused`);
  expect(await replies(h, id)).toEqual([]);
  expect([kept(h), runs(h.dir)]).toEqual([1, 1]);
  // A restart, and the old lease lapsed: said at the start, not run again.
  for (let i = 0; i < 2; i++) {
    const [c, out] = await hostOnce(h);
    expect(c).toBe(EXIT_OK);
    expect(out).toContain("1 answer(s) are parked");
    expect(out).not.toContain("answered");
    h.clock.advance(11 * 60_000);
  }
  // Never run again.
  expect([kept(h), runs(h.dir)]).toEqual([1, 1]);
  // The operator sees it and what can be done.
  const list = await answers(h);
  expect(list).toContain(`${id} from @alex: parked (`);
  for (const what of ["--retry", "--discard", "--rerun"])
    expect(list).toContain(`host ${what} ${id}`);
  // On the operator's word it is the host's again: sent again (and parked
  // again), or ended with its delivery, which a member taken out of the
  // group no longer has. Never run again either way.
  await ok(h, ["--as", "shop/builder", "host", "--retry", id]);
  // Refused, so nothing to doubt.
  expect(await answers(h)).toContain("not sent yet");
  expect((await hostOnce(h))[0]).toBe(EXIT_OK);
  expect(runs(h.dir)).toBe(1);
  expect(await replies(h, id)).toEqual([]);
  // What is left of it goes on the operator's word.
  if (kept(h) === 1) await ok(h, ["--as", "shop/builder", "host", "--rerun", id]);
  expect(kept(h)).toBe(0);
  expect(await answers(h)).toContain("no answers are kept");
  expect(await h.run(["--as", "shop/builder", "host", "--retry", id])).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("no answer is kept");
});

/**
 * A reply the server took while the host ended before it knew; the host
 * comes back past the time it sends such a reply again (the server itself
 * still remembers the key for a while). The message id.
 */
async function unconfirmedPastItsTime(h: Harness): Promise<string> {
  stub(h, 1, false);
  const id = await dm(h, "do it once");
  await hostEndingAfter(h, "reply");
  expect((await replies(h, id)).length).toBe(1);
  h.clock.advance(LATE_MS);
  const [code, out] = await hostOnce(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain(`${id} parked`);
  expect(out).toContain("may be there or not");
  // Not posted twice.
  expect((await replies(h, id)).length).toBe(1);
  expect([kept(h), runs(h.dir)]).toEqual([1, 1]);
  // Not acked for it either.
  expect(await waitsForBuilder(h, id)).toBe(true);
  const list = await answers(h);
  expect(list).toContain("parked (host.unconfirmed)");
  expect(list).toContain("it may then be there twice");
  return id;
}

test("a reply with no answer is not sent again once its key is forgotten", async () => {
  const h = await shop();
  const id = await unconfirmedPastItsTime(h);
  // The server forgets the key (a day from the first send): the same
  // request would now be posted a second time. Parked, it is not sent.
  h.clock.advance(2 * 3_600_000);
  const [code, out] = await hostOnce(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("1 answer(s) are parked");
  expect(
    await both(
      h,
      replies(h, id).then((r) => r.length),
    ),
  ).toEqual([1, 1]);
  // The operator has seen the reply is there: no further reply. Not said as
  // "unanswered": an earlier send may be there, and here it is.
  const said = await ok(h, ["--as", "shop/builder", "host", "--discard", id]);
  expect(said).toContain("no further reply is sent (an earlier one may be there)");
  h.clock.advance(11 * 60_000);
  const [c2, out2] = await hostOnce(h);
  expect(c2).toBe(EXIT_OK);
  if (!said.includes("; acked,")) expect(out2).toContain("by the operator's word");
  expect(kept(h)).toBe(0);
  expect(await waitsForBuilder(h, id)).toBe(false);
  expect(
    await both(
      h,
      replies(h, id).then((r) => r.length),
    ),
  ).toEqual([1, 1]);
});

test("a parked answer dropped by the operator lets the command run again", async () => {
  const h = await shop();
  const id = await unconfirmedPastItsTime(h);
  await ok(h, ["--as", "shop/builder", "host", "--rerun", id]);
  expect(kept(h)).toBe(0);
  // Still to answer.
  expect(await waitsForBuilder(h, id)).toBe(true);
  // The operator's choice: once the old lease lapsed it is run again.
  h.clock.advance(11 * 60_000);
  const [code, out] = await hostOnce(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain(`answered ${id}`);
  expect(runs(h.dir)).toBe(2);
  expect(await waitsForBuilder(h, id)).toBe(false);
});

test("a long answer stored a day before its reply is stored again", async () => {
  const h = await shop();
  // Longer than one message (16000 characters): attached.
  stub(h, 800, false);
  const id = await dm(h, "write a lot");
  // Its full text is stored, then the host ends before the reply.
  await hostEndingAfter(h, "upload");
  expect(await replies(h, id)).toEqual([]);
  expect(kept(h)).toBe(1);
  // A day on, the server may have dropped a file nothing refers to. The
  // text is still here: stored again, the same file, the same request.
  h.clock.advance(DAY_MS + 3_600_000);
  const [code, out] = await hostOnce(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain(`answered ${id}`);
  expect([kept(h), runs(h.dir)]).toEqual([0, 1]);
  const v = jsonOf(await ok(h, ["-p", "shop", "--json", "thread", id]));
  const reply = (v.items as Json[])[1] as Json;
  const files = reply.attachments as Json[];
  expect(files.length).toBe(1);
  // And it can be read.
  const text = await ok(h, [
    "-p",
    "shop",
    "read",
    String(reply.id),
    "--file",
    String(files[0]?.name),
  ]);
  expect(text).toContain("line 799 of the answer");
});

test("a parked answer is sent again on the operator's word and not run again", async () => {
  const h = await shop();
  const id = await unconfirmedPastItsTime(h);
  // Only a parked answer takes the operator's word; then it is the host's again.
  expect(await ok(h, ["--as", "shop/builder", "host", "--retry", id])).toContain(
    "it may then be there twice",
  );
  // The doubt about the earlier send stays with the answer.
  const list = await answers(h);
  expect(list).toContain("not sent again yet");
  expect(list).toContain("an earlier send may be there");
  for (const what of ["--retry", "--rerun", "--discard"]) {
    expect([what, await h.run(["--as", "shop/builder", "host", what, id])]).not.toEqual([
      what,
      EXIT_OK,
    ]);
    expect(h.err.take()).toContain("is not parked");
  }
  // Still kept.
  expect(kept(h)).toBe(1);
  // The same reply, the same key: sent, and acked. The server still
  // remembers the key here, so it is there once.
  h.clock.advance(11 * 60_000);
  const [code, out] = await hostOnce(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain(`answered ${id}`);
  // Sent again, not run again.
  expect([kept(h), runs(h.dir)]).toEqual([0, 1]);
  expect((await replies(h, id)).length).toBe(1);
  expect(await waitsForBuilder(h, id)).toBe(false);
});

test("a reply answered with no receipt stays unconfirmed and is sent again", async () => {
  // The server took the reply, and what came back named no message (a
  // proxy's own 2xx). Not "sent": kept, not acked, sent again with its key,
  // and there once.
  const h = await shop();
  stub(h, 1, false);
  const id = await dm(h, "do it once");
  const code = await h.run(["--as", "shop/builder", "host", "--once"], {
    ...h.vars,
    HMU_HOST_ENDS_AFTER: "receipt",
  });
  expect(code).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("names no message and no proposal");
  h.out.take();
  // The server has it.
  expect((await replies(h, id)).length).toBe(1);
  expect([kept(h), runs(h.dir)]).toEqual([1, 1]);
  // Not acked for it.
  expect(await waitsForBuilder(h, id)).toBe(true);
  expect(await answers(h)).toContain("sent, not confirmed yet");
  expect(await untilSettled(h)).toContain(`answered ${id}`);
  expect(
    await both(
      h,
      replies(h, id).then((r) => r.length),
    ),
  ).toEqual([1, 1]);
  expect(await waitsForBuilder(h, id)).toBe(false);
});

test("a discard is kept while the server is away", async () => {
  // The operator's word is saved before the ack is tried; a server that is
  // away then is no failure of the discard.
  const h = await shop();
  const id = await unconfirmedPastItsTime(h);
  const was = moveServer(h, "http://127.0.0.1:9");
  const said = await ok(h, ["--as", "shop/builder", "host", "--discard", id]);
  expect(said).toContain("no further reply is sent");
  expect(said).toContain("saved here, not acked yet (");
  // Kept as the ack still to do; said so to a second word.
  expect(kept(h)).toBe(1);
  expect(await h.run(["--as", "shop/builder", "host", "--discard", id])).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("closed by the operator, not acked yet");
  // The server is back: the host acks it, and sends nothing.
  moveServer(h, was);
  h.clock.advance(11 * 60_000);
  const [code, out] = await hostOnce(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain(`closed ${id}`);
  expect(kept(h)).toBe(0);
  expect(await waitsForBuilder(h, id)).toBe(false);
  expect(
    await both(
      h,
      replies(h, id).then((r) => r.length),
    ),
  ).toEqual([1, 1]);
});
