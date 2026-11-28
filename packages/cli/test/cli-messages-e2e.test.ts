/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu` message commands against a real server (crates/hmu/tests/
// cli_messages.rs): send, inbox, read, reply, ack, chat, thread, trace,
// edit, pin, delete; text and `--json`.

import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeDue } from "@hitmeup/server/src/routes/collections.ts";
import { EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { addMember, type Json, jsonOut, okRun, projectId, shop } from "./messaging-support.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

const idOf = (v: Json) => String((v.message as Json).id);

test("a DM round trip from send to ack", async () => {
  const [h, bob] = await shop();
  const out = await okRun(h, ["-p", "shop", "send", "dm:@bob", "quick", "question"]);
  expect(out.startsWith("sent ") && out.includes("woke @bob (dm)")).toBe(true);
  const inbox = JSON.parse((await okRun(h, ["--json", "inbox"], bob)).trim()) as Json;
  const id = String((((inbox.items as Json[])[0] as Json).message as Json).id);
  const text = await okRun(h, ["inbox"], bob);
  for (const part of [id, "wake", '"quick question"']) expect(text).toContain(part);
  const read = await okRun(h, ["-p", "shop", "read", id], bob);
  expect(read).toContain("quick question");
  expect(read).toContain(`hmu -p shop reply ${id}`);
  // A reply outranks the DM as the reason.
  expect(await okRun(h, ["-p", "shop", "reply", id, "sure,", "go"], bob)).toContain(
    "woke @alex (reply)",
  );
  expect(await okRun(h, ["-p", "shop", "ack", id], bob)).toBe(`acked ${id}\n`);
  expect(await okRun(h, ["inbox"], bob)).toBe("inbox empty\n");
  expect(await h.run(["-p", "shop", "--json", "inbox", "--wake"])).toBe(EXIT_OK);
  expect((((jsonOut(h).items as Json[])[0] as Json).message as Json).body).toBe("sure, go");
});

test("history, threads, traces and changes", async () => {
  const [h, bob] = await shop();
  expect(await h.run(["-p", "shop", "--json", "send", "#*", "release", "at", "5"])).toBe(EXIT_OK);
  const id = idOf(jsonOut(h));
  await okRun(h, ["-p", "shop", "send", "#*", "ok", "--reply-to", id], bob);
  const chat = await okRun(h, ["-p", "shop", "chat", "all"]);
  expect(chat).toContain("@alex: release at 5");
  expect(chat).toContain("@bob: ok");
  expect((await okRun(h, ["-p", "shop", "thread", id])).trimEnd().split("\n").length).toBe(2);
  expect((await okRun(h, ["-p", "shop", "trace", id])).startsWith("@bob")).toBe(true);
  await okRun(h, ["-p", "shop", "edit", id, "release", "at", "6"]);
  expect(await okRun(h, ["-p", "shop", "pin", id])).toContain(`pinned ${id}`);
  expect(await h.runAs(bob, ["-p", "shop", "--json", "read", id])).toBe(EXIT_OK);
  const m = jsonOut(h);
  expect([m.body, m.pinned]).toEqual(["release at 6", true]);
  await okRun(h, ["-p", "shop", "delete", id]);
  expect(await okRun(h, ["-p", "shop", "read", id], bob)).toContain("(deleted)");
});

test("errors are clear and untrusted text is flattened", async () => {
  const [h, bob] = await shop();
  expect(await h.run(["--json", "send", "#*", "x"])).toBe(EXIT_ERROR);
  expect((jsonOut(h).error as Json).code).toBe("client.no_project");
  expect(await h.run(["-p", "shop", "--json", "send", "#nope", "x"])).toBe(EXIT_ERROR);
  const e = jsonOut(h).error as Json;
  expect([e.code, e.status]).toEqual(["address.not_found", 404]);
  h.err.take();
  // A body with a newline and an escape sequence shows as one plain line.
  await okRun(h, ["-p", "shop", "send", "dm:@bob", "line1\nline2\u001b[2J"]);
  const line = await okRun(h, ["inbox"], bob);
  expect(line).toContain('"line1 line2 [2J"');
  expect(line).not.toContain("\u001b");
});

test("two projects with the same names stay apart", async () => {
  const [h] = await shop();
  await okRun(h, ["project", "new", "lab"]);
  const carol = await h.tokenFor("carol");
  for (const p of ["shop", "lab"]) {
    addMember(h, projectId(h, p), "carol");
    await okRun(h, ["-p", p, "send", "dm:@carol", "same", "words"]);
  }
  // No HMU_PROJECT: every line names its project and a complete command.
  const lines = (await okRun(h, ["inbox"], carol)).trimEnd().split("\n");
  expect(lines.length).toBe(2);
  expect(lines.some((l) => l.includes(" shop ") && l.includes("-> hmu -p shop read "))).toBe(true);
  expect(lines.some((l) => l.includes(" lab ") && l.includes("-> hmu -p lab read "))).toBe(true);
  const first = lines[0] ?? "";
  const id = first.split(/\s+/)[0] ?? "";
  const p = first.includes("-p shop") ? "shop" : "lab";
  expect(await okRun(h, ["-p", p, "read", id], carol)).toContain(`-> hmu -p ${p} reply ${id}`);
});

/** The command after `-> hmu ` on the first line that has one, as args. */
function hint(out: string): string[] {
  const l = out.split("\n").find((x) => x.includes("-> hmu "));
  if (l === undefined) throw new Error(out);
  return (l.split("-> hmu ")[1] ?? "")
    .split(/\s+/)
    .filter((s) => s !== "")
    .map((s) => s.replaceAll('"', ""));
}

test("hints for a long project name run as printed", async () => {
  const [h, bob] = await shop();
  // 64 characters: the longest valid name; display columns cut it, the commands must not.
  const name = `p${"x".repeat(63)}`;
  await okRun(h, ["project", "new", name]);
  addMember(h, projectId(h, name), "bob");
  await okRun(h, ["-p", name, "send", "dm:@bob", "long", "one"]);
  const read = hint(await okRun(h, ["inbox"], bob));
  expect(read[1]).toBe(name);
  const reply = hint(await okRun(h, read, bob));
  // `reply ID "…"`: put real words where the placeholder is.
  reply.pop();
  reply.push("done");
  expect(await okRun(h, reply, bob)).toContain("woke @alex (reply)");
});

test("a thread opens from any of its messages", async () => {
  const [h, bob] = await shop();
  expect(await h.run(["-p", "shop", "--json", "send", "dm:@bob", "root"])).toBe(EXIT_OK);
  const root = idOf(jsonOut(h));
  expect(await h.runAs(bob, ["-p", "shop", "--json", "reply", root, "answer"])).toBe(EXIT_OK);
  const reply = idOf(jsonOut(h));
  for (const id of [root, reply]) {
    const out = await okRun(h, ["-p", "shop", "thread", id]);
    expect([id, out.includes(": root"), out.includes(": answer")]).toEqual([id, true, true]);
  }
});

test("files go up with send and come back with read", async () => {
  const [h, bob] = await shop();
  const path = join(h.dir, "plan.md");
  writeFileSync(path, "# Plan\n\n1. build arm64\n");
  const sent = await okRun(h, [
    "-p",
    "shop",
    "--json",
    "send",
    "dm:@bob",
    "Plan",
    "attached.",
    "--file",
    path,
  ]);
  const id = idOf(JSON.parse(sent.trim()) as Json);
  const shown = await okRun(h, ["-p", "shop", "read", id], bob);
  expect(shown).toContain("attached plan.md (");
  expect(shown).toContain("--file=plan.md\n");
  // Files are read on demand.
  expect(shown).not.toContain("build arm64");
  expect(await okRun(h, ["-p", "shop", "read", id, "--file", "plan.md"], bob)).toBe(
    "# Plan\n\n1. build arm64\n",
  );
  expect(await h.runAs(bob, ["-p", "shop", "--json", "read", id, "--file", "nope.md"])).toBe(
    EXIT_ERROR,
  );
  expect((jsonOut(h).error as Json).code).toBe("client.no_attachment");
});

test("retention is shown and set from the CLI", async () => {
  const [h, bob] = await shop();
  await okRun(h, ["-p", "shop", "group", "new", "ci", "--members", "@bob"]);
  expect(await okRun(h, ["-p", "shop", "retention", "show"])).toBe(
    "project  messages forever  attachments 90d\n",
  );
  const shown = await okRun(h, ["-p", "shop", "retention", "set", "#ci", "--messages", "30d"]);
  expect(shown.startsWith("#ci  messages 30d (own 30d, project forever)")).toBe(true);
  // A member can't; a chat can't lengthen the project's attachments.
  expect(await h.runAs(bob, ["-p", "shop", "retention", "set", "#ci", "--messages", "1d"])).toBe(
    EXIT_ERROR,
  );
  h.out.take();
  h.err.take();
  expect(
    await h.run(["-p", "shop", "--json", "retention", "set", "#ci", "--attachments", "100d"]),
  ).toBe(EXIT_ERROR);
  expect((jsonOut(h).error as Json).code).toBe("scope.forbidden");
  // A message with a lifetime.
  expect(
    await h.run(["-p", "shop", "--json", "send", "#ci", "token", "inside", "--ttl", "1h"]),
  ).toBe(EXIT_OK);
  expect(typeof (jsonOut(h).message as Json).expires_at).toBe("string");
});

test("ask collects and results show who answered", async () => {
  const [h, bob] = await shop();
  const out = await okRun(h, ["-p", "shop", "ask", "dm:@bob", "deploy", "now?", "--collect", "5m"]);
  const id = out.split(/\s+/)[1] ?? "";
  expect(out).toContain("answers count until");
  expect(out).toContain(`-> hmu -p shop results ${id}`);
  const open = await okRun(h, ["-p", "shop", "results", id]);
  expect(open.startsWith("open until ") && open.includes("@bob")).toBe(true);
  await okRun(h, ["-p", "shop", "reply", id, "go"], bob);
  h.clock.advance(5 * 60_000 + 1);
  const st = h.srv.state;
  expect(closeDue(st.db, st.projects, st.hub, h.clock.nowMs(), 1000)).toBe(1);
  const done = await okRun(h, ["-p", "shop", "results", id]);
  expect(done).toContain("1 answered, 0 no answer, 0 unseen, 0 not delivered");
  expect(
    done
      .split("\n")
      .some((l) => l.startsWith("@bob") && l.includes("answered") && l.includes('"go"')),
  ).toBe(true);
  // A window over a day is refused with the server's words.
  expect(await h.run(["-p", "shop", "ask", "dm:@bob", "x", "--collect", "2d"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("at most 1d");
});

test("a dash-named file reads back with the printed command", async () => {
  const [h, bob] = await shop();
  const path = join(h.dir, "-report.txt");
  writeFileSync(path, "all green\n");
  const id = idOf(
    JSON.parse(
      (
        await okRun(h, ["-p", "shop", "--json", "send", "dm:@bob", "report", "--file", path])
      ).trim(),
    ) as Json,
  );
  const shown = await okRun(h, ["-p", "shop", "read", id], bob);
  const cmd = shown
    .split("\n")
    .find((l) => l.includes("--file="))
    ?.split("-> hmu ")[1];
  if (cmd === undefined) throw new Error(shown);
  expect(cmd.endsWith("--file=-report.txt")).toBe(true);
  expect(await okRun(h, cmd.split(/\s+/), bob)).toBe("all green\n");
});

test("a FIFO is refused without waiting for a writer", async () => {
  const [h] = await shop();
  const fifo = join(h.dir, "pipe");
  execFileSync("mkfifo", [fifo]);
  const run = h.run(["-p", "shop", "send", "dm:@bob", "x", "--file", fifo]);
  const timeout = new Promise<string>((r) => setTimeout(() => r("blocked"), 5000));
  // Refused at once, not blocked on the open.
  expect(await Promise.race([run, timeout])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("not a regular file");
});
