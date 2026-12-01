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

import {
  AppKit,
  type BridgeParams,
  type BridgeResult,
  type BridgeStep,
} from "@circle-fin/app-kit";
import { isAddress, isAddressEqual, isHash, toEventSelector, type Address, type Hex } from "viem";
import { ARC, SOLANA, findChainByKitName, type AppChain, type PayoutChain } from "@/lib/chains";
import { recordBridgeStage } from "@/lib/diagnostics";
import { isSolanaAddress, requireSolanaWallet } from "@/lib/solana";
import { sumFeesInToken, toKitAmount, type OperationReceipt } from "./core";
import type { BusinessWallet, OperationSubmission } from "./wallet";

export type BridgeRoute =
  // Between the account's own wallets.
  | { from: AppChain; to: AppChain; amount: bigint }
  // Out to someone else's address on a chain the account has no wallet on.
  | { from: AppChain; to: PayoutChain; recipient: string; amount: bigint };

export type BridgeQuote = BridgeRoute & {
  // Provider and delivery fees. Network fees are covered.
  fee: bigint;
  received: bigint;
  estimatedDuration: string;
};

// The stages a move goes through, in order.
export const BRIDGE_STAGES = ["approve", "burn", "fetchAttestation", "mint"] as const;

export type BridgeStage = (typeof BRIDGE_STAGES)[number];

export type StageStatus = "waiting" | "active" | "done" | "failed";

export type StageUpdate = {
  stage: BridgeStage;
  status: StageStatus;
  explorerUrl?: string;
};

export type PendingBridge = { quote: BridgeQuote; submission: OperationSubmission };

export type BridgeOutcome =
  // `arcReceipt` is the send out of Arc, or the delivery into it. A move between other chains has none.
  | { status: "done"; explorerUrl?: string; arcReceipt?: OperationReceipt }
  | { status: "interrupted"; pending: PendingBridge; failedStage?: BridgeStage; error?: unknown };

const MESSAGE_SENT = toEventSelector("MessageSent(bytes)");
const CCTP_PROVIDER = "CCTPV2BridgingProvider";
const CCTP_CONFIG = { transferSpeed: "FAST" } as const;

export async function quoteBridge(
  wallet: BusinessWallet,
  route: BridgeRoute,
): Promise<BridgeQuote> {
  // Checked before any quote, so money can't be confirmed to an address no one can spend from.
  if ("recipient" in route) await requireSolanaWallet(route.recipient);
  const estimate = await new AppKit().estimateBridge(toBridgeParams(wallet, route));
  const fees = estimate.fees.map((entry) => ({
    name: `the ${entry.type} fee`,
    token: entry.token,
    amount: entry.amount,
  }));
  const fee = sumFeesInToken(fees, "USDC", "The move");
  return {
    ...route,
    fee,
    received: route.amount - fee,
    estimatedDuration: estimateDuration(route.from),
  };
}

// One passkey prompt on the source chain: approve and send go out as one batch, then Circle
// confirms the transfer and delivers it on the destination chain.
export async function executeBridge(
  wallet: BusinessWallet,
  quote: BridgeQuote,
  onStage: (update: StageUpdate) => void,
  store = createBridgeStore(wallet.address),
): Promise<BridgeOutcome> {
  const lock = typeof navigator === "undefined" ? undefined : navigator.locks;
  const execute = () => startBridge(wallet, quote, onStage, store);
  return lock
    ? lock.request("bridge:" + wallet.address.toLowerCase(), { ifAvailable: true }, (held) => {
        if (!held) throw new Error("A move is already in progress for this account.");
        return execute();
      })
    : execute();
}

async function startBridge(
  wallet: BusinessWallet,
  quote: BridgeQuote,
  onStage: (update: StageUpdate) => void,
  store: ReturnType<typeof createBridgeStore>,
): Promise<BridgeOutcome> {
  const existing = store.load();
  if (existing) return { status: "interrupted", pending: existing };

  let submittedHash: Hex | undefined;
  const tracked = wallet.trackOperation((submission) => {
    // Record the operation before the RPC call, including if the browser closes before its reply.
    if (store.load()) throw new Error("Another move is awaiting confirmation.");
    if (submission.chain.kitChain !== quote.from.kitChain) {
      throw new Error("The source operation used a different chain.");
    }
    store.save({ quote, submission });
    submittedHash = submission.hash;
    return () => store.clear(submission.hash);
  });
  const kit = trackStages(onStage);
  let result: BridgeResult<string>;
  try {
    result = await kit.bridge(toBridgeParams(tracked, quote));
  } catch (error) {
    const pending = store.load();
    if (!pending) throw error;
    return { status: "interrupted", pending, error };
  }
  return toOutcome(result, store, submittedHash);
}

// Resolve the original UserOperation before asking CCTP to continue from its burn.
export async function resumeBridge(
  wallet: BusinessWallet,
  pending: PendingBridge,
  onStage: (update: StageUpdate) => void,
  store = createBridgeStore(wallet.address),
): Promise<BridgeOutcome> {
  const { quote, submission } = pending;
  const receipt = await wallet.waitForOperation(submission);
  const sourceContracts = quote.from.kit.cctp?.contracts.v2;
  const transmitter = sourceContracts && "messageTransmitter" in sourceContracts
    ? sourceContracts.messageTransmitter
    : undefined;
  const burned = receipt && transmitter && isAddress(transmitter) && receipt.logs.some(({ address, topics }) =>
    isAddressEqual(address, transmitter) && topics[0] === MESSAGE_SENT,
  );
  if (!receipt || !burned) {
    store.clear(submission.hash);
    throw new Error("The source operation finished without sending USDC.");
  }

  onStage({ stage: "approve", status: "done" });
  onStage({ stage: "burn", status: "done", explorerUrl: receipt.explorerUrl });
  const recipient = "recipient" in quote ? quote.recipient : wallet.address;
  const result: BridgeResult<string> = {
    state: "pending",
    provider: CCTP_PROVIDER,
    source: { address: wallet.address, chain: quote.from.kit },
    destination: {
      address: recipient,
      chain: quote.to.kit,
      recipientAddress: recipient,
      useForwarder: true,
    },
    amount: toKitAmount(quote.amount),
    token: "USDC",
    config: CCTP_CONFIG,
    steps: [{ name: "burn", state: "success", txHash: receipt.transactionHash, explorerUrl: receipt.explorerUrl }],
  };
  const kit = trackStages(onStage);
  return toOutcome(await kit.retryBridge(result, { from: wallet.adapter }), store, submission.hash);
}

// A browser reload needs only the original route and source UserOperation hash. The latter is
// public after broadcast. Never store a signed operation or WebAuthn credential here.
export function createBridgeStore(
  account: Address,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">,
) {
  const key = `pending-bridge:${account.toLowerCase()}`;
  let memory: string | null = null;
  const browserStorage = () => storage ?? (typeof window === "undefined" ? undefined : window.localStorage);
  function load() {
    const value = browserStorage()?.getItem(key) ?? memory;
    return value === null ? null : parsePendingBridge(value);
  }
  return {
    load,
    save({ quote, submission }: PendingBridge) {
      const value = JSON.stringify({
        from: quote.from.kitChain,
        to: quote.to.kitChain,
        recipient: "recipient" in quote ? quote.recipient : undefined,
        amount: quote.amount.toString(),
        fee: quote.fee.toString(),
        hash: submission.hash,
      });
      const backing = browserStorage();
      if (backing) backing.setItem(key, value);
      else memory = value;
    },
    clear(hash: Hex) {
      if (load()?.submission.hash !== hash) return;
      browserStorage()?.removeItem(key);
      memory = null;
    },
  };
}

function parsePendingBridge(value: string): PendingBridge {
  const stored = JSON.parse(value) as Record<string, unknown> | null;
  if (!stored) throw new Error("The pending move could not be read.");
  const { recipient, hash, amount: savedAmount, fee: savedFee } = stored;
  const from = typeof stored.from === "string" ? findChainByKitName(stored.from) : undefined;
  const to = typeof stored.to === "string" ? findChainByKitName(stored.to) : undefined;
  if (
    !from || typeof hash !== "string" || !isHash(hash) ||
    typeof savedAmount !== "string" || !/^\d+$/.test(savedAmount) ||
    typeof savedFee !== "string" || !/^\d+$/.test(savedFee)
  ) {
    throw new Error("The pending move could not be read.");
  }
  const amount = BigInt(savedAmount);
  const fee = BigInt(savedFee);
  const amounts = { amount, fee, received: amount - fee, estimatedDuration: estimateDuration(from) };
  const submission = { chain: from, hash };
  if (to && recipient === undefined) return { quote: { ...amounts, from, to }, submission };
  if (stored.to === SOLANA.kitChain && typeof recipient === "string" && isSolanaAddress(recipient)) {
    return { quote: { ...amounts, from, to: SOLANA, recipient }, submission };
  }
  throw new Error("The pending move has an unsupported destination.");
}

function toBridgeParams(
  { adapter, address }: BusinessWallet,
  route: BridgeRoute,
): BridgeParams {
  return {
    from: { adapter, chain: route.from.kit },
    // Circle's forwarder delivers on the destination chain, so no second prompt is needed there.
    // On Solana it also opens the recipient's USDC account if they have none.
    to: {
      chain: route.to.kit,
      recipientAddress: "recipient" in route ? route.recipient : address,
      useForwarder: true,
    },
    amount: toKitAmount(route.amount),
    token: "USDC",
    config: CCTP_CONFIG,
  };
}

// A kit of its own per move, so its stage events can't mix with another move's.
function trackStages(onStage: (update: StageUpdate) => void) {
  const kit = new AppKit();
  for (const stage of BRIDGE_STAGES) {
    kit.on(`bridge.${stage}`, ({ values }) => {
      // Moves here are CCTP v2, whose events carry the stage's state.
      if (!("state" in values)) return;
      const status = toStageStatus(values.state);
      recordBridgeStage(stage, status, values.explorerUrl);
      onStage({ stage, status, explorerUrl: values.explorerUrl });
    });
  }
  return kit;
}

function toOutcome(
  result: BridgeResult<string>,
  store: ReturnType<typeof createBridgeStore>,
  submittedHash?: Hex,
): BridgeOutcome {
  const mint = result.steps.findLast((step) => step.name === "mint" && step.state === "success");
  if (result.state === "success" && mint?.txHash) {
    if (submittedHash) store.clear(submittedHash);
    return { status: "done", explorerUrl: mint.explorerUrl, arcReceipt: findArcReceipt(result) };
  }
  const failed = result.steps.findLast((step) => step.state === "error");
  const pending = store.load();
  if (!pending) {
    if (failed?.error instanceof Error) throw failed.error;
    throw new Error(failed?.errorMessage ?? "The move stopped before sending.");
  }
  return {
    status: "interrupted",
    pending,
    failedStage: BRIDGE_STAGES.find((stage) => stage === failed?.name),
    error: failed?.error,
  };
}

function findArcReceipt({ source, destination, steps }: BridgeResult<string>) {
  const isFromArc = source.chain.chain === ARC.kitChain;
  if (!isFromArc && destination.chain.chain !== ARC.kitChain) return undefined;
  const step = steps.findLast(({ name, state }) =>
    state === "success" && name === (isFromArc ? "burn" : "mint"),
  );
  return step?.txHash ? { transactionHash: step.txHash, explorerUrl: step.explorerUrl } : undefined;
}

function toStageStatus(state: BridgeStep["state"]): StageStatus {
  if (state === "success" || state === "noop") return "done";
  if (state === "error") return "failed";
  return "active";
}

// App Kit gives no time, so these are Circle's confirmation times for each source chain:
// Arc ~0.5 seconds, Base ~8 seconds with Fast Transfer.
// https://developers.circle.com/cctp/required-block-confirmations
function estimateDuration(from: AppChain) {
  return from.kitChain === ARC.kitChain ? "A few seconds" : "About 8 seconds";
}
