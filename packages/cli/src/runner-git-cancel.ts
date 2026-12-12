/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The end of the Git commands of a Run's preparation (no Rust counterpart): a
// build Run's checkout and fetch are Git commands that may hold for minutes. A
// drain must not wait for them, so the Run that runs them names a promise whose
// resolution kills the command that runs and every one that follows (they all
// end at once, stopped); the Run's state is kept as far as it got.

import { AsyncLocalStorage } from "node:async_hooks";

const cancels = new AsyncLocalStorage<Promise<string>>();

/** The promise that ends the Git commands the running task starts, if its Run named one. */
export const gitCancel = (): Promise<string> | undefined => cancels.getStore();

/** Run `f`: each Git command it starts ends when `cancel` resolves (with its text). */
export const withGitCancel = <T>(cancel: Promise<string>, f: () => Promise<T>): Promise<T> =>
  cancels.run(cancel, f);
