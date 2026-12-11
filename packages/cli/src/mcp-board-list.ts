/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The schemas of the board tools of `hmu mcp`: one tool for each operation of
// `hmu board`, `hmu waiting`, `hmu request ...` and `hmu ticket ...`. They
// are listed after the message tools, in the same schema style.

const obj = (props: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: props,
  required,
  additionalProperties: false,
});
const code = { type: "string", minLength: 1, description: "The Request's code, e.g. site." };
const name = {
  type: "string",
  minLength: 1,
  description: "The Ticket's name: its Request's code and number, e.g. site#2.",
};
const note = { type: "string", minLength: 1, description: "A note kept in the item's log." };
// An optional note may be empty: it is then sent as no note.
const optNote = {
  type: "string",
  minLength: 0,
  description: "A note kept in the item's log; an empty one is no note.",
};
const key = {
  type: "string",
  minLength: 1,
  description: "Idempotency key: a retry with it never creates twice.",
};
const text = { type: "string", minLength: 1, description: "The text of the item." };
const ifRev = (why: string) => ({
  type: "integer",
  description: `The revision you read (\`rev\` of the item); ${why} A newer revision is refused with work.stale.`,
});
const clearable = (description: string) => ({ type: "string", minLength: 0, description });
const strings = (description: string) => ({
  type: "array",
  items: { type: "string", minLength: 1 },
  description,
});
// For `ticket_edit`: an empty array would read as "not given", so it is refused.
const someStrings = (description: string) => ({ ...strings(description), minItems: 1 });

/** The board tools, as `tools/list` returns them after the message tools. */
export const BOARD_TOOLS = [
  {
    name: "board",
    description: "The whole board: every Request with its Tickets, by state.",
    inputSchema: obj({}),
  },
  {
    name: "waiting",
    description:
      "What on the board waits for you: the items that ask you for an answer or a decision.",
    inputSchema: obj({}),
  },
  {
    name: "request_list",
    description:
      'The Requests of the project, optionally of one state. A Request whose plan the reviewer sent to a person has `card_kind: "decision"` and its `plan_question`.',
    inputSchema: obj({
      state: { type: "string", minLength: 1, description: "Only Requests in this state." },
    }),
  },
  {
    name: "request_show",
    description: "One Request in full: its spec, shape, questions, Tickets and `rev`.",
    inputSchema: obj({ code }, ["code"]),
  },
  {
    name: "request_new",
    description: "Put a new Request in the Inbox of a chat.",
    inputSchema: obj(
      {
        chat: {
          type: "string",
          minLength: 1,
          description: "The chat the Request belongs to, e.g. #site.",
        },
        title: {
          type: "string",
          minLength: 1,
          description: "The title; a long one is split by the server.",
        },
        code: {
          type: "string",
          minLength: 1,
          description: "A code for the Request; the server chooses one without it.",
        },
        text,
        key,
      },
      ["chat", "title"],
    ),
  },
  {
    name: "request_spec",
    description: "Write the spec of a Request. A shaped Request needs `if_rev`.",
    inputSchema: obj(
      {
        code,
        spec: { type: "string", minLength: 1, description: "The spec text." },
        if_rev: ifRev("Needed for a shaped Request."),
      },
      ["code", "spec"],
    ),
  },
  {
    name: "request_answer",
    description: "Answer the questions of a round of a Request's plan.",
    inputSchema: obj(
      {
        code,
        round: { type: "integer", minimum: 0, description: "The round answered." },
        if_rev: ifRev("Required."),
        choices: {
          type: "string",
          minLength: 1,
          description: "The choices, as the CLI's --choices.",
        },
        recommended: {
          type: "boolean",
          description: "Take the recommended choice of every question.",
        },
      },
      ["code", "round", "if_rev"],
    ),
  },
  {
    name: "request_return",
    description: "Return a draft of a Request to the Coordinator, with a note.",
    inputSchema: obj({ code, if_rev: ifRev("Required."), note }, ["code", "if_rev", "note"]),
  },
  {
    name: "request_move",
    description:
      "Move a Request to a state (shaping, building, cancelled, ...). Moving to building needs `if_rev`.",
    inputSchema: obj(
      {
        code,
        to: { type: "string", minLength: 1, description: "The state to move to." },
        note: optNote,
        if_rev: ifRev("Needed to move to building."),
      },
      ["code", "to"],
    ),
  },
  {
    name: "ticket_list",
    description:
      "The Tickets of the board, as the server gives them; `request` narrows them to one Request.",
    inputSchema: obj({ request: code }),
  },
  {
    name: "ticket_show",
    description: "One Ticket in full: its text, criteria, runs, checks, candidate and `rev`.",
    inputSchema: obj({ name }, ["name"]),
  },
  {
    name: "ticket_new",
    description: "Add a Ticket to a Request.",
    inputSchema: obj(
      {
        request: code,
        title: { type: "string", minLength: 1, description: "The Ticket's title." },
        text,
        criteria: strings("The criteria that say it is done."),
        profile: {
          type: "string",
          minLength: 1,
          description: "The profile of the Runner that builds it.",
        },
        blocked_by: strings("Names of Tickets that must be accepted first."),
        key,
      },
      ["request", "title"],
    ),
  },
  {
    name: "ticket_edit",
    description: "Change a Ticket. What is not given stays; `no_blocks` clears its blockers.",
    inputSchema: obj(
      {
        name,
        title: { type: "string", minLength: 1, description: "A new title." },
        text: clearable("The new text; an empty string clears it."),
        criteria: someStrings(
          "The criteria, replacing the old; give at least one (criteria cannot be made empty) or leave the field out to keep them.",
        ),
        profile: clearable("The check profile; an empty string takes it away."),
        blocked_by: someStrings(
          "The blockers, replacing the old; give at least one, or use no_blocks: true to clear them.",
        ),
        no_blocks: { type: "boolean", description: "true clears the blockers." },
        if_rev: ifRev("Without it the Ticket's current one is used."),
      },
      ["name"],
    ),
  },
  {
    name: "ticket_move",
    description:
      "Move a Ticket to a state. A move to queue retries its landing and needs `if_rev`.",
    inputSchema: obj(
      {
        name,
        to: { type: "string", minLength: 1, description: "The state to move to." },
        note: optNote,
        if_rev: ifRev("Needed to move to queue."),
      },
      ["name", "to"],
    ),
  },
  {
    name: "ticket_take",
    description: "Take a Ticket that is Ready: it goes to Running.",
    inputSchema: obj({ name }, ["name"]),
  },
  {
    name: "ticket_accept",
    description: "Accept a Ticket in review, for the revision you read.",
    inputSchema: obj({ name, note: optNote, if_rev: ifRev("Required.") }, ["name", "if_rev"]),
  },
  {
    name: "ticket_return",
    description: "Return a Ticket for a fix, with a note on what is wrong.",
    inputSchema: obj({ name, note, if_rev: ifRev("Required.") }, ["name", "note", "if_rev"]),
  },
  {
    name: "ticket_diff",
    description:
      "What a person accepts: the candidate's change against its base, as files (status, path) and a patch cut at 64 KiB with `truncated`. It is read from a Git repository of the project on the machine this server runs on; with none there, the call is refused (client.no_repository). It reads no database and runs nothing you give.",
    inputSchema: obj({ name }, ["name"]),
  },
  {
    name: "wait",
    description:
      "Wait until something on the board waits for you. Returns the items at once if some wait, else after the time: `{timed_out: true, items: []}` (not an error). One call waits at most 60 seconds; call again to keep waiting.",
    inputSchema: obj({
      timeout_s: {
        type: "integer",
        minimum: 0,
        description: "Seconds to wait (default 30); more than 60 is limited to 60.",
      },
    }),
  },
];
