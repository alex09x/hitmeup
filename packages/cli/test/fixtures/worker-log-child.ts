/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

const id = process.argv[2];
const emit = (n: number) => {
  process.stdout.write(`${id}-out-${n}\n`);
  process.stderr.write(`${id}-err-${n}\n`);
};
process.on("SIGTERM", () => {
  emit(2);
  process.exit(0);
});
emit(0);
setInterval(() => {}, 1000);
