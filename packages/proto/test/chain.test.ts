/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { ask, chain, settings } from "../src/index.ts";

const rule = (over: Record<string, unknown> = {}) => ({
  id: "to-beta",
  event: "group_release_published",
  link: "beta",
  text: "Archive {tag} of {repo}: {changelog}",
  ...over,
});

const rules = (v: unknown) => settings.check("chain_rules", v);

test("the settings schema accepts a list of rules", () => {
  expect(rules([rule(), rule({ id: "to-gamma", event: "request_done", link: "gamma" })]).ok).toBe(
    true,
  );
  expect(rules([]).ok).toBe(true);
});

test("a rule with an unknown event, an empty text, an unknown placeholder or a duplicate id is refused", () => {
  expect(rules([rule({ event: "tag_pushed" })]).ok).toBe(false);
  const empty = rules([rule({ text: "  " })]);
  expect(empty.ok).toBe(false);
  if (!empty.ok) expect(empty.why).toStartWith("`chain_rules`: `text` is empty.");
  const bad = rules([rule({ text: "{tag} {nope} {nope} {other}" })]);
  expect(bad.ok).toBe(false);
  if (!bad.ok) expect(bad.why).toContain("{nope}, {other}");
  const dup = rules([rule(), rule()]);
  expect(dup.ok).toBe(false);
  if (!dup.ok) expect(dup.why).toContain(chain.CHAIN_RULES_UNIQUE_ERROR);
});

test("more rules than the limit are refused", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => rule({ id: `r${i}` }));
  expect(rules(many(chain.CHAIN_RULES_MAX)).ok).toBe(true);
  expect(rules(many(chain.CHAIN_RULES_MAX + 1)).ok).toBe(false);
});

test("chain_depth_max defaults to 5 and takes 1 to 20", () => {
  expect(settings.defaults().chain_depth_max).toBe(5);
  expect(settings.defaults().chain_rules).toEqual([]);
  expect(settings.check("chain_depth_max", 1).ok).toBe(true);
  expect(settings.check("chain_depth_max", 20).ok).toBe(true);
  expect(settings.check("chain_depth_max", 0).ok).toBe(false);
  expect(settings.check("chain_depth_max", 21).ok).toBe(false);
});

test("the render function fills every known placeholder, empties a missing one, keeps other text", () => {
  const facts = {
    tag: "v1.2.0",
    commit: "abc123",
    release_url: "https://example.test/alpha/releases/v1.2.0",
    changelog: "Fixed things",
    repo: "alpha",
    request: "ALP-4",
    result: "All done",
  };
  expect(
    chain.renderChainText(
      "{tag}|{commit}|{release_url}|{changelog}|{repo}|{request}|{result}|{tag}",
      facts,
    ),
  ).toBe(
    "v1.2.0|abc123|https://example.test/alpha/releases/v1.2.0|Fixed things|alpha|ALP-4|All done|v1.2.0",
  );
  expect(chain.renderChainText("tag [{tag}] res [{result}]", { result: null })).toBe(
    "tag [] res []",
  );
  expect(chain.renderChainText("keep {unknown} and { tag } and $tag", { tag: "x" })).toBe(
    "keep {unknown} and { tag } and $tag",
  );
});

test("the check lists unknown placeholders once each", () => {
  expect(chain.unknownPlaceholders("{tag} {a} {b} {a}")).toEqual(["a", "b"]);
  expect(chain.unknownPlaceholders("plain {tag}")).toEqual([]);
});

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const MSG = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

test("offer and done parse with and without the chain fields", () => {
  const offer = {
    kind: "offer",
    title: "Archive",
    text: "Archive v1",
    ticket: { name: "ALP-1", title: "t" },
    asked_by: "alex",
    project_name: "alpha",
  };
  expect(ask.Event.safeParse(offer).success).toBe(true);
  const withChain = ask.Event.safeParse({ ...offer, chain: { depth: 2, source: "alpha/group-1" } });
  expect(withChain.success).toBe(true);
  expect(ask.Event.safeParse({ ...offer, chain: { depth: 0, source: "x" } }).success).toBe(false);
  expect(ask.Event.safeParse({ kind: "done", commits: [] }).success).toBe(true);
  const done = ask.Event.safeParse({ kind: "done", commits: [], result: "Finished" });
  expect(done.success).toBe(true);
  expect(
    ask.Envelope.safeParse({
      from: "a",
      to: "b",
      link: "l",
      op: 1,
      ask: ID,
      event: { kind: "message", message: MSG, author: { name: "n", project: "p" }, body: "hi" },
    }).success,
  ).toBe(true);
});

test("an origin view parses with and without the chain field", () => {
  const o = { ask: ID, project: "alpha", ticket: { name: "A", title: "t" }, asked_by: "alex" };
  expect(ask.OriginView.parse(o).chain).toBeUndefined();
  expect(ask.OriginView.parse({ ...o, chain: { depth: 3, source: "alpha/ALP-4" } }).chain).toEqual({
    depth: 3,
    source: "alpha/ALP-4",
  });
});
