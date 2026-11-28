/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Settings › Servers against its races (crates/hitmeup-desktop
// tests/root_ca.rs): of two good CA files asked for at once, whichever job
// ends last, only the newest is saved and runs; a replaced desk (its worker)
// goes at once; a job of a desk replaced by signing in again writes nothing;
// the CA file in use is offered again when signing in again.

import { expect, test } from "bun:test";
import { Fake, openOpsOf, rootWith, theDesk, theSignIn, who } from "./root-support.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const [first, second] of [
  [5, 30],
  [30, 5],
]) {
  test(`of two good CA files only the newest is saved and runs (jobs taking ${first} and ${second} ms)`, async () => {
    const fake = new Fake();
    const { root } = rootWith(fake, who("alex", "D1"));
    openOpsOf(fake, 0, root);
    fake.stageDelays = [first ?? 0, second ?? 0];
    const desk = theDesk(root);
    desk.onUseCa("/ca/a.pem");
    desk.onUseCa("/ca/b.pem");
    await wait(60);
    // Both were good and staged.
    expect(fake.staged.length).toBe(2);
    expect(fake.saved.map((w) => w.ca_file)).toEqual(["/ca/b.pem"]);
    expect(fake.desks.length).toBe(2);
    expect(fake.desks[1]?.who.ca_file).toBe("/ca/b.pem");
    // The replaced desk is gone: its worker stops.
    expect(fake.desks[0]?.stopped).toBe(true);
    // Signing in again offers the CA file in use (b).
    theDesk(root).onSignInNeeded("auth.invalid: revoked");
    await wait(5);
    expect(theSignIn(root).ca.text()).toBe("/ca/b.pem");
  });
}

test("a job of a desk replaced by signing in again writes nothing", async () => {
  const fake = new Fake();
  const { root } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  fake.stageDelays = [20];
  const desk = theDesk(root);
  desk.onUseCa("/ca/a.pem");
  // The server refuses the sign-in before the job ends.
  desk.onSignInNeeded("auth.invalid: revoked");
  await wait(40);
  expect(root.screen.kind).toBe("signin");
  expect(fake.saved).toEqual([]);
  expect(fake.desks.length).toBe(1);
  // The first run offers the CA file still in force (none).
  expect(theSignIn(root).ca.text()).toBe("");
});
