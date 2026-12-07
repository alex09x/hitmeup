/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {afterEach, beforeEach, expect, test} from "bun:test";
import {installDom} from "./fake-dom";

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());

const tags = (n: any): string[] => [n.tagName, ...n.children.flatMap(tags)];
const all = (n: any, p: (x: any) => boolean): any[] => [...(p(n) ? [n] : []), ...n.children.flatMap((c: any) => all(c, p))];

async function setup(fields: Record<string, string>, comments: any[] = []) {
  const {detailComments} = await import("../assets/work/comments.mjs");
  const calls: any[] = [];
  const ctx = {signal: new AbortController().signal, role: "owner", api: async (path: string, opts: any) => { calls.push({path, ...opts}); return {}; }, refresh: async () => {}};
  const obj = {rev: 1, may_post: true, comments_local: true, comment_fields: fields, comments};
  return {ui: detailComments(ctx, obj, "/t"), calls, obj};
}

test("markup becomes elements, nested lists included", async () => {
  const {markdownView} = await import("../assets/work/report-view.mjs");
  const root = markdownView("# T\n\nA **b** *i* `c` [l](https://x.io).\n\n- one\n  - two\n- three\n\n```js\nlet a;\n```\n");
  const t = tags(root);
  for (const want of ["H3", "P", "STRONG", "EM", "CODE", "A", "UL", "LI", "PRE"]) expect(t).toContain(want);
  expect(all(root, n => n.tagName === "UL").length).toBe(2);
  expect(all(root, n => n.tagName === "A")[0].href).toBe("https://x.io");
});

test("raw HTML and unsafe links stay text and create no element", async () => {
  const {markdownView} = await import("../assets/work/report-view.mjs");
  const root = markdownView("<img src=x onerror=alert(1)> and <b>no</b> [bad](javascript:alert(1))");
  const t = tags(root);
  for (const bad of ["IMG", "B", "A"]) expect(t).not.toContain(bad);
  expect(root.textContent).toContain("<img src=x onerror=alert(1)>");
  expect(root.textContent).toContain("javascript:alert(1)");
});

test("a comment on a formatted sentence anchors on source characters", async () => {
  const {validAnchor} = await import("../assets/work/comment-state.mjs");
  const report = "# Title\n\nSome **bold** words. Next one.\n";
  const {ui, calls, obj} = await setup({report});
  const field = ui.field("report", "", "div", "bodytext", "", true);
  dom.body.append(field);
  const bold = all(field, n => n.textContent === "bold" && n.getAttribute("role") === "button")[0];
  bold.onclick();
  const area = all(field, n => n.tagName === "TEXTAREA")[0];
  area.value = "Fix"; area.oninput();
  all(field, n => n.tagName === "BUTTON" && n.textContent === "Add the comment")[0].click();
  all(ui.returnControls(), n => n.tagName === "BUTTON" && n.textContent === "Return with 1 comment")[0].click();
  await new Promise(r => setImmediate(r));
  const anchor = calls[0].body.comments[0].anchor;
  expect(anchor.quote).toBe("Some **bold** words.");
  expect(Array.from(report).slice(anchor.range.start, anchor.range.end).join("")).toBe(anchor.quote);
  expect(validAnchor(anchor, obj.comment_fields)).toBe(true);
});

test("a thread is drawn after its block; a stale one goes to Earlier text", async () => {
  const report = "First para.\n\nSecond para.\n";
  const {anchorAt} = await import("../assets/work/comment-state.mjs");
  const thread = (id: string, anchor: any) => ({id, anchor, original: {quote: anchor.quote}, messages: [{kind: "answer", body: "msg " + id, by: "a", at: "now"}], settled: false});
  const good = thread("g", anchorAt("report", report, {start: 13, end: 25}));
  const stale = thread("s", {target: "report", quote: "gone", range: {start: 0, end: 4}});
  const {ui} = await setup({report}, [good, stale]);
  const field = ui.field("report", "", "div", "bodytext", "", true);
  expect(field.children.map((n: any) => n.className.split(" ")[0])).toEqual(["md-p", "md-p"]);
  expect(field.children[1].children.map((n: any) => n.className.split(" ")[0])).toEqual(["comment-sentence", "comment-thread"]);
  expect(field.textContent).toContain("msg g");
  const earlier = ui.earlier();
  expect(earlier.textContent).toContain("msg s");
  expect(earlier.textContent).not.toContain("msg g");
});

test("a thread follows its own sentence, not the end of the paragraph", async () => {
  const report = "One here. Two here. Three here.\n";
  const {anchorAt} = await import("../assets/work/comment-state.mjs");
  const anchor = anchorAt("report", report, {start: 0, end: 9});
  const t = {id: "g", anchor, original: {quote: anchor.quote}, messages: [{kind: "answer", body: "msg g", by: "a", at: "now"}], settled: false};
  const {ui} = await setup({report}, [t]);
  const field = ui.field("report", "", "div", "bodytext", "", true);
  const kids = field.children[0].children.map((n: any) => n.className.split(" ")[0]);
  expect(kids).toEqual(["comment-sentence", "comment-thread", "comment-sentence", "comment-sentence"]);
});

test("a thread follows a sentence that ends inside bold text", async () => {
  const report = "**First. Second.** Third. Last.\n";
  const {anchorAt} = await import("../assets/work/comment-state.mjs");
  const mk = (id: string, start: number, end: number) => {
    const anchor = anchorAt("report", report, {start, end});
    return {id, anchor, original: {quote: anchor.quote}, messages: [{kind: "answer", body: "msg " + id, by: "a", at: "now"}], settled: false};
  };
  const {ui} = await setup({report}, [mk("a", 0, 9)]);
  const field = ui.field("report", "", "div", "bodytext", "", true);
  const kids = field.children[0].children.map((n: any) => n.className.split(" ")[0] + ":" + (n.tagName === "STRONG" ? "strong" : ""));
  expect(kids[0]).toBe(":strong");
  expect(kids[1]).toBe("comment-thread:");
  expect(kids.filter((k: string) => k === "comment-thread:").length).toBe(1);
  expect(field.children.length).toBe(1);
});

test("other fields keep the plain sentence view", async () => {
  const {ui} = await setup({plan: "# One. Two."});
  const field = ui.field("plan", "");
  expect(tags(field)).not.toContain("H3");
  expect(all(field, n => n.className === "comment-sentence").map(n => n.textContent)).toEqual(["# One.", " Two."]);
});
