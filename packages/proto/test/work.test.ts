/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board's move table, Request codes and Ticket names, as the Rust module
// tests check them (work.rs).

import { describe, expect, test } from "bun:test";
import { work } from "../src/index.ts";

const { RequestState, TicketState, requestMove, ticketMove } = work;
const REQUESTS = RequestState.options;
const TICKETS = TicketState.options;
const ok = (e: string | undefined) => e === undefined;

describe("work", () => {
  test("names go both ways", () => {
    for (const s of TICKETS) expect(TicketState.parse(s)).toBe(s);
    expect(TicketState.safeParse("landed").success).toBe(false);
  });

  test("a Request goes one way and only a person accepts or cancels", () => {
    expect(ok(requestMove("inbox", "shaping", "coordinator"))).toBe(true);
    expect(ok(requestMove("inbox", "shaping", "agent"))).toBe(false);
    expect(ok(requestMove("shaping", "building", "person"))).toBe(true);
    expect(requestMove("shaping", "building", "coordinator")).toBe("Only a person accepts a spec.");
    expect(ok(requestMove("inbox", "building", "person"))).toBe(false);
    // Replan: back to Shaping, by the lead or a person only.
    expect(ok(requestMove("building", "shaping", "person"))).toBe(true);
    expect(ok(requestMove("building", "shaping", "lead"))).toBe(true);
    expect(ok(requestMove("building", "shaping", "coordinator"))).toBe(false);
    expect(ok(requestMove("building", "shaping", "machine"))).toBe(false);
    expect(ok(requestMove("shaping", "inbox", "lead"))).toBe(false);
    expect(ok(requestMove("building", "cancelled", "person"))).toBe(true);
    expect(ok(requestMove("building", "cancelled", "coordinator"))).toBe(false);
    for (const end of ["done", "cancelled"] as const) {
      for (const to of REQUESTS) expect(ok(requestMove(end, to, "person"))).toBe(false);
    }
  });

  test("done is said only by the Queue", () => {
    for (const from of TICKETS) {
      for (const by of ["person", "coordinator", "agent", "machine"] as const) {
        expect(ok(ticketMove(from, "done", by))).toBe(false);
      }
    }
    expect(ok(ticketMove("queue", "done", "queue"))).toBe(true);
    expect(ok(ticketMove("accepted", "done", "queue"))).toBe(false);
  });

  test("a person moves a Ticket by hand up to accepted", () => {
    const path = ["backlog", "ready", "running", "review", "accepted"] as const;
    for (let i = 1; i < path.length; i++) {
      expect(
        ok(ticketMove(path[i - 1] as work.TicketState, path[i] as work.TicketState, "person")),
      ).toBe(true);
    }
    expect(ok(ticketMove("accepted", "queue", "person"))).toBe(false);
    expect(ok(ticketMove("review", "ready", "person"))).toBe(true);
    expect(ok(ticketMove("review", "running", "person"))).toBe(false);
    // Ready to Review is a person's move only.
    expect(ok(ticketMove("ready", "review", "person"))).toBe(true);
    for (const by of ["coordinator", "agent", "machine"] as const) {
      expect(ok(ticketMove("ready", "review", by))).toBe(false);
    }
    expect(ok(ticketMove("backlog", "running", "person"))).toBe(false);
  });

  test("an agent moves nothing and a coordinator only makes ready", () => {
    for (const from of TICKETS) {
      for (const to of TICKETS) {
        expect(ok(ticketMove(from, to, "agent"))).toBe(false);
        expect(ok(ticketMove(from, to, "coordinator"))).toBe(from === "backlog" && to === "ready");
      }
    }
  });

  test("an ended Ticket stays ended", () => {
    for (const end of ["done", "cancelled", "superseded"] as const) {
      for (const to of TICKETS) {
        for (const by of ["person", "machine", "queue"] as const) {
          expect(ok(ticketMove(end, to, by))).toBe(false);
        }
      }
    }
  });

  test("codes and Ticket names", () => {
    expect(work.validCode("site") && work.validCode("a1") && !work.validCode("1a")).toBe(true);
    expect(work.validCode("s") || work.validCode("Site") || work.validCode("too-long-code1")).toBe(
      false,
    );
    expect(work.codeFrom("Dark theme for cards")).toBe("dark");
    expect(work.codeFrom("  «Сайт» landing page")).toBe("landing");
    expect(work.codeFrom("!!!")).toBe("req");
    expect(work.codeFrom("Internationalisation")).toBe("internat");
    expect(work.ticketName("site", 2)).toBe("site#2");
    expect(work.parseTicketName("site#2")).toEqual({ code: "site", n: 2 });
    expect(work.parseTicketName("SITE-12")).toEqual({ code: "site", n: 12 });
    expect(work.parseTicketName("site#0")).toBeUndefined();
    expect(work.parseTicketName("site")).toBeUndefined();
  });

  test("the profile digest covers every field", () => {
    const d = work.profileDigest("hm", 1, "hitmeup", [["bun", "test"]], 3000);
    expect(d).toHaveLength(64);
    expect(work.profileDigest("hm", 2, "hitmeup", [["bun", "test"]], 3000)).not.toBe(d);
    expect(work.profileDigest("hm", 1, "hitmeup", [["bun", "test"]], 3000)).toBe(d);
  });
});
