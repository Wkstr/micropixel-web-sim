// SPDX-License-Identifier: Apache-2.0
// Worker thread helper for testing 3000ms Watchdog termination on infinite-loop Guests (e.g. watchdog_spin.wasm).

import { parentPort, workerData } from "node:worker_threads";
import {
  CoreWasmBridge,
  HeadlessWaitChannel,
  MicroPixelHost,
  getBoardProfile,
  loadAppBuffer,
} from "@micropixel/sim-core";

const data = workerData as {
  coreWasmBytes: Uint8Array;
  guestWasmBytes: Uint8Array;
  boardId: string;
};

async function run(): Promise<void> {
  const board = getBoardProfile(data.boardId);
  const core = CoreWasmBridge.instantiate(data.coreWasmBytes);
  const host = new MicroPixelHost({
    board,
    core,
    waitChannel: new HeadlessWaitChannel(() => false),
  });
  const pkg = loadAppBuffer(data.guestWasmBytes, "watchdog_spin.wasm");
  const result = await host.runApp(pkg);
  parentPort?.postMessage({ done: true, exitCode: result.exitCode });
}

void run().catch((err) => {
  parentPort?.postMessage({ done: true, error: String(err) });
});
