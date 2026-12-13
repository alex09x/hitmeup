/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Router assembly (hitmeup-server app.rs): API v1 behind its gate, the
// federation and A2A endpoints and the pages, on Hono. Every error leaves as
// the API's JSON error body.

import { type Context, Hono } from "hono";
import { getCard } from "./a2a/card.ts";
import { getFile } from "./a2a/files.ts";
import * as a2aRpc from "./a2a/rpc.ts";
import { speaksVersion, versionRefused } from "./auth.ts";
import { errorResponse, toApi } from "./errors.ts";
import * as a2aAdmin from "./routes/a2a-admin.ts";
import * as a2aRemotes from "./routes/a2a-remotes.ts";
import * as agentAuth from "./routes/agent-auth.ts";
import * as agentRuntime from "./routes/agent-runtime.ts";
import * as agentSessions from "./routes/agent-sessions.ts";
import * as agents from "./routes/agents.ts";
import * as blobs from "./routes/blobs.ts";
import * as changes from "./routes/changes.ts";
import * as chatList from "./routes/chat-list.ts";
import * as collections from "./routes/collections.ts";
import * as device from "./routes/device.ts";
import { devicePage } from "./routes/device-page.ts";
import * as fed from "./routes/fed.ts";
import * as fedAsk from "./routes/fed-ask.ts";
import * as fedDelegate from "./routes/fed-delegate.ts";
import * as fedDm from "./routes/fed-dm.ts";
import * as fedGroups from "./routes/fed-groups.ts";
import * as fedPropose from "./routes/fed-propose.ts";
import * as groupMembers from "./routes/group-members.ts";
import * as groups from "./routes/groups.ts";
import * as inbox from "./routes/inbox.ts";
import * as inviteSignup from "./routes/invite-signup.ts";
import * as linkSeats from "./routes/link-seats.ts";
import * as links from "./routes/links.ts";
import * as login from "./routes/login.ts";
import * as me from "./routes/me.ts";
import * as membership from "./routes/membership.ts";
import * as messages from "./routes/messages.ts";
import * as ownerSeat from "./routes/owner-seat.ts";
import * as pages from "./routes/pages.ts";
import * as passkeys from "./routes/passkeys.ts";
import * as projects from "./routes/projects.ts";
import * as reading from "./routes/reading.ts";
import * as recovery from "./routes/recovery.ts";
import * as retention from "./routes/retention.ts";
import * as settings from "./routes/settings.ts";
import * as setup from "./routes/setup.ts";
import * as stream from "./routes/stream.ts";
import * as style from "./routes/style.ts";
import * as webLink from "./routes/web-link.ts";
import * as webhooks from "./routes/webhooks.ts";
import * as workWeb from "./routes/work-web.ts";
import { renewSession } from "./session-renew.ts";
import type { AppState } from "./state.ts";
import { WEB_VERSION_HEADER, webVersion } from "./web-version.ts";
import { workRoutes } from "./work/routes.ts";
import { workerRoutes } from "./worker/routes.ts";

/** The variables a handler finds on its context. */
export interface Env {
  Variables: { state: AppState };
}

type Handler = (c: Context, st: AppState) => Response | Promise<Response>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The routes of API v1, under `/v1`. */
function v1Routes(on: (method: Method, path: string, h: Handler) => void): void {
  on("POST", "/setup/:token/passkey/begin", setup.begin);
  on("POST", "/setup/:token/passkey/finish", setup.finish);
  on("POST", "/auth/passkey/begin", login.begin);
  on("POST", "/auth/passkey/finish", login.finish);
  on("POST", "/auth/logout", login.logout);
  on("POST", "/auth/recovery", recovery.recover);
  on("POST", "/auth/web-link", webLink.issue);
  on("POST", "/auth/device", device.start);
  on("POST", "/auth/device/token", device.token);
  on("POST", "/auth/device/decision", device.decision);
  on("GET", "/me", me.me);
  on("GET", "/me/devices", me.devices);
  on("DELETE", "/me/devices/:id", me.revoke);
  on("GET", "/me/passkeys", passkeys.list);
  on("POST", "/me/passkeys/begin", recovery.begin);
  on("POST", "/me/passkeys/finish", recovery.finish);
  on("DELETE", "/me/passkeys/:id", passkeys.remove);
  on("POST", "/me/recovery-codes", passkeys.newCodes);
  on("POST", "/invites/:token/passkey/begin", inviteSignup.begin);
  on("POST", "/invites/:token/passkey/finish", inviteSignup.finish);
  on("POST", "/projects", projects.create);
  on("GET", "/projects", projects.list);
  on("GET", "/projects/:p", projects.get);
  on("GET", "/projects/:p/members", projects.members);
  on("PATCH", "/projects/:p/members/:id", projects.patchMember);
  on("DELETE", "/projects/:p/members/:id", membership.remove);
  on("POST", "/projects/:p/invites", membership.invite);
  on("POST", "/invites/:token/accept", membership.accept);
  on("POST", "/projects/:p/groups", groups.create);
  on("GET", "/projects/:p/groups", groups.list);
  on("GET", "/projects/:p/groups/:g", groups.get);
  on("PUT", "/projects/:p/groups/:g/members/:id", groupMembers.putMember);
  on("DELETE", "/projects/:p/groups/:g/members/:id", groupMembers.removeMember);
  on("POST", "/projects/:p/groups/:g/owner-seat", ownerSeat.giveSeat);
  on("PUT", "/projects/:p/blobs/:sha", blobs.upload);
  on("GET", "/projects/:p/blobs/:sha", blobs.download);
  on("GET", "/projects/:p/retention", retention.project);
  on("PUT", "/projects/:p/retention", retention.setProject);
  on("GET", "/projects/:p/chats/:chat/retention", retention.chat);
  on("PUT", "/projects/:p/chats/:chat/retention", retention.setChat);
  on("GET", "/settings", settings.globals);
  on("PUT", "/settings/:key", settings.setGlobal);
  on("DELETE", "/settings/:key", settings.resetGlobal);
  on("GET", "/projects/:p/settings", settings.project);
  on("POST", "/projects/:p/pause", settings.pauseProject);
  on("POST", "/projects/:p/resume", settings.resumeProject);
  on("PUT", "/projects/:p/settings/:key", settings.setProject);
  on("DELETE", "/projects/:p/settings/:key", settings.resetProject);
  on("POST", "/projects/:p/links/invites", links.invite);
  on("POST", "/projects/:p/links", links.accept);
  on("GET", "/projects/:p/links", links.listLinks);
  on("DELETE", "/projects/:p/links/:peer", links.revoke);
  on("POST", "/projects/:p/links/:peer/seats", linkSeats.delegate);
  on("GET", "/projects/:p/links/:peer/seats/:g", linkSeats.waiting);
  on("POST", "/projects/:p/links/:peer/seats/:g/approve", linkSeats.approve);
  on("POST", "/projects/:p/a2a-remotes", a2aRemotes.create);
  on("GET", "/projects/:p/a2a-remotes", a2aRemotes.list);
  on("DELETE", "/projects/:p/a2a-remotes/:remote", a2aRemotes.revoke);
  on("POST", "/projects/:p/a2a-peers", a2aAdmin.create);
  on("GET", "/projects/:p/a2a-peers", a2aAdmin.list);
  on("DELETE", "/projects/:p/a2a-peers/:peer", a2aAdmin.revoke);
  on("PUT", "/projects/:p/agents/:a/a2a/:peer", a2aAdmin.expose);
  on("DELETE", "/projects/:p/agents/:a/a2a/:peer", a2aAdmin.unexpose);
  on("POST", "/projects/:p/webhooks", webhooks.create);
  on("GET", "/projects/:p/webhooks", webhooks.list);
  on("DELETE", "/projects/:p/webhooks/:id", webhooks.remove);
  on("POST", "/projects/:p/webhooks/:id/resume", webhooks.resume);
  on("GET", "/projects/:p/style", style.get);
  on("PUT", "/projects/:p/style", style.set);
  on("POST", "/projects/:p/messages", messages.send);
  on("GET", "/projects/:p/messages/:id", reading.get);
  on("PATCH", "/projects/:p/messages/:id", changes.edit);
  on("DELETE", "/projects/:p/messages/:id", changes.remove);
  on("PUT", "/projects/:p/messages/:id/pin", changes.pin);
  on("DELETE", "/projects/:p/messages/:id/pin", changes.unpin);
  on("GET", "/projects/:p/messages/:id/trace", changes.trace);
  on("GET", "/projects/:p/chats/:chat/pins", changes.pins);
  on("GET", "/projects/:p/threads/:id", reading.thread);
  on("GET", "/projects/:p/chats", chatList.list);
  on("GET", "/projects/:p/collections/:id", collections.get);
  on("GET", "/projects/:p/proposals/:id", collections.getProposal);
  on("GET", "/projects/:p/chats/:chat/messages", reading.chatMessages);
  on("POST", "/projects/:p/deliveries/:msg/read", inbox.read);
  on("POST", "/projects/:p/deliveries/:msg/ack", inbox.ack);
  on("POST", "/projects/:p/deliveries/:msg/take", inbox.take);
  on("GET", "/inbox", inbox.inbox);
  on("GET", "/stream", stream.stream);
  on("POST", "/projects/:p/agents", agents.create);
  on("GET", "/projects/:p/agents/:a", agents.get);
  on("PATCH", "/projects/:p/agents/:a", agents.patch);
  on("POST", "/projects/:p/agents/:a/enrollment-codes", agents.enrollmentCode);
  on("GET", "/projects/:p/agents/:a/devices", agents.devices);
  on("DELETE", "/projects/:p/agents/:a/devices/:d", agents.revokeDevice);
  on("PUT", "/projects/:p/agents/:a/runtime", agentRuntime.put);
  on("POST", "/projects/:p/agents/:a/pause", agents.pause);
  on("POST", "/projects/:p/agents/:a/resume", agents.resume);
  on("POST", "/projects/:p/agents/:a/service-tokens", agents.serviceToken);
  on("POST", "/enroll/challenge", agentAuth.enrollChallenge);
  on("POST", "/enroll", agentAuth.enroll);
  on("POST", "/agent-auth/challenge", agentSessions.challenge);
  on("POST", "/agent-auth/session", agentSessions.session);
  on("POST", "/agent-auth/renew", agentSessions.renew);
  on("DELETE", "/agent-auth/session", agentSessions.close);
  workRoutes(on);
  workerRoutes(on);
}

/**
 * API v1 behind its gate (routes/work_web.rs api): a known route needs
 * `Hmu-Version: 1`; every answer, a refusal or an unknown path's plain 404
 * too, names the version of the web files.
 */
function api(state: AppState): Hono<Env> {
  const v1 = new Hono<Env>();
  v1.use(async (c, next) => {
    const web = webVersion(state.config.web_assets);
    await next();
    c.res.headers.set(WEB_VERSION_HEADER, web);
  });
  v1Routes((method, path, h) =>
    v1.on(method, path, (c) => {
      if (!speaksVersion(c.req.raw.headers)) throw versionRefused();
      return h(c, state);
    }),
  );
  v1.notFound(() => new Response(null, { status: 404 }));
  return v1;
}

/** The full HTTP router over `state`. */
export function router(state: AppState): Hono<Env> {
  const app = new Hono<Env>();
  app.use(async (c, next) => {
    c.set("state", state);
    await next();
    // The request is answered already: a renewal that fails must not undo it.
    try {
      renewSession(c, state);
    } catch (e) {
      console.warn("browser session renewal failed:", e);
    }
  });
  app.route("/v1", api(state));
  // Server to server: signed, no user tokens, no version header.
  app.post("/fed/v1/:p/links/accept", (c) => fed.acceptLink(c, state));
  app.post("/fed/v1/:p/links/revoke", (c) => fed.revokeLinkFed(c, state));
  app.post("/fed/v1/:p/delegations", (c) => fedDelegate.receive(c, state));
  app.post("/fed/v1/:p/asks", (c) => fedAsk.receive(c, state));
  app.post("/fed/v1/:p/groups/:g/since", (c) => fedGroups.since(c, state));
  app.post("/fed/v1/:p/groups/:g/seats", (c) => fedGroups.seats(c, state));
  app.post("/fed/v1/:p/groups/:g/fence", (c) => fedGroups.fence(c, state));
  app.post("/fed/v1/:p/groups/:g/propose", (c) => fedPropose.propose(c, state));
  // The A2A gateway: peers' credentials, no version header.
  app.post("/a2a/:p/:agent", (c) => a2aRpc.rpc(c, state));
  app.get("/a2a/:p/:agent/.well-known/agent-card.json", (c) => getCard(c, state));
  app.get("/a2a/:p/:agent/files/:message/:sha", (c) => getFile(c, state));
  app.post("/fed/v1/:p/dms/resolve", (c) => fedDm.resolve(c, state));
  app.post("/fed/v1/:p/dms/:t/deliver", (c) => fedDm.deliver(c, state));
  app.post("/fed/v1/:p/dms/:t/submit", (c) => fedDm.submit(c, state));
  app.get("/", (c) => pages.home(c, state));
  app.get("/setup/:token", (c) => pages.setup(c, state));
  app.get("/invite/:token", (c) => pages.invite(c, state));
  app.get("/login", (c) => pages.login(c, state));
  app.get("/login/link", (c) => webLink.redeem(c, state));
  app.post("/login/link", (c) => webLink.confirm(c, state));
  app.get("/recover", (c) => pages.recover(c, state));
  app.get("/device", (c) => devicePage(c, state));
  app.get("/assets/auth.js", () => pages.authJs());
  app.get("/app", (c) => workWeb.shell(c, state));
  app.get("/app/", (c) => workWeb.shell(c, state));
  app.get("/app/*", (c) => workWeb.shell(c, state));
  app.get("/assets/work/:file", (c) => workWeb.asset(c, state));
  app.get("/healthz", (c) => c.text("ok"));
  app.onError((e) => errorResponse(toApi(e)));
  // As axum answers a route it does not have: 404 with no body.
  app.notFound(() => new Response(null, { status: 404 }));
  return app;
}
