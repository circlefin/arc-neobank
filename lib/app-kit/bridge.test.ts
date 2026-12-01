/**
 * Copyright 2026 Circle Internet Group, Inc.  All rights reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AppKit, type BridgeParams, type BridgeResult } from "@circle-fin/app-kit";
import type { ViemAdapter } from "@circle-fin/adapter-viem-v2";
import { toEventSelector, zeroAddress, type Hex } from "viem";
import { ARC, OTHER_CHAINS } from "@/lib/chains";
import { createBridgeStore, executeBridge, resumeBridge, type BridgeQuote } from "./bridge";
import type { KernelClient } from "./kernel-provider";
import { createKernelWallet } from "./wallet";

const SOURCE_OPERATION = ("0x" + "ab".repeat(32)) as Hex;
const BURN_TRANSACTION = ("0x" + "bc".repeat(32)) as Hex;
const MINT_TRANSACTION = ("0x" + "cd".repeat(32)) as Hex;
const QUOTE: BridgeQuote = {
  from: ARC,
  to: OTHER_CHAINS[0],
  amount: BigInt(1_000_000),
  fee: BigInt(1_000),
  received: BigInt(999_000),
  estimatedDuration: "A few seconds",
};

test("recovers from a lost source acknowledgement without submitting a second bridge", async (context) => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  const store = createBridgeStore(zeroAddress, storage);
  const transmitter = ARC.kit.cctp?.contracts.v2?.messageTransmitter;
  assert.ok(transmitter);
  let sends = 0;
  let reads = 0;
  const receipt: Awaited<ReturnType<KernelClient["waitForUserOperationReceipt"]>> = {
    success: true,
    logs: [{
      address: transmitter,
      blockHash: BURN_TRANSACTION,
      blockNumber: BigInt(1),
      data: "0x",
      logIndex: 0,
      removed: false,
      topics: [toEventSelector("MessageSent(bytes)")],
      transactionHash: BURN_TRANSACTION,
      transactionIndex: 0,
    }],
    receipt: {
      transactionHash: BURN_TRANSACTION,
      blockHash: BURN_TRANSACTION,
      blockNumber: BigInt(1),
      gasUsed: BigInt(1),
      logs: [],
    },
  };
  const client: KernelClient = {
    account: {
      isDeployed: async () => true,
      signMessage: async () => "0x01",
      signTypedData: async () => "0x01",
    },
    async sendUserOperation(_args, trackSubmission) {
      trackSubmission?.(SOURCE_OPERATION);
      assert.equal(store.load()?.submission.hash, SOURCE_OPERATION);
      sends += 1;
      throw new Error("The bundler response was lost.");
    },
    async waitForUserOperationReceipt({ hash }) {
      assert.equal(hash, SOURCE_OPERATION);
      return receipt;
    },
    async getUserOperationReceipt() {
      return receipt;
    },
  };
  context.mock.method(AppKit.prototype, "bridge", async ({ from }: BridgeParams) => {
    const adapter = from.adapter as ViemAdapter;
    await adapter.batchExecute([{ to: ARC.gatewayWallet, data: "0x01" }], ARC.kit);
    throw new Error("Waiting for the source receipt timed out.");
  });
  context.mock.method(AppKit.prototype, "retryBridge", async (result: BridgeResult<string>) => {
    reads += 1;
    assert.deepEqual(result.steps.map(({ name, state, txHash }) => [name, state, txHash]), [
      ["burn", "success", BURN_TRANSACTION],
    ]);
    assert.equal(result.amount, "1");
    assert.equal(result.destination.useForwarder, true);
    return reads === 1
      ? { ...result, state: "error", steps: [...result.steps, { name: "mint", state: "error" }] }
      : { ...result, state: "success", steps: [...result.steps, { name: "mint", state: "success", txHash: MINT_TRANSACTION }] };
  });

  const wallet = createKernelWallet(zeroAddress, async () => client);
  const first = await executeBridge(wallet, QUOTE, () => {}, store);
  assert.equal(first.status, "interrupted");

  // A new wallet and store instance emulate reopening the browser.
  const reopened = createKernelWallet(zeroAddress, async () => client);
  const reopenedStore = createBridgeStore(zeroAddress, storage);
  const pending = reopenedStore.load();
  assert.ok(pending);

  const stillPending = await resumeBridge(reopened, pending, () => {}, reopenedStore);
  assert.equal(stillPending.status, "interrupted");
  assert.equal(reopenedStore.load()?.submission.hash, SOURCE_OPERATION);

  const finished = await resumeBridge(reopened, pending, () => {}, reopenedStore);
  assert.equal(finished.status, "done");
  assert.equal(reopenedStore.load(), null);
  assert.equal(sends, 1);
});
