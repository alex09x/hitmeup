/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET /a2a/{project}/{agent}/.well-known/agent-card.json` (hitmeup-server
// a2a/card.rs): the AgentCard of one exposed agent. Only a peer the agent is
// exposed to gets it, with a live credential: an unexposed agent's name and
// skills are not public, and a wrong credential is the same 401 as on the
// endpoint. The card names the JSON-RPC endpoint (protocol 1.0), text and
// files in and out, the agent's skills, bearer auth, no streaming or push.

import { StoreError } from "@hitmeup/store";
import { skills } from "@hitmeup/store/src/project/agents.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import type { Context } from "hono";
import { errorResponse, toApi } from "../errors.ts";
import type { AppState } from "../state.ts";
import { bearerOf, call } from "./auth.ts";
import { PROTOCOL_VERSION } from "./codec.ts";

/** The server's version, as the card names it (the package's). */
const SERVER_VERSION = "0.1.0";

/** The card of `agent` for the call's peer, as the a2a-lf codec writes an AgentCard. */
function card(
  st: AppState,
  projectId: string,
  agent: string,
  me: { name: string; about: string | null },
  list: string[],
) {
  const modes = ["text/plain", "*/*"];
  return {
    name: me.name,
    description: me.about ?? "",
    version: SERVER_VERSION,
    supportedInterfaces: [
      {
        url: `${st.config.public_url.replace(/\/+$/, "")}/a2a/${projectId}/${agent}`,
        protocolBinding: "JSONRPC",
        protocolVersion: PROTOCOL_VERSION,
      },
    ],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: modes,
    defaultOutputModes: modes,
    skills: list.map((s) => ({ id: s, name: s, description: `${me.name} can ${s}`, tags: [s] })),
    securitySchemes: {
      bearer: {
        httpAuthSecurityScheme: {
          scheme: "Bearer",
          description: "The credential this project issued to your peer",
        },
      },
    },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  };
}

/** `GET /a2a/{p}/{agent}/.well-known/agent-card.json`. */
export function getCard(c: Context, st: AppState): Response {
  try {
    const agent = c.req.param("agent") ?? "";
    const live = call(st, c.req.param("p") ?? "", agent, bearerOf(c.req.raw.headers));
    const me = principal(live.db, agent);
    if (me === null) throw new StoreError({ kind: "not_found" });
    return Response.json(card(st, live.project.id, agent, me, skills(live.db, agent)));
  } catch (e) {
    return errorResponse(toApi(e));
  }
}
