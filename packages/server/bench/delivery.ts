/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The delivery benchmark (hitmeup-server benches/delivery.rs): a real server
// on loopback (HTTP and WebSocket, SQLite in a temp folder), measured from
// the client side.
//
// - send: one person posts to a group of 10 people and 40 services; the
//   latency of each send, messages and deliveries per second;
// - send, 10 senders: the same, ten people at once;
// - notice: 40 services stream their inbox; each message wakes all of them
//   (`#ops:agents`); the time from the send to each notice;
// - inbox: one page of 50 from an inbox of 1000+ items.
//
// `bun packages/server/bench/delivery.ts` (sizes: HMU_BENCH_SCALE, default 1).
// It exits 1 when a notice is missing or doubled.

import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { manualClock } from "../src/clock.ts";
import { startTestHmud } from "../src/testing.ts";
import { type Arrival, join, percentiles } from "./report.ts";

type Json = Record<string, unknown>;

const PEOPLE = 10;
const SERVICES = 40;
const scale = Number(process.env.HMU_BENCH_SCALE ?? 1) || 1;

const srv = startTestHmud({ clock: manualClock() });
Object.assign(srv.state.msgLimits, {
  fanout: 10_000,
  inboxWake: 1_000_000,
  agentMessagesPer10m: 1_000_000,
});

async function call(method: string, path: string, token: string, body?: unknown): Promise<Json> {
  const r = await fetch(`${srv.url}${path}`, {
    method,
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const v = (await r.json().catch(() => null)) as Json;
  if (!r.ok) throw new Error(`${path}: ${r.status} ${JSON.stringify(v)}`);
  return v;
}
const post = (path: string, token: string, body: unknown) => call("POST", path, token, body);

/** A CLI token for a new account (the device flow, approved without a browser). */
async function person(name: string): Promise<string> {
  const acc = srv.createAccount(name);
  const start = (await (
    await fetch(`${srv.url}/v1/auth/device`, {
      method: "POST",
      headers: { "Hmu-Version": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ client: "bench", device_name: "bench" }),
    })
  ).json()) as Json;
  srv.approve(String(start.user_code), acc.id);
  const t = (await (
    await fetch(`${srv.url}/v1/auth/device/token`, {
      method: "POST",
      headers: { "Hmu-Version": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: start.device_code }),
    })
  ).json()) as Json;
  return String(t.token);
}

/** An inbox stream of `token`, subscribed: its socket. */
function stream(token: string): Promise<WebSocket> {
  return new Promise((ok, fail) => {
    const ws = new WebSocket(`${srv.url.replace(/^http/, "ws")}/v1/stream`, {
      headers: { Authorization: `Bearer ${token}`, "Hmu-Version": "1" },
    } as unknown as string[]);
    const timer = setTimeout(() => fail(new Error("no subscription ack in 10 s")), 10_000);
    ws.onopen = () => ws.send(JSON.stringify({ subscribe: ["inbox"] }));
    ws.onerror = () => fail(new Error("stream failed"));
    const onAck = (e: MessageEvent) => {
      const v = JSON.parse(String(e.data)) as Json;
      if (v.type === "subscribed") {
        clearTimeout(timer);
        ws.removeEventListener("message", onAck);
        ok(ws);
      } else if (v.type === "error") fail(new Error(`subscription refused: ${JSON.stringify(v)}`));
    };
    ws.addEventListener("message", onAck);
  });
}

async function main(): Promise<number> {
  // A project: 10 people and 40 services (owned by its owner) in #ops.
  const t0 = performance.now();
  const people: string[] = [];
  for (let i = 0; i < PEOPLE; i++) people.push(await person(`p${i}`));
  const owner = people[0] as string;
  const pid = String((await post("/v1/projects", owner, { name: "bench" })).id);
  for (let i = 1; i < PEOPLE; i++) {
    const acc = accountByUsername(srv.db, `p${i}`);
    if (acc !== null) srv.addProjectMember(pid, acc, "member");
  }
  const members = Array.from({ length: PEOPLE - 1 }, (_, i) => `@p${i + 1}`);
  await post("/v1/projects/bench/groups", owner, { name: "ops", members });
  const services: string[] = [];
  for (let i = 0; i < SERVICES; i++) {
    const name = `svc${i}`;
    await post("/v1/projects/bench/agents", owner, { name, kind: "service" });
    await call("PUT", `/v1/projects/bench/groups/ops/members/${name}`, owner, { role: "member" });
    const t = await post(`/v1/projects/bench/agents/${name}/service-tokens`, owner, {
      scope: ["read:#ops", "post:#ops", "read:dm"],
    });
    services.push(String(t.token));
  }
  console.log(
    `hitmeup delivery benchmark (scale ${scale}): ${PEOPLE} people, ${SERVICES} services, setup ${((performance.now() - t0) / 1000).toFixed(1)} s`,
  );
  const audience = PEOPLE - 1 + SERVICES;

  // 1. One sender.
  const n = 500 * scale;
  let lat: number[] = [];
  let t = performance.now();
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    await post("/v1/projects/bench/messages", owner, { chat: "#ops", body: `status ${i}` });
    lat.push(performance.now() - s);
  }
  let secs = (performance.now() - t) / 1000;
  console.log(`send (1 sender, ${audience} recipients each)   ${percentiles(lat)}`);
  console.log(
    `    ${(n / secs).toFixed(0)} msgs/s, ${((n * audience) / secs).toFixed(0)} deliveries/s`,
  );

  // 2. Ten senders at once.
  const per = 100 * scale;
  t = performance.now();
  const all = await Promise.all(
    people.map(async (tok) => {
      const v: number[] = [];
      for (let i = 0; i < per; i++) {
        const s = performance.now();
        await post("/v1/projects/bench/messages", tok, { chat: "#ops", body: `c ${i}` });
        v.push(performance.now() - s);
      }
      return v;
    }),
  );
  secs = (performance.now() - t) / 1000;
  const total = per * PEOPLE;
  console.log(`send (${PEOPLE} senders at once)              ${percentiles(all.flat())}`);
  console.log(
    `    ${(total / secs).toFixed(0)} msgs/s, ${((total * audience) / secs).toFixed(0)} deliveries/s`,
  );

  // 3. Send → notice on 40 live streams. Arrivals are recorded as they come
  // and joined to the sends afterwards (a notice can beat its 201); the phase
  // has one deadline, and anything missing fails the run.
  const sentAt = new Map<string, number>();
  const arrivals: Arrival[] = [];
  const m = 100 * scale;
  const sockets: WebSocket[] = [];
  const phase = (async () => {
    const readers: Promise<void>[] = [];
    for (const [reader, tok] of services.entries()) {
      const ws = await stream(tok);
      sockets.push(ws);
      readers.push(
        new Promise((done) => {
          const unique = new Set<string>();
          ws.addEventListener("message", (e) => {
            const v = JSON.parse(String(e.data)) as Json;
            if (v.type === "error") {
              console.error(`reader ${reader}: error frame ${JSON.stringify(v)}`);
              done();
            }
            if (v.type !== "notice") return;
            const id = String((v.data as Json | undefined)?.message_id ?? "");
            unique.add(id);
            arrivals.push({ reader, message: id, at: performance.now() });
            if (unique.size >= m) done();
          });
          ws.addEventListener("close", () => done());
        }),
      );
    }
    for (let i = 0; i < m; i++) {
      const s = performance.now();
      const v = await post("/v1/projects/bench/messages", owner, {
        chat: "#ops",
        notify: "#ops:agents",
        body: `deploy ${i}`,
      });
      sentAt.set(String((v.message as Json).id), s);
    }
    await Promise.all(readers);
  })();
  const timedOut = await Promise.race([
    phase.then(() => false),
    Bun.sleep(120_000).then(() => true),
  ]);
  for (const ws of sockets) ws.close();
  const report = join(sentAt, arrivals, SERVICES);
  console.log(`notice (send → ${SERVICES} streams)               ${percentiles(report.latencies)}`);
  console.log(
    `    ${report.latencies.length} of ${m * SERVICES} notices arrived (${report.duplicates} duplicates, ${report.unknown} unknown)`,
  );
  if (timedOut || report.missing > 0 || report.duplicates > 0) {
    console.error(
      `delivery broke: ${report.missing} missing, ${report.duplicates} duplicate notices${timedOut ? "; the phase deadline was reached" : ""}`,
    );
    return 1;
  }

  // 4. An inbox page.
  const svc = services[0] as string;
  lat = [];
  for (let i = 0; i < 100; i++) {
    const s = performance.now();
    await call("GET", "/v1/inbox?state=all&limit=50", svc);
    lat.push(performance.now() - s);
  }
  console.log(`inbox page of 50 (of ${n + total + m}+ items)              ${percentiles(lat)}`);
  return 0;
}

let code = 1;
try {
  code = await main();
} finally {
  await srv.stop();
}
process.exit(code);
