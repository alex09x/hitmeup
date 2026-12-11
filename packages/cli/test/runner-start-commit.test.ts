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
  const [gone] = fake(true);
  await expect(startCommit(gone, "/m", handoff(), BASE)).rejects.toThrow(
    "the result of the Run before could not be fetched",
  );
});
