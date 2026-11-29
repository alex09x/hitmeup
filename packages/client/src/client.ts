/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The HTTP client (crates/hitmeup-client/src/client.rs): the version header,
// the bearer token and error decoding. The token goes only to the server's
// own origin: an HTTPS origin, or plain HTTP on loopback; a path that would
// lead elsewhere is refused before a byte goes out, and a redirect is never
// followed.

import { STATUS_CODES } from "node:http";
import { rootCertificates } from "node:tls";
import { parseOrigin } from "@hitmeup/proto";
import type { z } from "zod";
import { readCa } from "./ca.ts";
import { ClientError, Envelope } from "./error.ts";
import { type Device, Devices, Me, segment } from "./types.ts";

export interface ClientOptions {
  /** An extra root CA (PEM), e.g. the server's internal CA. */
  caFile?: string;
  /** Client software string; defaults to `hitmeup-client/<version>`. */
  clientName?: string;
}

export interface CallOptions<T> {
  /** Sent as JSON. */
  body?: unknown;
  idempotencyKey?: string;
  /** Checks and types the reply; without it the reply is `unknown`. */
  schema?: z.ZodType<T>;
  /** How long it may take (ms); the client's own limit when not given. */
  timeoutMs?: number;
}

/** The extra root CA: its path and the bytes checked when the client was made. */
export interface Ca {
  path: string;
  pem: Uint8Array;
}

const VERSION = "0.1.0";
const TIMEOUT_MS = 30_000;
const decoder = new TextDecoder();

/** A transport failure with its whole cause chain (TLS, DNS, connect). */
function transport(e: unknown): ClientError {
  const parts: string[] = [];
  for (let c: unknown = e; c instanceof Error && parts.length < 8; c = c.cause) {
    parts.push(c.message);
  }
  return ClientError.transport(parts.join(": ") || String(e));
}

const statusLine = (r: Response) => `${r.status} ${STATUS_CODES[r.status] ?? r.statusText}`.trim();

/** The server's error of a non-2xx reply, or a protocol error without one. */
export function failure(r: Response, bytes: Uint8Array): ClientError {
  try {
    const env = Envelope.parse(JSON.parse(decoder.decode(bytes)));
    return ClientError.fromServer({ ...env.error, status: r.status });
  } catch {
    return ClientError.protocol(`HTTP ${statusLine(r)} without an error body`);
  }
}

function json(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch (e) {
    throw ClientError.protocol((e as Error).message);
  }
}

/** A hitmeup API client for one server. */
export class Client {
  /** The server origin. */
  readonly server: string;
  /** The client software string sent to the server. */
  readonly clientName: string;
  readonly ca: Ca | undefined;
  readonly #token: string | undefined;

  /**
   * A client for `server`: an HTTPS origin, or plain HTTP on loopback only
   * (the rule hmud applies to its public_url), so a bearer token never
   * travels in clear text over the network.
   */
  constructor(
    server: string,
    opts: ClientOptions = {},
    /** For withToken: the token, and the CA bytes already checked. */
    from?: { token: string; ca: Ca | undefined },
  ) {
    try {
      this.server = parseOrigin(server);
    } catch (e) {
      throw ClientError.config((e as Error).message);
    }
    this.clientName = opts.clientName ?? `hitmeup-client/${VERSION}`;
    const file = opts.caFile;
    // A token-bound copy keeps the bytes already checked; else the file is read once.
    if (from) this.ca = from.ca;
    else this.ca = file === undefined ? undefined : { path: file, pem: readCa(file) };
    this.#token = from?.token;
  }

  /** The same client, sending `token` as the bearer token; the CA file is not read again. */
  withToken(token: string): Client {
    return new Client(this.server, { clientName: this.clientName }, { token, ca: this.ca });
  }

  /** The bearer token, if any. */
  get token(): string | undefined {
    return this.#token;
  }

  /** The URL of the origin-relative `path` on this server; nothing else. */
  url(path: string): URL {
    const bad = () => ClientError.config(`${JSON.stringify(path)} is not a path on ${this.server}`);
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) throw bad();
    let url: URL;
    try {
      url = new URL(`${this.server}${path}`);
    } catch {
      throw bad();
    }
    const base = new URL(this.server);
    const same =
      url.protocol === base.protocol &&
      url.host === base.host &&
      url.username === "" &&
      url.password === "";
    if (!same) throw bad();
    return url;
  }

  /** Send one request; a transport failure becomes a ClientError. */
  async request(
    method: string,
    path: string,
    body?: BodyInit,
    headers: Record<string, string> = {},
    timeoutMs = TIMEOUT_MS,
  ): Promise<Response> {
    const h: Record<string, string> = {
      "Hmu-Version": "1",
      "User-Agent": this.clientName,
      ...headers,
    };
    if (this.#token !== undefined) h.Authorization = `Bearer ${this.#token}`;
    const init: RequestInit & { tls?: { ca: string[] } } = {
      method,
      headers: h,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) init.body = body;
    // The extra CA joins the system roots, as reqwest adds it.
    if (this.ca) init.tls = { ca: [...rootCertificates, decoder.decode(this.ca.pem)] };
    const url = this.url(path);
    try {
      return await fetch(url, init);
    } catch (e) {
      throw transport(e);
    }
  }

  /** Send and decode; a non-2xx reply throws its server error; an empty reply is undefined. */
  async call<T = unknown>(
    method: string,
    path: string,
    o: CallOptions<T> = {},
  ): Promise<T | undefined> {
    const headers: Record<string, string> = {};
    if (o.body !== undefined) headers["Content-Type"] = "application/json";
    if (o.idempotencyKey !== undefined) headers["Idempotency-Key"] = o.idempotencyKey;
    const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
    const r = await this.request(method, path, payload, headers, o.timeoutMs);
    const bytes = await read(r);
    if (!r.ok) throw failure(r, bytes);
    if (r.status === 204 || bytes.length === 0) return undefined;
    const v = json(bytes);
    if (!o.schema) return v as T;
    const parsed = o.schema.safeParse(v);
    if (!parsed.success) throw ClientError.protocol(parsed.error.message);
    return parsed.data;
  }

  /** `call` of a GET that needs a reply. */
  async get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const v = await this.call("GET", path, { schema });
    if (v === undefined) throw ClientError.protocol(`empty reply to GET ${path}`);
    return v;
  }

  /** Send raw bytes with their type, or nothing; the raw reply bytes on success. */
  async callBytes(
    method: string,
    path: string,
    body?: { bytes: Uint8Array; mime: string },
  ): Promise<Uint8Array> {
    const headers: Record<string, string> = body ? { "Content-Type": body.mime } : {};
    // A copy typed as an ArrayBuffer view, which BodyInit takes.
    const r = await this.request(method, path, body?.bytes.slice(), headers);
    const bytes = await read(r);
    if (!r.ok) throw failure(r, bytes);
    return bytes;
  }

  /** Upload a file's content to `project` (`PUT …/blobs/{sha256}`). */
  async uploadBlob(project: string, sha256: string, bytes: Uint8Array, mime: string) {
    return json(await this.callBytes("PUT", blobPath(project, sha256), { bytes, mime }));
  }

  /** Download a file's content, at most `max` bytes: more is refused while it arrives. */
  async downloadBlob(project: string, sha256: string, max: number): Promise<Uint8Array> {
    const r = await this.request("GET", blobPath(project, sha256));
    if (!r.ok) throw failure(r, await read(r));
    return read(r, max);
  }

  /** `GET /v1/me`. */
  me(): Promise<Me> {
    return this.get("/v1/me", Me);
  }

  /** `GET /v1/me/devices`: active devices, oldest first. */
  async devices(): Promise<Device[]> {
    return (await this.get("/v1/me/devices", Devices)).items;
  }

  /** `DELETE /v1/me/devices/{id}`. */
  async revokeDevice(id: string): Promise<void> {
    await this.call("DELETE", `/v1/me/devices/${segment(id)}`);
  }
}

export const blobPath = (project: string, sha256: string) =>
  `/v1/projects/${segment(project)}/blobs/${segment(sha256)}`;

/** The body of `r`, refused once it passes `max` bytes. */
export async function read(r: Response, max = Number.POSITIVE_INFINITY): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of r.body ?? []) {
      size += chunk.length;
      // Leaving the loop cancels the rest of the stream.
      if (size > max) break;
      chunks.push(chunk);
    }
  } catch (e) {
    throw transport(e);
  }
  if (size > max) throw ClientError.protocol(`the file is larger than ${max} bytes`);
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
