/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Runs `hmu` in-process against a real hmud on a loopback port
// (crates/hmu/tests/harness/mod.rs). A fixture browser session decides the
// device code as soon as the CLI starts waiting. The server's clock is a
// manual one that each `hmu` sleep moves.

import { afterAll, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ManualClock, manualClock } from "@hitmeup/server/src/clock.ts";
import { type BrowserLogin, startTestHmud, type TestHmud } from "@hitmeup/server/src/testing.ts";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { setGlobalSetting } from "@hitmeup/store/src/server/settings.ts";
import { type Env, run } from "../src/index.ts";

/** Text written so far; `take` returns it and clears it. */
export class Buf {
  text = "";
  push(s: string) {
    this.text += s;
  }
  take(): string {
    const t = this.text;
    this.text = "";
    return t;
  }
}

// Process tests run real commands and servers: more than the default 5 s.
// (Bun runs this module once, for the first file that imports it; each
// process test file sets its own timeout too.)
setDefaultTimeout(60_000);

type Vars = Record<string, string>;

/** One server, one config dir, one approving browser. */
export class Harness {
  readonly out = new Buf();
  readonly err = new Buf();
  vars: Vars = {};
  decision: "approve" | "deny" = "approve";
  /** What `hmu` asks at the terminal is answered by this, if set. */
  answer: (question: string) => string | undefined = () => undefined;

  private constructor(
    public srv: TestHmud,
    readonly dir: string,
    public browser: BrowserLogin,
    readonly clock: ManualClock,
  ) {}

  /**
   * A fresh server with account `alex` and a browser session that approves.
   * Test servers reach each other on the loopback (links).
   */
  static async start(clock: ManualClock = manualClock()): Promise<Harness> {
    const dir = mkdtempSync(join(tmpdir(), "hmu-e2e-"));
    const srv = startTestHmud({ dataDir: join(dir, "server"), clock });
    const acc = srv.createAccount("alex");
    const h = new Harness(srv, dir, srv.browserLogin(acc.id), clock);
    // The tests of the Runner's checks expect every check to run, as before the setting.
    h.testScope("full");
    // Called in a test, it runs when that test ends: in every file, not only
    // the first to import this module (as a module-level afterAll would).
    afterAll(() => h.close());
    return h;
  }

  /** The server-wide default of the Ticket test scope, set by the owner `alex`. */
  testScope(scope: "affected" | "full"): void {
    const alex = accountByUsername(this.srv.db, "alex");
    if (alex === null) throw new Error("no account alex");
    setGlobalSetting(this.srv.db, "ticket_test_scope", scope, alex.id, this.clock.nowMs());
  }

  /** Stop this server and start another on the same data (a new port). */
  async restart(): Promise<void> {
    const egressAllow = [...this.srv.state.config.egress_allow];
    await this.srv.stop();
    this.srv = startTestHmud({ dataDir: join(this.dir, "server"), clock: this.clock, egressAllow });
    const alex = accountByUsername(this.srv.db, "alex");
    if (alex !== null) this.browser = this.srv.browserLogin(alex.id);
  }

  async close(): Promise<void> {
    await this.srv.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** The CLI's config dir. */
  configDir(): string {
    return join(this.dir, "hmu");
  }

  /** `hmu args…` with these variables and config dir; its exit status. */
  run(args: string[], vars: Vars = this.vars, configDir = this.configDir()): Promise<number> {
    return run(args, this.env(vars, configDir));
  }

  /** `hmu args…` whose sleeps take real time (at most 200 ms each) and leave the clock alone. */
  runRealTime(args: string[], vars: Vars = this.vars): Promise<number> {
    const env = this.env(vars, this.configDir());
    env.sleep = (ms) => Bun.sleep(Math.min(ms, 200));
    return run(args, env);
  }

  /** The Env `run` uses: output to `out` / `err`, the browser decides device codes. */
  env(vars: Vars = this.vars, configDir = this.configDir()): Env {
    let opened: string | undefined;
    return {
      configDir,
      out: (s) => this.out.push(s),
      err: (s) => this.err.push(s),
      write: (b) => this.out.push(new TextDecoder().decode(b)),
      var: (k) => vars[k],
      openUrl: (u) => {
        opened = u;
        return true;
      },
      sleep: async (ms) => {
        this.clock.advance(ms);
        // A little real time too, so retry loops don't spin.
        await Bun.sleep(20);
        const url = opened;
        opened = undefined;
        if (url !== undefined) await this.decide(url.split("code=").at(-1) ?? "");
      },
      hostname: "laptop",
      prompt: (q) => this.answer(q),
      now: () => this.clock.nowMs(),
    };
  }

  /** The browser's decision on device code `code`. */
  private async decide(code: string): Promise<void> {
    const r = await fetch(`${this.srv.url}/v1/auth/device/decision`, {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "Content-Type": "application/json",
        Cookie: this.browser.cookie,
        "Hmu-CSRF": this.browser.csrf,
      },
      body: JSON.stringify({ user_code: code, decision: this.decision }),
    });
    if (r.status !== 204) throw new Error(`decision: ${r.status} ${await r.text()}`);
  }

  /** `hmu args…` as the holder of `token` ($HMU_TOKEN/$HMU_SERVER), with its own config dir. */
  runAs(token: string, args: string[]): Promise<number> {
    const vars = { HMU_TOKEN: token, HMU_SERVER: this.srv.url };
    return this.run(args, vars, join(this.dir, `as-${token.slice(-8)}`));
  }

  /** A CLI token for a new account `username` (the device flow, approved). */
  async tokenFor(username: string): Promise<string> {
    const acc = this.srv.createAccount(username);
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${this.srv.url}${path}`, {
        method: "POST",
        headers: { "Hmu-Version": "1", "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const start = (await (
      await post("/v1/auth/device", { client: "test", device_name: username })
    ).json()) as { device_code: string; user_code: string };
    this.srv.approve(start.user_code, acc.id);
    const t = (await (
      await post("/v1/auth/device/token", { device_code: start.device_code })
    ).json()) as {
      token: string;
    };
    return t.token;
  }

  /** `hmu login --server <this server> extra…`. */
  login(extra: string[] = []): Promise<number> {
    return this.run(["login", "--server", this.srv.url, ...extra]);
  }
}
