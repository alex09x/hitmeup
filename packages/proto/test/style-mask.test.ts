/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The style linter and the secret mask, as the Rust module tests check them
// (style.rs, mask.rs).

import { describe, expect, test } from "bun:test";
import { longSentences, looksEnglish, MASK, mask } from "../src/index.ts";

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
const long = (body: string) => longSentences(body, 25);

describe("style", () => {
  test("long sentences have exact byte spans", () => {
    const short = "Сборка зелёная.";
    const sentence = `The ${words(30)} end.`;
    const body = `${short} ${sentence} Done.`;
    const f = long(body);
    expect(f).toHaveLength(1);
    const [first] = f;
    expect(Buffer.from(body).subarray(first?.start, first?.end).toString()).toBe(sentence);
    expect(first?.words).toBe(32);
  });

  test("code and quotes are not prose", () => {
    const w = words(40);
    expect(long(`See \`${w}\` here.\n\`\`\`\n${w}\n\`\`\`\n> ${w}\nShort tail.`)).toEqual([]);
  });

  test("indented code blocks are code, but continuations are prose", () => {
    const w = words(26);
    expect(long(`Build log:\n\n    ${w}\n`)).toEqual([]);
    expect(long(`    ${w}`)).toEqual([]);
    expect(long(`Log:\n\n\t${w}\n\nDone.`)).toEqual([]);
    expect(long(`Log:\n\n  \t${w}`)).toEqual([]);
    expect(long(`Log:\n\n   ${w}`)).toHaveLength(1);
    expect(long(`This sentence goes on\n    ${w}`)).toHaveLength(1);
  });

  test("headings and lazy quotes are classified as blocks", () => {
    const w = words(26);
    expect(long(`# Log\n    ${w}\n`)).toEqual([]);
    expect(long(`## Build 2\n    ${w}`)).toEqual([]);
    expect(long(`> quoted start\n${w}\n`)).toEqual([]);
    expect(long(`# ${w}`)).toHaveLength(1);
    expect(long(`- ${w}`)).toHaveLength(1);
  });

  test("code follows the CommonMark delimiter rules", () => {
    const w = words(40);
    expect(long(`See \`\`the ${w} \` x\`\` here.`)).toEqual([]);
    expect(long(`See \`the\n${w}\` here.`)).toEqual([]);
    expect(long(`\`\`\`\n~~~\n${w}\n\`\`\`\`\nShort.`)).toEqual([]);
    expect(long(`\`\`\`\`\n\`\`\`\n${w}\n\`\`\`\`\nShort.`)).toEqual([]);
    expect(long(`A \` then ${w}.`)).toHaveLength(1);
  });

  test("an HTML block is not prose, inline HTML is", () => {
    expect(long(`<div>\n${words(30)}\n</div>`)).toEqual([]);
    expect(long(`Text <b>${words(30)}</b> end.`)).toHaveLength(1);
  });

  test("decimals and abbreviations do not split wrongly", () => {
    const body = `The value is 3.14, e.g. close to pi and ${words(10)}.`;
    expect(long(body)).toEqual([]);
    expect(longSentences(body, 10)).toHaveLength(1);
  });

  test("English is recognised and other scripts are not", () => {
    expect(looksEnglish("The build is green and the tests pass.")).toBe(true);
    expect(looksEnglish("Сборка зелёная, тесты проходят.")).toBe(false);
    expect(looksEnglish("构建成功，测试通过。")).toBe(false);
    expect(looksEnglish("Der Build ist grün.")).toBe(false);
    expect(looksEnglish("```\nthe the the\n```")).toBe(false);
  });
});

describe("mask", () => {
  test("secrets in commands and URLs are masked, and masking twice changes nothing", () => {
    const cases: [string, string][] = [
      [
        "curl -H 'Authorization: Bearer abc123' https://api.example.com/v1",
        "curl -H 'Authorization: Bearer *** https://api.example.com/v1",
      ],
      ["curl -H 'X-Api-Key: s3cr3t' x", "curl -H 'X-Api-Key: *** x"],
      ["export GITHUB_TOKEN=ghp_abc && run", "export GITHUB_TOKEN=*** && run"],
      ["run --password='hunter2' -v", "run --password='***' -v"],
      ["deploy api_key=xyz secret=1 key=2", "deploy api_key=*** secret=*** key=***"],
      ["git clone https://user:pw@github.com/o/r.git", "git clone https://***@github.com/o/r.git"],
      ["fetch https://h.example/p?token=abc&x=1#frag", "fetch https://h.example/p?***#frag"],
      ["echo dGhpcyBpcyBhIHZlcnkgbG9uZyBzZWNyZXQga2V5IDEyMzQ1Ng==", "echo ***"],
      ["bearer abcdef", "bearer ***"],
      ['{"token":"abc123"}', '{"token":"***"}'],
      [
        '{"user":"ann","password":"x","api_key":"k\\"q","n":"1"}',
        '{"user":"ann","password":"***","api_key":"***","n":"1"}',
      ],
      ['{"token": "abc123", "ok": true}', '{"token": *** "ok": true}'],
    ];
    for (const [raw, want] of cases) {
      expect(mask(raw)).toBe(want);
      expect(mask(want)).toBe(want);
    }
    expect(MASK).toBe("***");
  });

  test("ordinary work stays readable", () => {
    for (const plain of [
      "cargo test -p hmu --lib route",
      "crates/hmu/src/runner_agent.rs",
      "grep -rn token_hash src",
      "https://docs.rs/serde/latest/serde/",
    ]) {
      expect(mask(plain)).toBe(plain);
    }
  });
});
