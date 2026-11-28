/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A message's small Markdown is drawn (crates/hitmeup-desktop
// tests/markdown_view.rs): a code block in its panel, bold and code in a line,
// the row keeping the text as written; a reply shows what it answers. Text is
// set as text, never parsed as HTML.

import { expect, test } from "bun:test";
import { group, msg, openOps, page, rig } from "./support.ts";

function ops(msgs: unknown[]) {
  const r = rig([group("G", "ops")]);
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(load, page(msgs));
  r.sync();
  openOps(r);
  return r;
}

test("a code block is drawn and the text kept", () => {
  const body = "Done in `builder/x`:\n\n```\ncargo test\n```\n- **ok** <b>not html</b>";
  const r = ops([msg("m1", 1, ["bob", "agent"], body)]);
  const code = r.find("md-code");
  expect(code?.textContent).toBe("cargo test");
  expect(r.desk.rows()[0]?.body).toBe(body);
  const row = r.find("message-m1");
  expect(row?.querySelector("code")?.textContent).toBe("builder/x");
  expect(row?.querySelector("strong")?.textContent).toBe("ok");
  // Markup in the text is text.
  expect(row?.querySelector("b")).toBeNull();
  expect(row?.textContent).toContain("<b>not html</b>");
});

test("a reply shows what it answers", () => {
  const r = ops([
    msg("m1", 1, ["alex", "human"], "OK to roll out?"),
    msg("m2", 2, ["builder", "agent"], "yes", { reply_to: "m1" }),
  ]);
  expect(r.desk.rows()[1]?.reply).toBe("alex · 09:01 — OK to roll out?");
  expect(r.find("reply-line-m2")?.textContent).toBe("↳ alex · 09:01 — OK to roll out?");
});
