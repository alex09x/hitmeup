/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Message text output, as the Rust tests of msgfmt.rs, proposalfmt.rs,
// messages.rs and files.rs check it.

import { describe, expect, test } from "bun:test";
import { mimeOf } from "../src/files.ts";
import { selectorChat } from "../src/messages.ts";
import * as fmt from "../src/msgfmt.ts";

describe("message text", () => {
  test("style warnings name the sentence", () => {
    const v = {
      message: { id: "M1", chat: { kind: "dm", id: "T" }, body: "Ok. Too long here." },
      recipients: 1,
      notified: [],
      warnings: [
        { code: "style.sentence_too_long", span: { start: 4, end: 18 }, words: 31, max_words: 25 },
      ],
    };
    expect(
      fmt
        .sent(v)
        .endsWith('warning: style.sentence_too_long: 31 words (limit 25): "Too long here."\n'),
    ).toBe(true);
  });

  test("printed commands quote whole values", () => {
    expect(fmt.arg("build.log")).toBe("build.log");
    expect(fmt.arg("x'; echo marker; #")).toBe("'x'\\''; echo marker; #'");
    expect(fmt.arg("my  report.txt")).toBe("'my  report.txt'");
    expect(fmt.arg("")).toBe("''");
    expect(fmt.arg("n".repeat(255))).toBe("n".repeat(255));
    expect(fmt.arg("a\x1b[2J")).toBe("'a?[2J'");
    const m = {
      id: "M1",
      chat: { kind: "dm", id: "T" },
      from: { name: "a" },
      body: "x",
      created_at: "t",
      attachments: [{ name: "x'; rm -rf ~; #", size: 3, expired: false }],
    };
    expect(fmt.message(m, "shop")).toContain("--file='x'\\''; rm -rf ~; #'");
  });

  test("untrusted text is one safe line", () => {
    expect(fmt.line("a\nb\x1b[2Jc", 80)).toBe("a b [2Jc");
    expect(fmt.line("x".repeat(10), 5)).toBe("xxxx…");
    expect(fmt.body("one\ntwo\x07")).toBe("one\ntwo");
    expect(fmt.line("a\u{202e}b\u{200b}c")).toBe("a b c");
  });

  test("inbox and send lines", () => {
    const names = new Map([["P1", "shop"]]);
    const d = {
      items: [
        {
          attention: "wake",
          reason: "role",
          taken_by: null,
          message: {
            id: "M1",
            project_id: "P1",
            chat: { kind: "group", name: "ops" },
            from: { name: "alex" },
            body: "hi\nthere",
          },
        },
        {
          attention: "wake",
          reason: "mentioned",
          taken_by: "S1",
          retired: "access_revoked",
          message: {
            id: "M0",
            project_id: "P2",
            chat: { kind: "group", name: "ops" },
            from: { name: "alex" },
            body: "old",
          },
        },
      ],
    };
    const lines = fmt.inbox(d, names).split("\n");
    expect(lines[0]?.startsWith("M1  shop       wake    role         #ops")).toBe(true);
    expect(lines[0]?.includes('"hi there"') && lines[0]?.endsWith("-> hmu -p shop read M1")).toBe(
      true,
    );
    expect(lines[1]).toBe("history (no longer actionable):");
    expect(lines[2]?.startsWith("M0  P2 ") && lines[2]?.endsWith("(access_revoked)")).toBe(true);
    expect(lines[2]?.includes("read M0")).toBe(false);
    const v = {
      message: { id: "M2", chat: { kind: "dm", id: "T" } },
      recipients: 1,
      notified: [{ name: "bob", reason: "dm" }],
    };
    expect(fmt.sent(v)).toBe("sent M2 to dm:T: 1 recipients, woke @bob (dm)\n");
    expect(fmt.inbox({ items: [] }, names)).toBe("inbox empty\n");
    expect(fmt.inbox({ items: [], next: "C9" }, names)).toBe(
      "nothing readable on this page\nmore: hmu inbox --cursor C9\n",
    );
    const m = {
      id: "M3",
      chat: { kind: "group", name: "ops" },
      from: { name: "a" },
      body: "x",
      created_at: "t",
    };
    expect(fmt.message(m, "shop").endsWith('-> hmu -p shop reply M3 "…"\n')).toBe(true);
  });

  test("each proposal state says what happened and what next", () => {
    const cmd = "hmu --as shop/builder -p shop";
    const p = (v: unknown) => fmt.proposal({ proposal: v }, cmd);
    expect(fmt.queued({ id: "P1", status: "queued" }, cmd)).toBe(
      "proposed P1 (queued): the project that keeps this chat posts it\n-> hmu --as shop/builder -p shop proposal P1\n",
    );
    expect(p({ id: "P1", status: "accepted", message_id: "M1" })).toBe(
      "proposal P1 accepted: message M1\n-> hmu --as shop/builder -p shop thread M1\n",
    );
    expect(p({ id: "P1", status: "refused", reason: "no seat" })).toBe(
      "proposal P1 refused: no seat\n",
    );
    expect(p({ id: "P1", status: "unknown", reason: "link gone" })).toContain(
      "no answer came (link gone)",
    );
    expect(p({ id: "P1", status: "queued", attempts: 3, last_error: "503" })).toBe(
      "proposal P1 queued, 3 attempts; last error: 503\n",
    );
    expect(p({ id: "P1", status: "queued" })).toBe("proposal P1 queued\n");
  });

  test("a selector is a group and whom to wake", () => {
    expect(selectorChat("#ops:agents")).toEqual(["#ops", "#ops:agents"]);
    expect(selectorChat("#ops:agents", "#ops:%oncall")).toEqual(["#ops", "#ops:%oncall"]);
    expect(selectorChat("dm:@bob")).toEqual(["dm:@bob", undefined]);
    expect(selectorChat("#ops")).toEqual(["#ops", undefined]);
  });

  test("content types by extension", () => {
    expect(mimeOf("plan.MD")).toBe("text/markdown");
    expect(mimeOf("build.log")).toBe("text/plain");
    expect(mimeOf("noext")).toBe("application/octet-stream");
    expect(mimeOf("x.constructor")).toBe("application/octet-stream");
  });
});
