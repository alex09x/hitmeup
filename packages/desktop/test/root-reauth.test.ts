/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Signing in again for a certificate this computer does not trust, and
// Settings › Servers using a CA file without signing in again
// (crates/hitmeup-desktop tests/root_reauth.rs), the network sides played by
// the test: the drafts, the reply and the files are handed over; a refused
// CA file is said on the same desk; of two requests only the newest counts.
// The Servers board's own field and note are the boards' (their tests).

import { expect, test } from "bun:test";
import { attachPaths, files } from "../src/ui/desk-attach.ts";
import { offlineUntrusted, signInForCertificate } from "../src/ui/desk-states.ts";
import { draftOf, Fake, openOpsOf, rootWith, theDesk, theSignIn, who } from "./root-support.ts";
import { settle } from "./support.ts";

test("a certificate not trusted leads to signing in again with a CA file", async () => {
  const fake = new Fake();
  const { root, key, type } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  type("half-written");
  // A file that arrived goes along with the draft.
  attachPaths(theDesk(root), [{ path: "/d/deploy.yaml", name: "deploy.yaml", size: 1 }]);
  const events = fake.desks[0];
  events?.event({ e: "upload", file: 1, state: { kind: "arrived", sha256: "ab" } });
  const cert = "cannot reach the server: invalid peer certificate: UnknownIssuer";
  events?.event({
    e: "connection",
    offline: { until: Date.parse("2030-01-01T00:00:00Z"), why: cert },
  });
  const desk = theDesk(root);
  expect(offlineUntrusted(desk)).toBe(true);
  signInForCertificate(desk);
  await settle();
  const s = theSignIn(root);
  expect(String(s.error)).toContain("isn't trusted by this computer (hitmeup.example)");
  expect(s.address.text()).toBe("https://hitmeup.example");
  s.ca.setText("/etc/hitmeup/ca.pem");
  s.address.el.focus();
  key("Enter");
  const run = fake.signIns.at(-1);
  const begin = run?.cmds[0];
  if (begin?.c !== "begin") throw new Error("a sign-in began");
  expect(begin.ca_file).toBe("/etc/hitmeup/ca.pem");
  // Signed in again: the draft is back, with the arrived file.
  run?.event({ e: "done", attempt: begin.attempt, who: who("alex", "D2") });
  await settle();
  openOpsOf(fake, 1, root);
  expect(draftOf(root)).toBe("half-written");
  const list = files(theDesk(root));
  expect(list.map((f) => f.name)).toEqual(["deploy.yaml"]);
});

test("settings › servers uses a CA file without signing in again", async () => {
  const fake = new Fake();
  const { root, type } = rootWith(fake, who("alex", "D1"));
  openOpsOf(fake, 0, root);
  type("half-written");
  const desk = theDesk(root);
  // A file on its way goes along as interrupted.
  attachPaths(desk, [{ path: "/d/a.log", name: "a.log", size: 1 }]);
  // Refused: said on the same desk, nothing saved.
  fake.stageRefusal = "Can't read /no/such/ca.pem: no such file";
  desk.onUseCa("/no/such/ca.pem");
  await settle();
  expect(desk.boards.caWhy).toBe("Can't read /no/such/ca.pem: no such file");
  expect(fake.saved).toEqual([]);
  expect(theDesk(root)).toBe(desk);
  // Two requests at once: only the newest counts.
  fake.stageRefusal = undefined;
  desk.onUseCa("/no/such/again.pem");
  desk.onUseCa("/etc/hitmeup/ca.pem");
  await settle();
  await settle();
  expect(fake.saved.map((w) => w.ca_file)).toEqual(["/etc/hitmeup/ca.pem"]);
  expect(fake.desks.length).toBe(2);
  expect(fake.desks[1]?.who.ca_file).toBe("/etc/hitmeup/ca.pem");
  expect(fake.desks[1]?.who.device_id).toBe("D1");
  expect(fake.desks[0]?.stopped).toBe(true);
  expect(fake.signIns).toEqual([]);
  openOpsOf(fake, 1, root);
  expect(draftOf(root)).toBe("half-written");
  const list = files(theDesk(root));
  expect(list.length).toBe(1);
  expect(list[0]?.state.kind).toBe("interrupted");
});
