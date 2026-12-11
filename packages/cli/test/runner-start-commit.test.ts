/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where a Run starts: a returned Ticket whose earlier result already landed starts from the
// base and never fetches that result; any other fix starts from the result fetched.

import { expect, test } from "bun:test";
import { LEAD_NOW } from "@hitmeup/proto";
import type { Git } from "../src/runner-git.ts";
import { startCommit } from "../src/runner-start.ts";

const BASE = "b".repeat(40);
const PREV = "a".repeat(40);
const REF = "refs/heads/hmu/ticket/site-1/run-1";

/** A Git that records its fetches; `fetchFails`: the old result is gone. */
function fake(fetchFails: boolean): [Git, string[]] {
  const fetched: string[] = [];
  const git = {
    async fetchCommit(_m: string, _url: string, ref: string, sha: string) {
      fetched.push(`${ref} ${sha}`);
      if (fetchFails) throw new Error("couldn't find remote ref");
    },
    async contains() {
      return true;
    },
  } as unknown as Git;
  return [git, fetched];
}

const handoff = (landed?: boolean) => ({
  previous: { ref: REF, head_sha: PREV, ...(landed === undefined ? {} : { landed }) },
});

test("a landed earlier result starts from the base when its ref is missing", async () => {
  const [git] = fake(true);
  expect(await startCommit(git, "/m", handoff(true), BASE)).toBe(BASE);
});

test("a landed earlier result is not fetched", async () => {
  const [git, fetched] = fake(false);
  await startCommit(git, "/m", handoff(true), BASE);
  expect(fetched).toEqual([]);
});

test("a landed earlier result starts from the base when its ref still exists", async () => {
  const [git, fetched] = fake(false);
  expect(await startCommit(git, "/m", handoff(true), BASE)).toBe(BASE);
  expect(fetched).toEqual([]);
});

test("an earlier result that is not marked landed is fetched", async () => {
  for (const mark of [undefined, false]) {
    const [git, fetched] = fake(false);
    await startCommit(git, "/m", handoff(mark), BASE);
    expect(fetched).toEqual([`${REF} ${PREV}`]);
  }
});

test("an earlier result that is not marked landed starts from the fetched commit", async () => {
  const [git] = fake(false);
  expect(await startCommit(git, "/m", handoff(), BASE)).toBe(PREV);
});

/** The failure text of a fetch that fails; `present`: the ref exists (another cause). */
async function failure(present: boolean, h = handoff()): Promise<string> {
  const git = {
    async fetchCommit() {
      throw new Error("fatal: unable to access the object store");
    },
    async remote() {
      return present ? PREV : undefined;
    },
    async contains() {
      return true;
    },
  } as unknown as Git;
  try {
    await startCommit(git, "/m", h, BASE);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("startCommit did not fail");
}

// A returned Ticket whose hand-off has no `landed` mark is the same hand-off as an ordinary fix.
const returned = () => ({ ...handoff(false), reopen: { source: "run-1" } });

for (const [what, h] of [
  ["an ordinary fix", handoff],
  ["a returned Ticket with no landed mark", returned],
] as const) {
  test(`${what}: an absent ref is reported as absent, naming the ref, the commit and what to do`, async () => {
    const text = await failure(false, h());
    expect(text).toContain(REF);
    expect(text).toContain(PREV.slice(0, 8));
    expect(text).toContain("is not in the repository");
    expect(text).toContain("Restore the result and resume the Ticket, or end the Ticket");
    expect(text.startsWith(LEAD_NOW)).toBe(true);
  });

  test(`${what}: another git failure carries its git message, not the absent wording`, async () => {
    const text = await failure(true, h());
    expect(text).toContain("fatal: unable to access the object store");
    expect(text).not.toContain("is not in the repository");
    expect(text).toContain(REF);
    expect(text).toContain(PREV.slice(0, 8));
    expect(text).toContain("Restore the result and resume the Ticket, or end the Ticket");
  });
}
