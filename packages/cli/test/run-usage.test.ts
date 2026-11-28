/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The usage an ACP agent reports (`usage_update`): one feed's events, a Run's
// sessions added into the reported total, and the line `hmu ticket show`
// prints (the tests of crates/hmu/src/run_usage.rs, runner_acp_usage_tests.rs
// and work_fmt/usage.rs).

import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { usage } from "@hitmeup/proto";
import { Feed } from "../src/run-activity.ts";
import { report, Spent } from "../src/run-usage.ts";
import { amount, usageLine } from "../src/work-fmt-usage.ts";

const cost = (amount: number, currency = "USD"): usage.Cost => ({ amount, currency });
const use = (used: number, c?: usage.Cost): usage.Usage =>
  c === undefined ? { used, size: 1000 } : { used, size: 1000, cost: c };
const spent = (costs: usage.Cost[]) => {
  const s = new Spent();
  for (const c of costs) s.add(c);
  return s;
};
const feed = () => new Feed("acp", mkdtempSync(join(tmpdir(), "hmu-usage-")));

describe("a Run's total", () => {
  test("costs add up and the tokens are the last session's", () => {
    const now = use(300, cost(0.5));
    expect(report(spent([cost(0.25)]), now)).toEqual(use(300, cost(0.75)));
    // The first session alone is as it said.
    expect(report(new Spent(), now)).toEqual(now);
  });

  test("an event without cost shows only tokens, even after a costly session", () => {
    expect(report(spent([cost(0.25)]), use(10)).cost).toBeUndefined();
    expect(report(new Spent(), use(10)).cost).toBeUndefined();
  });

  test("totals are kept per currency", () => {
    const both = spent([cost(1, "EUR"), cost(0.5), cost(0.25)]);
    expect(report(both, use(5, cost(0.1))).cost?.amount).toBeCloseTo(0.85, 12);
    expect(report(both, use(5, cost(0.5, "EUR"))).cost).toEqual(cost(1.5, "EUR"));
    // A currency not seen before starts from its own.
    expect(report(both, use(5, cost(2, "GBP"))).cost).toEqual(cost(2, "GBP"));
  });

  test("a sum the server would refuse is not sent", () => {
    expect(report(spent([cost(1_000_000)]), use(1, cost(1))).cost).toBeUndefined();
  });
});

describe("one session's updates", () => {
  test("each update is read whole, and what is not a usage is skipped", () => {
    const f = feed();
    const say = (u: Record<string, unknown>) =>
      f.update({ sessionUpdate: "usage_update", ...u }, 1);
    say({ used: 10, size: 100, cost: { amount: 0.1, currency: "USD" } });
    expect(f.usage.take()?.used).toBe(10);
    // The same event again is not new; one without cost drops the cost.
    say({ used: 10, size: 100, cost: { amount: 0.1, currency: "USD" } });
    expect(f.usage.take()).toBeUndefined();
    say({ used: 20, size: 100 });
    expect(f.usage.take()).toEqual({ used: 20, size: 100 });
    // Without numbers, or out of bounds, an event says nothing; a cost out
    // of bounds is left out and the tokens stay.
    say({});
    say({ used: 1, size: 2_000_000_000_000 });
    say({ used: 1.5, size: 2 });
    expect(f.usage.take()).toBeUndefined();
    say({ used: 30, size: 100, cost: { amount: -3, currency: "USD" } });
    expect(f.usage.last).toEqual({ used: 30, size: 100 });
  });

  /** What a Run's sessions sent, in order; a session ends into the total as the Job does. */
  function sentBy(sessions: [number, usage.Cost | undefined][][]): usage.Usage[] {
    const total = new Spent();
    const sent: usage.Usage[] = [];
    for (const events of sessions) {
      const f = feed();
      for (const [used, c] of events) {
        f.update({ sessionUpdate: "usage_update", used, size: 1000, ...(c ? { cost: c } : {}) }, 1);
        const now = f.usage.take();
        if (now !== undefined) sent.push(report(total, now));
      }
      if (f.usage.cost !== undefined) total.add(f.usage.cost);
    }
    return sent;
  }

  test("several sessions add their costs and the tokens are the last session's", () => {
    const last = sentBy([[[900, cost(0.5)]], [[40, cost(0.25)]]]).at(-1);
    expect(last).toEqual(use(40, cost(0.75)));
  });

  test("a tokens-only session shows no cost and does not lose the earlier one", () => {
    expect(sentBy([[[900, cost(0.25)]], [[40, undefined]]]).at(-1)).toEqual(use(40));
    // A session that ends with a tokens-only update still counts its cost.
    const sent = sentBy([
      [
        [100, cost(0.5)],
        [200, undefined],
      ],
      [[40, cost(0.25)]],
    ]);
    expect(sent.at(-1)?.cost).toEqual(cost(0.75));
  });

  test("a new currency keeps the totals of the others", () => {
    const sent = sentBy([
      [[1, cost(0.5)]],
      [[2, cost(1, "EUR")]],
      [[3, cost(0.25)]],
      [[4, cost(0.5, "EUR")]],
    ]);
    expect(sent.map((u) => u.cost)).toEqual([
      cost(0.5),
      cost(1, "EUR"),
      cost(0.75),
      cost(1.5, "EUR"),
    ]);
  });
});

describe("the line of `hmu ticket show`", () => {
  test("tokens and cost show when the agent said them", () => {
    const r = { usage: { used: 12345, size: 200000, cost: { amount: 0.45, currency: "USD" } } };
    expect(usageLine(r)).toBe("  context: 12,345 of 200,000 tokens, cost 0.45 USD\n");
    const eur = { usage: { used: 7, size: 1000, cost: { amount: 2, currency: "EUR" } } };
    expect(usageLine(eur)).toBe("  context: 7 of 1,000 tokens, cost 2 EUR\n");
  });

  test("a small cost is not shown as zero", () => {
    expect(amount(0.123456)).toBe("0.1235");
    expect(amount(0.00004)).toBe("0.00004");
    expect(amount(0.0000008)).toBe("0.0000008");
    expect(amount(0.0000123456)).toBe("0.00001235");
    expect(amount(0.1 + 0.2)).toBe("0.3");
    expect(amount(1.5e-13)).toBe("1.5e-13");
    expect(amount(0)).toBe("0");
    expect(amount(1_000_000)).toBe("1000000");
    const r = { usage: { used: 1, size: 10, cost: { amount: 0.00004, currency: "USD" } } };
    expect(usageLine(r)).toBe("  context: 1 of 10 tokens, cost 0.00004 USD\n");
  });

  test("without a cost only tokens, and without usage nothing", () => {
    expect(usageLine({ usage: { used: 100, size: 1000 } })).toBe(
      "  context: 100 of 1,000 tokens\n",
    );
    expect(usageLine({ usage: null })).toBe("");
    expect(usageLine({})).toBe("");
  });
});
