/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The web board (Requests, Tickets, the Team) in a window of the app. The
// network process asks the server for a one-time link with the app's own
// sign-in (POST /v1/auth/web-link) and gives that sign-in's server and the
// CA its client read with it; the shell takes that answer off the network
// process's line (board-url.ts takeBoard), never from the page. The window
// opens only a link of that server, and stays on it: a navigation or a
// main-frame redirect anywhere else opens in the browser (a frame's is only
// stopped). A server trusted through the sign-in's CA is trusted through it
// in this window too, for that server only, on a session of the window's own
// (board-trust.ts): Chromium keeps its verdicts for the session's life, so
// that is the window's life, never longer. One board window, for one server
// and CA; asked for another, it is made anew. It closes with the app's main
// window; a link that does not load is said in it.

import { createHash, X509Certificate } from "node:crypto";
import { BrowserWindow, session, shell } from "electron";
import type { BoardLink } from "../protocol.ts";
import { caPem, trustedByCa } from "./board-trust.ts";
import { boardOrigin, onServer, sameEndpoint } from "./board-url.ts";

/** Chromium's code for a load given up for another (a newer link, a redirect held back). */
const ERR_ABORTED = -3;
/** A certificate verify proc's answers: trusted, refused, Chromium's own word. */
const TRUSTED = 0;
const REFUSED = -2;
const CHROMIUM = -3;

/** The board window, its server and CA, its newest link's number, and whether a redirect of that load was held back. */
let board: { win: BrowserWindow; key: string; load: number; held: boolean } | undefined;

/** A web page in the browser; a failure to start it is only noted (never the URL). */
function external(to: string): void {
  if (!/^https?:\/\//.test(to)) return;
  shell
    .openExternal(to)
    .catch(() => console.error("hitmeup board: the browser did not open a page"));
}

/** Off the board's server: not opened here; the main frame's page opens in the browser. */
function elsewhere(
  e: { preventDefault(): void },
  to: string,
  origin: string,
  mainFrame: boolean,
  redirect: boolean,
): void {
  if (onServer(to, origin)) return;
  e.preventDefault();
  // A frame's redirect (or one that does not say it is the main frame's) never opens a page by itself.
  if (!mainFrame) return;
  // A main-frame redirect held back aborts the link's own load on purpose: nothing to say for it.
  if (redirect && board !== undefined) board.held = true;
  external(to);
}

/** The CA a board trusts besides the system's: its PEM text and a name of its contents. */
type Ca = { pem: string; id: string };

/** Board windows made, for their sessions' names. */
let made = 0;

/**
 * The board window's own session for `origin` (in memory: not `persist:`);
 * with `ca`, it trusts the server through it. Each window has a new one:
 * the certificate verdicts Chromium keeps never outlive it.
 */
function sessionFor(origin: string, ca: Ca | undefined, closing: AbortSignal) {
  made += 1;
  const ses = session.fromPartition(
    `board:${made}:${origin}${ca === undefined ? "" : `:${ca.id}`}`,
  );
  // The board's page requests its own server only (its WebSocket too): never another site, nor
  // another port of the same host. Chromium asks the verify proc by host, whatever the port, so
  // this is what keeps the trust below, checked for the board's port, to that port's requests.
  ses.webRequest.onBeforeRequest((d, done) => done({ cancel: !sameEndpoint(d.url, origin) }));
  // The board asks nothing of the computer (camera, microphone, place, notifications): a page of
  // it that asks is refused, never granted by default.
  ses.setPermissionRequestHandler((_wc, _permission, answer) => answer(false));
  ses.setPermissionCheckHandler(() => false);
  if (ca === undefined) {
    ses.setCertificateVerifyProc(null);
    return ses;
  }
  const u = new URL(origin);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  // Checks on their way, by the certificate's fingerprint (an answer is never kept: every later
  // ask is checked anew, dates and all).
  const checking = new Map<string, Promise<boolean>>();
  ses.setCertificateVerifyProc((req, answer) => {
    // Another host, or anything but an issuer Chromium does not know (one it trusts, a revoked
    // certificate, a wrong name, a date): Chromium's own word. The CA only stands in for the roots.
    if (req.hostname !== host || req.verificationResult !== "net::ERR_CERT_AUTHORITY_INVALID")
      return answer(CHROMIUM);
    let fp: string;
    try {
      fp = new X509Certificate(req.certificate.data).fingerprint256;
    } catch {
      return answer(REFUSED);
    }
    if (closing.aborted) return answer(REFUSED);
    let check = checking.get(fp);
    if (check === undefined) {
      check = trustedByCa({ hostname: host, port }, ca.pem, req.certificate.data, closing).catch(
        () => false,
      );
      checking.set(fp, check);
      void check.finally(() => checking.delete(fp));
    }
    // A window closing trusts nothing more, whatever a check said.
    void check.then((ok) => answer(ok && !closing.aborted ? TRUSTED : REFUSED));
  });
  return ses;
}

function makeWindow(origin: string, ca: Ca | undefined): BrowserWindow {
  const closing = new AbortController();
  const ses = sessionFor(origin, ca, closing.signal);
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    title: "hitmeup board",
    backgroundColor: "#0E1014",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      session: ses,
    },
  });
  // Its session goes with it: no verifier, connection or page data of it is left behind.
  win.on("closed", () => {
    // Its checks still on their way end now (their connections closed).
    closing.abort();
    ses.webRequest.onBeforeRequest(null);
    ses.setCertificateVerifyProc(null);
    ses.closeAllConnections().catch(() => undefined);
    ses.clearStorageData().catch(() => undefined);
    ses.clearCache().catch(() => undefined);
  });
  // Nor a nearby device (Web Bluetooth picks one by itself unless told not to).
  win.webContents.on("select-bluetooth-device", (e, _devices, pick) => {
    e.preventDefault();
    pick("");
  });
  win.webContents.on("will-navigate", (e, to) => elsewhere(e, to, origin, true, false));
  // A redirect (the link's own to the board, or any later one) is held to the same server too.
  win.webContents.on("will-redirect", (e, to, _inPlace, mainFrame) =>
    elsewhere(e, to, origin, mainFrame === true, true),
  );
  win.webContents.setWindowOpenHandler(({ url: to }) => {
    external(to);
    return { action: "deny" };
  });
  win.on("closed", () => {
    if (board?.win === win) board = undefined;
  });
  return win;
}

/** What the window says when the link does not load (no URL: it carries a sign-in). */
const failedPage = (why: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(
    `<!doctype html><title>hitmeup board</title><body style="font:14px system-ui;color:#E7E9EE;background:#0E1014;padding:32px"><h1>The board did not open</h1><p>${why.replace(/[&<>"']/g, "")}</p><p>Open it again from the app.</p>`,
  )}`;

/** The sign-in's CA (the PEM its client read), checked, or why it cannot be used. */
function caOf(text: string | undefined): Ca | undefined | string {
  if (text === undefined) return undefined;
  const pem = caPem(text);
  if (pem instanceof Error) return pem.message;
  return { pem, id: createHash("sha256").update(pem).digest("hex").slice(0, 32) };
}

/**
 * Open the board at one-time link `link`, which the network process gave.
 * Undefined when it opens; else why not (a link of another server, a CA that
 * cannot be used: never the system's trust alone for a server trusted
 * through its CA).
 */
export function openBoard(link: BoardLink): string | undefined {
  const origin = boardOrigin(link);
  if (origin === undefined) return "The link is not for this sign-in's server.";
  const ca = caOf(link.ca);
  if (typeof ca === "string") return `The sign-in's CA file cannot be used: ${ca}`;
  const key = `${origin}\n${ca?.id ?? ""}`;
  // Another server or CA: its own window, so the first one's rules never let the new one go astray.
  // destroy(), not close(): a page cannot keep it open.
  if (board !== undefined && (board.win.isDestroyed() || board.key !== key)) {
    if (!board.win.isDestroyed()) board.win.destroy();
    board = undefined;
  }
  if (board === undefined) board = { win: makeWindow(origin, ca), key, load: 0, held: false };
  const b = board;
  const win = b.win;
  b.load += 1;
  b.held = false;
  const mine = b.load;
  // The header tells the server the link is opened by this app's board window, which signs in at
  // once; a link opened anywhere else asks first (server routes/web-link.ts).
  win
    .loadURL(link.url, { extraHeaders: "hmu-board-link: 1\n" })
    .catch((e: { errno?: number; code?: string }) => {
      // A newer link took the window: whatever became of this one, nothing to say over it.
      if (win.isDestroyed() || b.load !== mine) return;
      // Its redirect held back on purpose: nothing to say. Any other abort (an empty answer, say)
      // is a failure like the rest.
      if (e.errno === ERR_ABORTED && b.held) return;
      win
        .loadURL(failedPage(`Could not reach the server (${e.code ?? "error"}).`))
        .catch(() => console.error("hitmeup board: the failure page did not open"));
    });
  win.show();
  win.focus();
  return undefined;
}

/** The app's main window closed: the board goes with it (destroy(): a page cannot keep it open). */
export function closeBoard(): void {
  if (board !== undefined && !board.win.isDestroyed()) board.win.destroy();
  board = undefined;
}
