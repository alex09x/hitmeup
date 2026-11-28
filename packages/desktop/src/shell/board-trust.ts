/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Whether the board window trusts a server's certificate through the CA file
// the sign-in trusts besides the system's (Settings › Servers). Not a check of
// our own: a TLS connection of Node's (OpenSSL's full path validation, with
// its purposes, constraints and dates, and the host name check) to that
// server with the file's CA as its roots; the certificate Chromium was shown
// must be the one that connection was given. Only for the board's own server,
// and only where Chromium's own check refused it (board.ts).

import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { checkServerIdentity, connect, type PeerCertificate, type TLSSocket } from "node:tls";

/** How long the check may take. */
export const TRUST_TIMEOUT_MS = 10_000;

export type Probe = {
  /** The name the certificate must be for (a host name or an IP address). */
  hostname: string;
  port: number;
  /** Where to connect, when not `hostname` itself (tests). */
  address?: string;
};

/**
 * The certificates of CA file text `text`, as PEM, each one checked: at
 * least one, every one a certificate that parses. Else why not.
 */
export function caPem(text: string): string | Error {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) return new Error("it holds no certificate");
  // A certificate cut short (a BEGIN or an END without its other half) is not left out quietly.
  const count = (marker: string) => text.split(marker).length - 1;
  if (
    count("-----BEGIN CERTIFICATE-----") !== blocks.length ||
    count("-----END CERTIFICATE-----") !== blocks.length
  )
    return new Error("a certificate in it is cut short");
  for (const b of blocks) {
    try {
      new X509Certificate(b);
    } catch {
      return new Error("a certificate in it cannot be read");
    }
  }
  return `${blocks.join("\n")}\n`;
}

/** Whether the server at `p`, checked against roots `ca` (PEM), shows certificate `leafPem`. */
export function trustedByCa(
  p: Probe,
  ca: string,
  leafPem: string,
  /** Ends the check, not trusted (its window closed). */
  signal?: AbortSignal,
): Promise<boolean> {
  let want: string;
  try {
    want = new X509Certificate(leafPem).fingerprint256;
  } catch {
    return Promise.resolve(false);
  }
  // Its window closed already: no connection at all.
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((done) => {
    let sock: TLSSocket;
    try {
      sock = connect({
        host: p.address ?? p.hostname,
        port: p.port,
        ca,
        rejectUnauthorized: true,
        // The host name check is for the board's name, wherever the connection goes.
        ...(isIP(p.hostname) !== 0 ? {} : { servername: p.hostname }),
        // Node's own rules, for the board's name.
        checkServerIdentity: (_host: string, cert: PeerCertificate) =>
          checkServerIdentity(p.hostname, cert),
      });
    } catch {
      // A CA that is no certificate at all.
      done(false);
      return;
    }
    let settled = false;
    const abort = () => end(false);
    const end = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Nothing of this check is kept by the window's signal once it is over.
      signal?.removeEventListener("abort", abort);
      sock.destroy();
      done(ok);
    };
    const timer = setTimeout(() => end(false), TRUST_TIMEOUT_MS);
    signal?.addEventListener("abort", abort, { once: true });
    sock.once("secureConnect", () => {
      const got = sock.getPeerCertificate();
      end(
        sock.authorized &&
          got?.raw !== undefined &&
          new X509Certificate(got.raw).fingerprint256 === want,
      );
    });
    sock.once("error", () => end(false));
    // Closed before it was secured, with no error said: not trusted, now.
    sock.once("close", () => end(false));
  });
}
