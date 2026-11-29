/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import assert from "node:assert/strict";
import test from "node:test";
import {whatHappened,whatToCheck} from "../assets/work/decision.mjs";
import {stateText} from "../assets/work/board.mjs";

const candidate={head_sha:"a".repeat(40),base_sha:"b".repeat(40),facts:{checks:[{exit:0},{exit:1}]}};

test("a Review card for a conflict resolution says what happened and what to check",()=>{
  const t={state:"review",waits:"person",conflict_unchecked:true,failed_reviews:0,rev:7};
  const happened=whatHappened(t,candidate).join(" ");
  assert.match(happened,/resolved a conflict itself/);
  assert.match(happened,/No one has checked/);
  const check=whatToCheck(t,candidate).join(" ");
  assert.match(check,/Ticket revision 7\./);
  assert.match(check,/1 of 2 checks passed/);
  assert.match(check,/Conflict note/);
});

test("a paused landing and a failed-run Ticket are told in plain words",()=>{
  assert.match(whatHappened({state:"queue",queue_problem:"refused"},null).join(" "),/could not land/);
  assert.match(whatHappened({state:"ready"},null).join(" "),/no green result/);
});

test("the board shows the next step of a Ticket that waits for a person",()=>{
  assert.equal(stateText({state:"review",waits:"person",next_step:"Press Accept."}),"Press Accept.");
  assert.equal(stateText({state:"review",waits:"person"}),"Waits for a person");
});
