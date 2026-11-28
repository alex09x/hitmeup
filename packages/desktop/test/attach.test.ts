/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attaching files without a display (crates/hitmeup-desktop tests/attach.rs,
// the Interactions board): a file over the limit is refused before anything
// is sent; the message waits for every file; arrived files go with it; Cancel
// and Retry; a late receipt of an older draft clears none of the newer one's
// files. The shell gives each chosen file's path, name and size.

import { expect, test } from "bun:test";
import type { Cmd } from "../src/protocol.ts";
import { attachPaths, files } from "../src/ui/desk-attach.ts";
import { group, msg, openOps, page, type Rig, rig, sends } from "./support.ts";

function ops(): Rig {
  const r = rig([group("G", "ops")]);
  r.desk.keepWaitMs = 5;
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(load, page([msg("m1", 1, ["bob", "human"], "logs?")]));
  r.sync();
  openOps(r);
  r.asked();
  return r;
}

const uploads = (asked: Cmd[]) =>
  asked.flatMap((c) => (c.c === "upload" ? [[c.file, c.size]] : []));
const note = (r: Rig) => r.desk.sendNote(["P", "group:G"]);
const state = (r: Rig, id: number) => files(r.desk).find((f) => f.id === id)?.state;
const file = (name: string, size: number) => ({ path: `/tmp/x/${name}`, name, size });

test("files are checked, uploaded and sent with the message", () => {
  const r = ops();
  attachPaths(r.desk, [file("deploy.yaml", 12), file("core.dump", 72 * 1024 * 1024)]);
  expect(uploads(r.asked())).toEqual([[1, 12]]);
  expect(state(r, 2)).toEqual({
    kind: "refused",
    why: "72.0 MB is over the 50 MiB limit for one file",
  });
  expect(r.find("files")).not.toBeNull();
  // Not with a refused file; not before every file arrived.
  r.type("logs attached");
  r.key("Enter");
  expect(sends(r.asked())).toEqual([]);
  expect(String(note(r)).startsWith("Take away the files")).toBe(true);
  r.click("file-remove-2");
  r.desk.focusNext = undefined;
  r.key("Enter");
  expect(sends(r.asked())).toEqual([]);
  expect(String(note(r))).toContain("every file has arrived");
  // How far it is, then arrived: it goes with the message.
  r.event({ e: "upload", file: 1, state: { kind: "sending", sent: 6 } });
  expect(state(r, 1)).toEqual({ kind: "sending", sent: 6 });
  r.event({ e: "upload", file: 1, state: { kind: "arrived", sha256: "ab12" } });
  r.key("Enter");
  const s = sends(r.asked());
  expect((s[0]?.[2] as { attachments?: unknown }).attachments).toEqual([
    { name: "deploy.yaml", sha256: "ab12" },
  ]);
  r.event({ e: "kept", submission: s[0]?.[0] ?? "", result: { ok: true, value: "E1" } });
  expect(files(r.desk)).toEqual([]);
});

test("cancel, retry and the limit of files", () => {
  const r = ops();
  attachPaths(
    r.desk,
    Array.from({ length: 11 }, (_, i) => file(`f${i}.log`, 1)),
  );
  expect(uploads(r.asked()).length).toBe(10);
  expect(state(r, 11)).toEqual({ kind: "refused", why: "Up to 10 files per message." });
  // Cancel one on its way: stopped and taken away.
  r.click("file-cancel-1");
  expect(r.asked()).toEqual([{ c: "cancel_upload", file: 1 }]);
  expect(files(r.desk).every((f) => f.id !== 1)).toBe(true);
  // An interrupted one: Retry sends it again.
  r.event({ e: "upload", file: 2, state: { kind: "interrupted", why: "Upload interrupted." } });
  r.click("file-retry-2");
  expect(uploads(r.asked())).toEqual([[2, 1]]);
  expect(state(r, 2)).toEqual({ kind: "reading" });
});

test("an older receipt clears none of a newer draft's files", async () => {
  const r = ops();
  r.type("yes");
  r.key("Enter");
  const first = sends(r.asked());
  await new Promise((ok) => setTimeout(ok, 10));
  // A file added: a newer draft with the same text.
  attachPaths(r.desk, [file("a.log", 1)]);
  r.asked();
  r.event({ e: "kept", submission: first[0]?.[0] ?? "", result: { ok: true, value: "E1" } });
  expect(files(r.desk).length).toBe(1);
  expect(r.draft()).toBe("yes");
});
