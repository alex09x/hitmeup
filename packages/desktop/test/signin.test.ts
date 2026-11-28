/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The first run (crates/hitmeup-desktop tests/signin.rs and
// signin_notices.rs). Without a server: a bad address refused and kept; one
// attempt at a time (a second Continue asks nothing; a stale attempt's events
// change nothing); an unsafe approval page never opened; a failure keeps the
// address; a closed screen gives its attempt up; an untrusted certificate says
// to add the CA file, which goes with the next attempt; an expired code says to
// start again; signing in again offers the same server and CA file.

import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { SignInCmd, SignInEvent } from "../src/protocol.ts";
import { SignIn } from "../src/ui/signin.ts";
import { FakeShell } from "./support.ts";

function screen() {
  const win = new Window();
  const doc = win.document as unknown as Document;
  const cmds: SignInCmd[] = [];
  let listener: ((e: SignInEvent) => void) | undefined;
  const shell = new FakeShell();
  const s = new SignIn(
    doc,
    {
      send: (c) => void cmds.push(c),
      onEvent: (f) => {
        listener = f;
      },
    },
    shell,
  );
  doc.body.append(s.el);
  const done: unknown[] = [];
  s.onSignedIn = (who) => void done.push(who);
  const typeAddress = (t: string) => s.address.setText(t);
  const enter = () =>
    s.address.el.dispatchEvent(
      new win.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
      }) as unknown as globalThis.Event,
    );
  return { s, cmds, send: (e: SignInEvent) => listener?.(e), shell, done, typeAddress, enter };
}

const code = (attempt: number, url: string): SignInEvent => ({
  e: "code",
  attempt,
  user_code: "KQXR-7MWD",
  url,
  expires_at: Number.MAX_SAFE_INTEGER,
});
const begin = (attempt: number, origin: string): SignInCmd => ({ c: "begin", attempt, origin });
const who = { server: "https://hitmeup.example", username: "alex", device_id: "D" };

test("one attempt at a time from the address to the approval", () => {
  const t = screen();
  // Plain http to another machine is refused, and the text stays.
  t.typeAddress("http://team.example.com");
  t.enter();
  expect(String(t.s.error)).toContain("https");
  expect(t.s.address.text()).toBe("http://team.example.com");
  expect(t.cmds).toEqual([]);
  // A bare host means https; a second Enter asks nothing more.
  t.typeAddress("hitmeup.example");
  t.enter();
  t.enter();
  expect(t.cmds).toEqual([begin(1, "https://hitmeup.example")]);
  // An event of another attempt changes nothing.
  t.send(code(7, "https://hitmeup.example/device"));
  expect(t.s.step.step).toBe("starting");
  // The code: shown, and its page opened.
  t.send(code(1, "https://hitmeup.example/device?x=1"));
  expect(t.s.step).toEqual({
    step: "waiting",
    code: "KQXR-7MWD",
    url: "https://hitmeup.example/device?x=1",
    expires_at: Number.MAX_SAFE_INTEGER,
  });
  expect(t.shell.opened).toEqual(["https://hitmeup.example/device?x=1"]);
  t.send({ e: "done", attempt: 1, who });
  expect(t.done).toEqual([who]);
});

test("a given-up attempt never chooses the screen", () => {
  const t = screen();
  t.typeAddress("a.example");
  t.enter();
  // A is slow: the person cancels and asks B.
  t.s.cancel();
  t.typeAddress("b.example");
  t.enter();
  expect(t.cmds).toEqual([
    begin(1, "https://a.example"),
    { c: "cancel" },
    begin(3, "https://b.example"),
  ]);
  expect(t.s.attempt()).toBe(3);
  // A answers late: nothing changes.
  t.send(code(1, "https://a.example/device"));
  t.send({ e: "failed", attempt: 1, why: "late" });
  t.send({ e: "done", attempt: 1, who });
  expect(t.s.step).toEqual({ step: "starting", origin: "https://b.example" });
  expect([t.s.error, t.shell.opened]).toEqual([undefined, []]);
  // B's code is B's.
  t.send(code(3, "https://b.example/device"));
  expect(t.s.step.step).toBe("waiting");
  // Start again from the code step: back to the address, as typed.
  t.s.cancel();
  expect([t.s.step, t.s.address.text()]).toEqual([{ step: "address" }, "b.example"]);
});

test("an unsafe approval page is never opened", () => {
  const t = screen();
  for (const bad of [
    "file:///etc/passwd",
    "x-app://open?cmd=1",
    "https://evil.example/device",
    "https://user@hitmeup.example/device",
    "http://hitmeup.example/device",
    "https://hitmeup.example\\@evil.example/device",
  ]) {
    t.typeAddress("hitmeup.example");
    t.enter();
    t.send(code(t.s.attempt(), bad));
    expect(t.s.step).toEqual({ step: "address" });
    expect(String(t.s.error)).toContain("not safe");
    expect(t.shell.opened).toEqual([]);
  }
  expect(t.s.attempt()).toBeGreaterThan(0);
});

test("a failure after Enter keeps the address", () => {
  const t = screen();
  t.typeAddress("hitmeup.example");
  t.enter();
  t.send({ e: "failed", attempt: 1, why: "the code was denied" });
  expect([t.s.step, t.s.error, t.s.address.text()]).toEqual([
    { step: "address" },
    "the code was denied",
    "hitmeup.example",
  ]);
});

test("a closed screen gives its attempt up", () => {
  const t = screen();
  t.typeAddress("hitmeup.example");
  t.enter();
  expect(t.s.attempt()).toBe(1);
  t.s.close();
  expect(t.s.attempt()).not.toBe(1);
  expect(t.cmds.at(-1)).toEqual({ c: "cancel" });
  // Nothing an old attempt says reaches it any more.
  t.send({ e: "done", attempt: 1, who });
  expect(t.done).toEqual([]);
});

test("an untrusted certificate says to add the CA file, which then goes along", () => {
  const t = screen();
  t.typeAddress("hitmeup.local");
  t.enter();
  expect(t.cmds[0]).toEqual(begin(1, "https://hitmeup.local"));
  t.send({
    e: "failed",
    attempt: 1,
    why: "cannot reach the server: error sending request: invalid peer certificate: UnknownIssuer",
  });
  const e = String(t.s.error);
  expect(e).toContain("isn't trusted by this computer (hitmeup.local)");
  expect(e).toContain("Nothing was sent");
  // The CA file given: it goes with the next attempt.
  t.s.ca.setText(" /etc/hitmeup/ca.pem ");
  t.enter();
  expect(t.cmds[1]).toEqual({
    c: "begin",
    attempt: 2,
    origin: "https://hitmeup.local",
    ca_file: "/etc/hitmeup/ca.pem",
  });
});

test("an expired code says to start again", () => {
  const t = screen();
  t.typeAddress("hitmeup.example");
  t.enter();
  t.send({
    e: "failed",
    attempt: 1,
    why: "auth.expired: The code expired. Start the login again.",
  });
  expect(String(t.s.error).startsWith("The approval code expired")).toBe(true);
});

test("signing in again offers the same server and CA file", () => {
  const t = screen();
  t.s.prefill({
    server: "https://hitmeup.local",
    username: "alex",
    device_id: "D",
    ca_file: "/etc/hitmeup/ca.pem",
  });
  expect([t.s.address.text(), t.s.ca.text()]).toEqual([
    "https://hitmeup.local",
    "/etc/hitmeup/ca.pem",
  ]);
});
