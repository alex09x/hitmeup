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
// the CA file in use is offered again when signing in again. A desk that
// replaces another starts with what the device keeps now, not at the start.

import { expect, test } from "bun:test";
import { chooseAppearance } from "../src/ui/desk-appearance.ts";
import { toggleFavorite } from "../src/ui/desk-projects.ts";
import { showServers } from "../src/ui/desk-servers.ts";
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

test("a desk that replaces another starts with the appearance and favorites kept since the start", async () => {
  const fake = new Fake();
  const { root } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  const desk = theDesk(root);
  chooseAppearance(desk, "light");
  await toggleFavorite(desk, "P1");
  await wait(5);
  expect(fake.starred).toEqual(["P1"]);
  // A star whose answer comes only after the desk was replaced still counts for the next one.
  fake.holdStars = [];
  const late = toggleFavorite(desk, "P2");
  desk.onUseCa("/ca/a.pem");
  await wait(20);
  const next = theDesk(root);
  expect(next).not.toBe(desk);
  expect(next.boards.appearance.chosen).toBe("light");
  expect([...next.boards.favorites]).toEqual(["P1"]);
  for (const go of fake.holdStars) go();
  await late;
  // The desk shown sees it at once, and the one after it starts with it.
  expect([...next.boards.favorites].sort()).toEqual(["P1", "P2"]);
  next.onUseCa("/ca/b.pem");
  await wait(20);
  expect([...theDesk(root).boards.favorites].sort()).toEqual(["P1", "P2"]);
});

test("a late keep while the desk shown stars: shown once that star is answered, kept or not", async () => {
  const fake = new Fake();
  const { root } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  const desk = theDesk(root);
  fake.holdStars = [];
  const late = toggleFavorite(desk, "P1");
  desk.onUseCa("/ca/a.pem");
  await wait(20);
  const next = theDesk(root);
  // The desk shown stars P2, and its file refuses it.
  const refuse = fake.star.bind(fake);
  fake.star = async (p, on) => (p === "P2" ? { ok: false, why: "disk full" } : refuse(p, on));
  const mine = toggleFavorite(next, "P2");
  // The old desk's P1 is answered while P2 is on its way: not shown over it yet.
  fake.holdStars.shift()?.();
  await late;
  await mine;
  // P2 answered (not kept): P1 is shown now, and P2 stays as chosen.
  expect([...next.boards.favorites].sort()).toEqual(["P1", "P2"]);
});

test("a CA file kept whose new desk cannot start: the old desk stays and says so", async () => {
  const fake = new Fake();
  const { root } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  const desk = theDesk(root);
  // The file is checked and saved, and the network side is gone before a desk could start.
  fake.stoppedWhy = "the network side stopped";
  desk.onUseCa("/ca/a.pem");
  await wait(20);
  // Kept (saved), but the desk shown is still the old one, alive, and it says what happened.
  expect(fake.saved.map((w) => w.ca_file)).toEqual(["/ca/a.pem"]);
  expect(theDesk(root)).toBe(desk);
  expect(fake.desks[0]?.stopped).toBe(false);
  expect(desk.boards.caWhy).toBe("the network side stopped");
  const said =
    "/ca/a.pem is saved for the next start, but not in use yet: the network side stopped. Restart hitmeup to use it.";
  expect(desk.boards.servers.note).toBe(said);
  // Left and shown again: still said, as long as this desk runs.
  desk.pane = { pane: "for_you" };
  showServers(desk);
  expect(desk.boards.servers.note).toBe(said);
  // A later file refused: said with it.
  desk.caRefused("Can't read /ca/b.pem: no such file");
  expect(desk.boards.servers.note).toBe(`Not used: Can't read /ca/b.pem: no such file. ${said}`);
});

test("the commit answered, then the network side stopped: the new desk says the file is saved", async () => {
  const fake = new Fake();
  const { root } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  theDesk(root).onUseCa("/ca/b.pem");
  await wait(20);
  const next = theDesk(root);
  expect(fake.desks[1]?.who.ca_file).toBe("/ca/b.pem");
  // Its first try fails and is retried; before it ever connects, the network side stops.
  fake.desks[1]?.event({ e: "status", line: "offline, retrying in 2s" });
  fake.desks[1]?.event({ e: "status", line: "the network side stopped" });
  // Shown where it is said.
  expect(next.pane).toEqual({ pane: "servers" });
  expect(next.boards.servers.note).toBe(
    "/ca/b.pem is saved for the next start, but not in use yet: the network side stopped. Restart hitmeup to use it.",
  );
  // A desk that had connected says nothing of it.
  const fake2 = new Fake();
  const r2 = rootWith(fake2, who("alex", "D1")).root;
  openOpsOf(fake2, 0, r2);
  theDesk(r2).onUseCa("/ca/c.pem");
  await wait(20);
  fake2.desks[1]?.event({ e: "status", line: "connected" });
  fake2.desks[1]?.event({ e: "status", line: "the network side stopped" });
  expect(theDesk(r2).boards.servers.note).toBeUndefined();
});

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
