/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Everything `hmu` touches outside itself (crates/hmu/src/lib.rs), so tests
// run it in-process with their own output, environment, browser and clock.

/** Exit status: success. */
export const EXIT_OK = 0;
/** Exit status: the command failed. */
export const EXIT_ERROR = 1;
/** Exit status: bad command line. */
export const EXIT_USAGE = 2;
/** Exit status: not logged in, or the login was revoked. */
export const EXIT_AUTH = 3;
/** Exit status: `hmu waiting --wait` found nothing waiting within --timeout (documented in docs). */
export const EXIT_TIMEOUT = 4;
/** Exit status: `hmu worker drain` found no worker running. */
export const EXIT_NO_WORKER = 5;
/** Exit status: `hmu worker drain --timeout` ran out of time; the worker goes on draining. */
export const EXIT_DRAIN_TIMEOUT = 6;

export interface Env {
  /** Where credentials live. */
  configDir: string;
  /** Standard output. */
  out(text: string): void;
  /** Standard error. */
  err(text: string): void;
  /** Raw bytes to standard output (an attachment's content). */
  write(bytes: Uint8Array): void;
  /** Environment lookup (`HMU_SERVER`, `HMU_TOKEN`, `HMU_CA_FILE`, ...). */
  var(name: string): string | undefined;
  /** Open a URL in the browser; false when it could not. */
  openUrl(url: string): boolean;
  /** Wait between login polls. */
  sleep(ms: number): Promise<void>;
  /** This machine's name, the default device name. */
  hostname: string;
  /**
   * Ask the person at the terminal, for secrets that never go in argv (an
   * enrollment code); undefined when nobody can answer.
   */
  prompt(question: string): string | undefined;
  /** The time, unix ms. */
  now(): number;
  /** Standard input as lines (the MCP server, hooks); the process's stdin when absent. */
  input?(): AsyncIterable<string>;
}
