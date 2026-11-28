/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The first run (crates/hitmeup-desktop src/signin.rs and signin_view.rs,
// the FirstRun board): the server's address, then the device code to check
// in the browser (opened for the person) with its countdown, until the
// approval comes. One attempt at a time, owned by its number: Continue does
// nothing while one starts; Cancel / Start again give it up; an event of an
// attempt that is not the current one changes nothing. The approval page is
// opened only if approvalUrl takes it. The address typed stays through a
// failure.

import { approvalUrl, countdown, serverOrigin } from "@hitmeup/desktop-core/src/firstrun.ts";
import { signInFailed } from "@hitmeup/desktop-core/src/notices.ts";
import { Composer } from "../composer.ts";
import { type SignInCmd, type SignInEvent, tryRes, type Who } from "../protocol.ts";
import { button, h, type Shell } from "./dom.ts";

/** The first run's side of its network worker. */
export type SignInPort = {
  send: (c: SignInCmd) => void;
  onEvent: (f: (e: SignInEvent) => void) => void;
};

export type Step =
  | { step: "address" }
  | { step: "starting"; origin: string }
  | { step: "waiting"; code: string; url: string; expires_at: number };

export class SignIn {
  readonly el: HTMLElement;
  readonly address: Composer;
  /** The server's own CA file (PEM), for a server whose certificate this computer does not trust; empty: none. */
  readonly ca: Composer;
  step: Step = { step: "address" };
  error: string | undefined;
  /** Why no sign-in may start yet: the signed-out device's unsent messages could not be noted. */
  blocked: string | undefined;
  /** Approved: the session is saved. */
  onSignedIn: (who: Who) => void = () => {};
  /** The person asks to note the signed-out device again. */
  onRetryNote: () => void = () => {};
  private attemptNo = 0;
  private origin = "";
  private timer: ReturnType<typeof setInterval>;
  private gone = false;

  constructor(
    private readonly doc: Document,
    private readonly port: SignInPort,
    private readonly shell: Shell,
  ) {
    this.address = new Composer(doc, "hitmeup.example.com");
    this.address.onSubmit = (t) => this.go(t);
    this.ca = new Composer(doc, "CA file (PEM), only for a server with its own CA");
    this.ca.onSubmit = () => this.go(this.address.text());
    this.el = h(doc, "div", { class: "signin", test: "signin" });
    port.onEvent((e) => this.onEvent(e));
    // The countdown moves once a second while a code waits.
    this.timer = setInterval(() => {
      if (this.step.step === "waiting") this.render();
    }, 1000);
    // A timer never keeps a test process alive.
    (this.timer as unknown as { unref?: () => void }).unref?.();
    this.render();
  }

  /** The current attempt's number. */
  attempt(): number {
    return this.attemptNo;
  }

  /** Continue with `typed` as the server's address (only from step 1). */
  go(typed: string): void {
    // No new session while the earlier one's queue is not noted.
    if (this.step.step !== "address" || this.blocked !== undefined) return;
    const origin = tryRes(() => serverOrigin(typed));
    if (origin.ok) {
      this.error = undefined;
      this.attemptNo += 1;
      const ca = this.ca.text().trim();
      this.port.send({
        c: "begin",
        attempt: this.attemptNo,
        origin: origin.value,
        ...(ca === "" ? {} : { ca_file: ca }),
      });
      this.step = { step: "starting", origin: origin.value };
      this.origin = origin.value;
    } else this.error = origin.why;
    this.render();
  }

  /** Offer `who`'s server and CA file again (signing in again). */
  prefill(who: Who): void {
    this.address.setText(who.server);
    this.ca.setText(who.ca_file ?? "");
  }

  /** Give up the attempt in progress: back to the address, as typed. */
  cancel(): void {
    this.attemptNo += 1;
    this.port.send({ c: "cancel" });
    this.step = { step: "address" };
    this.render();
  }

  onEvent(ev: SignInEvent): void {
    if (this.gone || ev.attempt !== this.attemptNo || this.step.step === "address") return;
    if (ev.e === "code") {
      const url = tryRes(() => approvalUrl(ev.url, this.origin));
      if (url.ok) {
        this.shell.openUrl(url.value);
        this.step = {
          step: "waiting",
          code: ev.user_code,
          url: url.value,
          expires_at: ev.expires_at,
        };
      } else {
        this.cancel();
        this.error = url.why;
      }
    } else if (ev.e === "done") {
      this.onSignedIn(ev.who);
      return;
    } else {
      // Said as what to do (an untrusted certificate, an expired code).
      this.error = signInFailed(ev.why, this.origin);
      this.step = { step: "address" };
    }
    this.render();
  }

  /** Open the approval page again (checked again). */
  openAgain(): void {
    const s = this.step;
    if (s.step !== "waiting") return;
    const url = tryRes(() => approvalUrl(s.url, this.origin));
    if (url.ok) this.shell.openUrl(url.value);
  }

  copyLink(): void {
    if (this.step.step === "waiting") this.shell.copy(this.step.url);
  }

  /** The screen is gone: its attempt may no longer save anything. */
  close(): void {
    this.gone = true;
    clearInterval(this.timer);
    this.attemptNo += 1;
    this.port.send({ c: "cancel" });
  }

  render(): void {
    const d = this.doc;
    const s = this.step;
    const body =
      s.step === "waiting"
        ? this.waitingStep(s.code, s.url, s.expires_at)
        : this.addressStep(s.step === "starting");
    const blocked =
      this.blocked === undefined
        ? null
        : h(
            d,
            "div",
            { class: "blocked pink" },
            this.blocked,
            button(d, "Try again", true, () => this.onRetryNote()),
          );
    const card = h(
      d,
      "div",
      { class: "card" },
      h(d, "div", { class: "brand" }, "hitmeup"),
      blocked,
      body,
      this.error === undefined
        ? null
        : h(d, "div", { class: "error pink", test: "error" }, this.error),
    );
    this.el.replaceChildren(card);
  }

  private addressStep(starting: boolean): HTMLElement {
    const d = this.doc;
    const go = starting
      ? button(d, "Connecting…", false)
      : button(d, "Continue", true, () => this.go(this.address.text()));
    return h(
      d,
      "div",
      { class: "step" },
      h(d, "h1", {}, "Connect to your server"),
      h(
        d,
        "p",
        { class: "muted" },
        "hitmeup runs on a server you or your team own. Enter its address; your browser then signs you in with a passkey.",
      ),
      h(d, "label", { class: "dim" }, "Server address"),
      h(d, "div", { class: "field", test: "address" }, this.address.el),
      // Only for a server whose certificate this computer does not trust.
      h(d, "label", { class: "dim" }, "Server CA file (optional)"),
      h(d, "div", { class: "field", test: "ca-file" }, this.ca.el),
      h(
        d,
        "div",
        { class: "row" },
        go,
        starting ? button(d, "Cancel", false, () => this.cancel()) : null,
      ),
      h(
        d,
        "p",
        { class: "dim small" },
        "No server yet? `hmud init` sets one up and prints the owner's setup link.",
      ),
    );
  }

  private waitingStep(code: string, url: string, expiresAt: number): HTMLElement {
    const d = this.doc;
    return h(
      d,
      "div",
      { class: "step" },
      h(d, "div", { class: "dim small bold" }, "STEP 2 OF 2"),
      h(d, "h1", {}, "Approve this device in your browser"),
      h(
        d,
        "p",
        { class: "muted" },
        `We opened ${url}. Check that it shows the same code, then approve.`,
      ),
      h(d, "div", { class: "code accent", test: "code" }, code),
      h(
        d,
        "div",
        { class: "soft", test: "countdown" },
        `Waiting for approval · ${countdown(expiresAt - this.shell.now())}`,
      ),
      h(
        d,
        "div",
        { class: "row wrap" },
        button(d, "Open the page again", false, () => this.openAgain()),
        button(d, "Copy the link", false, () => this.copyLink()),
        button(d, "Start again", false, () => this.cancel()),
      ),
    );
  }
}
