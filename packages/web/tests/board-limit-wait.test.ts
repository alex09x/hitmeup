/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket that waits only for a weekly limit says on its card which agent
// (and provider) it awaits and when the week resets in the viewer's zone, or
// that the reset time is not known; it stays in its column and the note is
// gone once the server stops sending it.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { plugin } from "bun";
import { installDom } from "./fake-dom";

plugin({
  name: "web-public-modules",
  setup(build) {
    build.onResolve({ filter: /route-text\.mjs$/ }, () => ({
      path: `${import.meta.dir}/../assets/work/route-text.ts`,
    }));
  },
});
const { limitWaitText } = await import("../assets/work/route-text.ts");
const { drawBoard, updateBoard } = await import("../assets/work/board.mjs");

let dom: ReturnType<typeof installDom>;
beforeEach(() => {
  dom = installDom();
});
afterEach(() => dom.restore());

const at = 1_795_000_000;
const view = (resets_at: number | null) => ({
  role: "build",
  agents: [{ agent: "codex-b", provider: "codex", resets_at }],
  resets_at,
});

test("the note names the agent and provider and shows the reset in the viewer's zone", () => {
  const text = limitWaitText(view(at));
  expect(text).toContain("codex-b (Codex)");
  expect(text).toContain(`resets ${new Date(at * 1000).toLocaleString()}`);
});

test("an unknown reset is said to be unknown", () => {
  const text = limitWaitText(view(null));
  expect(text).toContain("codex-b (Codex)");
  expect(text).toContain("reset time not known");
  expect(text).not.toContain("resets ");
});

test("several agents are listed", () => {
  const text = limitWaitText({
    agents: [
      { agent: "a", provider: "claude" },
      { agent: "b", provider: "codex" },
    ],
    resets_at: at,
  });
  expect(text).toContain("a (Claude), b (Codex)");
});

const ticket = (limit_wait: unknown) => ({
  id: "t1",
  n: 1,
  name: "lw#1",
  title: "T1",
  state: "ready",
  wait_reason: null,
  waits: null,
  blocked_by: [],
  limit_wait,
});
const dataOf = (limit_wait: unknown) => ({
  requests: [{ code: "lw", state: "building", title: "R", tickets: [ticket(limit_wait)] }],
  planner_places: ["dev"],
  work_group_hints: [],
});
function mount(data: unknown) {
  const life = new AbortController();
  const ctx = {
    project: "lwp",
    scope: "/projects/lwp",
    waits: [],
    link: () => "#",
    signal: life.signal,
    api: async () => ({}),
    go: () => {},
  };
  const root = drawBoard(ctx, data, ["dev"]);
  dom.body.append(root);
  let current = data;
  return {
    root,
    update(next: unknown) {
      const old = current;
      current = next;
      updateBoard(root, drawBoard(ctx, next, ["dev"]), old, next, ctx);
    },
  };
}
// biome-ignore lint/suspicious/noExplicitAny: the fake DOM has no shared types
const ready = (root: any) =>
  // biome-ignore lint/suspicious/noExplicitAny: the fake DOM has no shared types
  root.querySelectorAll(".lanes--5 .lane").find((l: any) => l.dataset.state === "ready");
// biome-ignore lint/suspicious/noExplicitAny: the fake DOM has no shared types
const note = (root: any) => ready(root).querySelector(".limit-wait");

test("a waiting card shows the awaited agent and reset in its column, then updates and clears", () => {
  const { root, update } = mount(dataOf(view(at)));
  expect(note(root).textContent).toContain("codex-b (Codex)");
  expect(note(root).textContent).toContain(`resets ${new Date(at * 1000).toLocaleString()}`);
  expect(ready(root).querySelectorAll(".card")).toHaveLength(1);
  update(dataOf(view(null)));
  expect(note(root).textContent).toContain("reset time not known");
  expect(ready(root).querySelectorAll(".card")).toHaveLength(1);
  const other = { agents: [{ agent: "claude-a", provider: "claude", resets_at: at }], resets_at: at };
  update(dataOf(other));
  expect(note(root).textContent).toContain("claude-a (Claude)");
  expect(note(root).textContent).not.toContain("codex-b");
  update(dataOf(null));
  expect(note(root)).toBeNull();
  expect(ready(root).querySelectorAll(".card")).toHaveLength(1);
});
