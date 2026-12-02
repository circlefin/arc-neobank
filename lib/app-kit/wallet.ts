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

import { ViemAdapter } from "@circle-fin/adapter-viem-v2";
import type { WebAuthnKey } from "@zerodev/webauthn-key";
import { createWalletClient, custom, type Address, type Hex } from "viem";
import {
  createAccountClient,
  createBusinessAccount,
  createOperatorAccount,
  getChainClient,
  type OperatorPermission,
} from "@/lib/business-account";
import {
  APP_CHAINS,
  ARC,
  explorerTransactionUrl,
  requireChainById,
  type AppChain,
} from "@/lib/chains";
import type { OperationReceipt } from "./core";
import { KernelProvider, toKernelClient, type KernelClient } from "./kernel-provider";

export type OperationSubmission = { chain: AppChain; hash: Hex };
type TrackOperation = (submission: OperationSubmission) => () => void;
type SettledOperation = OperationReceipt & {
  logs: Awaited<ReturnType<KernelClient["waitForUserOperationReceipt"]>>["logs"];
};

// The business account as App Kit sees it: an ordinary wallet, backed by the passkey.
export type BusinessWallet = {
  address: Address;
  adapter: ViemAdapter;
  // Runs a payment once per idempotency key. A retry after an earlier try went through gets that
  // try's receipt instead of paying again.
  runOnce(
    idempotencyKey: string,
    operation: (wallet: BusinessWallet) => Promise<OperationReceipt>,
  ): Promise<OperationReceipt>;
  trackOperation(track: TrackOperation): BusinessWallet;
  waitForOperation(submission: OperationSubmission): Promise<SettledOperation | null>;
};

// Browser only: every operation is signed with the passkey. Nothing is signed until one is sent.
export function createBusinessWallet(
  passkey: WebAuthnKey,
  address: Address,
): BusinessWallet {
  return createKernelWallet(address, async (chain) => {
    const account = await createBusinessAccount(passkey, address, chain.viem);
    return toKernelClient(createAccountClient(account, chain.viem));
  });
}

// Browser only: the Operator's passkey pays within its permission, which exists on Arc only.
export function createOperatorWallet(
  address: Address,
  permission: OperatorPermission,
  ownerPasskey: WebAuthnKey,
): BusinessWallet {
  return createKernelWallet(address, async (chain) => {
    if (chain.viem.id !== ARC.viem.id) {
      throw new Error(`An Operator can't pay on ${chain.label}.`);
    }
    const account = await createOperatorAccount(address, permission, ownerPasskey);
    return toKernelClient(createAccountClient(account));
  });
}

// The same wallet for any ZeroDev account client, one per chain. Tests use a key instead of a passkey.
export function createKernelWallet(
  address: Address,
  createClient: (chain: AppChain) => Promise<KernelClient>,
): BusinessWallet {
  const clients = new Map<number, Promise<KernelClient>>();
  // The operation each idempotency key's latest try sent.
  const sent = new Map<string, OperationSubmission>();
  const inFlight = new Map<string, Promise<OperationReceipt>>();

  function clientFor(chain: AppChain) {
    let client = clients.get(chain.viem.id);
    if (!client) {
      client = createClient(chain);
      clients.set(chain.viem.id, client);
      client.catch(() => clients.delete(chain.viem.id));
    }
    return client;
  }

  function createAdapter(
    track?: TrackOperation,
  ) {
    const providers = new Map<number, KernelProvider>();
    let hasSent = false;

    function providerFor(chainId: number) {
      let provider = providers.get(chainId);
      if (!provider) {
        const chain = requireChainById(chainId);
        provider = new KernelProvider({
          chainId,
          address,
          publicClient: getChainClient(chain.viem),
          getKernelClient: () => clientFor(chain),
          recordSend: track && ((send) => {
            if (hasSent) throw new Error("A payment tried to submit a second operation.");
            hasSent = true;
            return send((hash) => track({ chain, hash }));
          }),
        });
        providers.set(chainId, provider);
      }
      return provider;
    }

    return new ViemAdapter(
      {
        getPublicClient: ({ chain }) => getChainClient(requireChainById(chain.id).viem),
        getWalletClient: ({ chain }) =>
          createWalletClient({
            account: { address, type: "json-rpc" },
            chain,
            transport: custom(providerFor(chain.id)),
          }),
      },
      {
        addressContext: "user-controlled",
        supportedChains: APP_CHAINS.map((chain) => chain.kit),
      },
    );
  }

  // The earlier try's receipt if it went through. Null if it reverted, so nothing moved.
  async function settle({ chain, hash }: OperationSubmission): Promise<SettledOperation | null> {
    const client = await clientFor(chain);
    // Waits while the operation is still pending, so a retry can't overtake it.
    const { success, receipt, logs } = await client.waitForUserOperationReceipt({ hash });
    if (!success) return null;
    return {
      transactionHash: receipt.transactionHash,
      explorerUrl: explorerTransactionUrl(chain, receipt.transactionHash),
      logs,
    };
  }

  const wallet: BusinessWallet = {
    address,
    adapter: createAdapter(),
    trackOperation(track) {
      return { ...wallet, adapter: createAdapter(track) };
    },
    waitForOperation: settle,
    runOnce(idempotencyKey, operation) {
      const pending = inFlight.get(idempotencyKey);
      if (pending) return pending;

      const attempt = Promise.resolve().then(async () => {
        const earlier = sent.get(idempotencyKey);
        if (earlier) {
          const receipt = await settle(earlier);
          if (receipt) return {
            transactionHash: receipt.transactionHash,
            explorerUrl: receipt.explorerUrl,
          };
          sent.delete(idempotencyKey);
        }

        return operation(wallet.trackOperation((submission) => {
          sent.set(idempotencyKey, submission);
          return () => sent.delete(idempotencyKey);
        }));
      }).finally(() => {
        inFlight.delete(idempotencyKey);
      });
      inFlight.set(idempotencyKey, attempt);
      return attempt;
    },
  };
  return wallet;
}
