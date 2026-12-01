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
  createPublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  isHex,
  pad,
  parseAbi,
  parseAbiItem,
  toEventSelector,
  type Address,
  type PublicClient,
} from "viem";
import { getChainClient } from "./business-account";
import { ARC, OTHER_CHAINS, type AppChain } from "./chains";

const GATEWAY_DELEGATION_ABI = parseAbi([
  "function isAuthorizedForBalance(address token, address depositor, address addr) view returns (bool)",
  "function addDelegate(address token, address delegate)",
  "function removeDelegate(address token, address delegate)",
]);
const DELEGATE_ADDED = parseAbiItem(
  "event DelegateAdded(address indexed token, address indexed depositor, address delegate)",
);
const EXPLORER_LOG_LIMIT = 1_000;
const RPC_LOG_RANGE = BigInt(200);
const BASE_LOG_RANGE = BigInt(50_000);
const BASE_LOG_BATCH = 5;
const INDEX_OVERLAP = BigInt(20);
const MAX_UNINDEXED_BLOCKS = BigInt(2_000);
const EXPLORER_TIMEOUT_MILLISECONDS = 10_000;
const baseLogClient = createPublicClient({
  chain: OTHER_CHAINS[0].viem,
  transport: http("https://base-sepolia-rpc.publicnode.com", { batch: { batchSize: BASE_LOG_BATCH } }),
});

export function isGatewayDelegate(chain: AppChain, account: Address, delegate: Address) {
  return getChainClient(chain.viem).readContract({
    address: chain.gatewayWallet,
    abi: GATEWAY_DELEGATION_ABI,
    functionName: "isAuthorizedForBalance",
    args: [chain.usdcAddress, account, delegate],
  });
}

export function gatewayDelegateCall(
  chain: AppChain,
  delegate: Address,
  action: "addDelegate" | "removeDelegate",
) {
  return {
    to: chain.gatewayWallet,
    data: encodeFunctionData({
      abi: GATEWAY_DELEGATION_ABI,
      functionName: action,
      args: [chain.usdcAddress, delegate],
    }),
  };
}

// The contract exposes authorization by address, so find candidates in its events and check
// their current authorization onchain. Read the recent tail directly in case the indexer lags.
export async function readGatewayDelegates(chain: AppChain, account: Address): Promise<Address[]> {
  const client = getChainClient(chain.viem);
  const latestBlock = await client.getBlockNumber({ cacheTime: 0 });
  const candidates = chain.viem.id === ARC.viem.id
    ? await readArcDelegates(chain, account, client, latestBlock)
    : await readBaseDelegates(chain, account, client, latestBlock);
  const delegates = [...new Set(candidates)];
  const active = await Promise.all(
    delegates.map(async (delegate) => (await isGatewayDelegate(chain, account, delegate)) ? [delegate] : []),
  );
  return active.flat();
}

async function readArcDelegates(
  chain: AppChain,
  account: Address,
  client: PublicClient,
  latestBlock: bigint,
) {
  const indexedBlock = await readIndexedBlock(chain);
  const cutoff = indexedBlock < latestBlock ? indexedBlock : latestBlock;
  const [history, tail] = await Promise.all([
    readHistoricalDelegates(chain, account, cutoff),
    readDelegateTail(chain, account, client, cutoff, latestBlock),
  ]);
  return [...history, ...tail];
}

// Base's default RPC limits getLogs to 200 blocks. Use its larger-window public log RPC
// starting at the wallet's deployment, then reconcile its tip with the default RPC.
async function readBaseDelegates(
  chain: AppChain,
  account: Address,
  client: PublicClient,
  latestBlock: bigint,
) {
  const [deployment, logTip] = await Promise.all([
    blockBeforeDeployment(client, account, latestBlock),
    baseLogClient.getBlockNumber({ cacheTime: 0 }),
  ]);
  const cutoff = logTip < latestBlock ? logTip : latestBlock;
  const [history, tail] = await Promise.all([
    readDelegateLogs(baseLogClient, chain, account, deployment, cutoff, BASE_LOG_RANGE, BASE_LOG_BATCH),
    readDelegateTail(chain, account, client, cutoff, latestBlock),
  ]);
  return [...history, ...tail];
}

// A Kernel account has code continuously after deployment. Search backwards from the tip
// to find a block before deployment without requiring the provider to serve genesis state.
async function blockBeforeDeployment(client: PublicClient, account: Address, latest: bigint) {
  for (let step = BASE_LOG_RANGE; step < latest; step *= BigInt(2)) {
    const blockNumber = latest - step;
    if (!(await client.getCode({ address: account, blockNumber }))) return blockNumber;
  }
  return BigInt(0);
}

function readDelegateTail(
  chain: AppChain,
  account: Address,
  client: PublicClient,
  cutoff: bigint,
  latestBlock: bigint,
) {
  const fromBlock = cutoff > INDEX_OVERLAP ? cutoff - INDEX_OVERLAP : BigInt(0);
  if (latestBlock - fromBlock > MAX_UNINDEXED_BLOCKS) {
    throw new Error(chain.label + " is still indexing Gateway activity. Try recovery again later.");
  }
  return readDelegateLogs(client, chain, account, fromBlock, latestBlock, RPC_LOG_RANGE, 1);
}

async function readDelegateLogs(
  client: PublicClient,
  chain: AppChain,
  account: Address,
  start: bigint,
  end: bigint,
  range: bigint,
  concurrency: number,
) {
  const delegates = new Set<Address>();
  for (let next = start; next <= end;) {
    const reads = [];
    for (let index = 0; index < concurrency && next <= end; index += 1) {
      const lastInRange = next + range - BigInt(1);
      reads.push(client.getLogs({
        address: chain.gatewayWallet,
        event: DELEGATE_ADDED,
        args: { token: chain.usdcAddress, depositor: account },
        fromBlock: next,
        toBlock: lastInRange < end ? lastInRange : end,
        strict: true,
      }));
      next += range;
    }
    for (const { args } of (await Promise.all(reads)).flat()) {
      delegates.add(getAddress(args.delegate));
    }
  }
  return [...delegates];
}

async function readIndexedBlock(chain: AppChain) {
  const url = new URL("/api", chain.explorerApiUrl);
  url.search = new URLSearchParams({
    module: "block",
    action: "getblocknobytime",
    timestamp: Math.floor(Date.now() / 1_000).toString(),
    closest: "before",
  }).toString();
  const body: { result?: { blockNumber?: unknown } } | null = await fetchExplorer(url);
  const height = body?.result?.blockNumber;
  if (typeof height !== "string" || !/^\d+$/.test(height)) {
    throw new Error(chain.label + " explorer did not return its indexed block height.");
  }
  return BigInt(height);
}

async function readHistoricalDelegates(chain: AppChain, account: Address, cutoff: bigint) {
  const url = new URL("/api", chain.explorerApiUrl);
  url.search = new URLSearchParams({
    module: "logs",
    action: "getLogs",
    fromBlock: "0",
    toBlock: cutoff.toString(),
    address: chain.gatewayWallet,
    topic0: toEventSelector(DELEGATE_ADDED),
    topic1: pad(chain.usdcAddress),
    topic2: pad(account),
    topic0_1_opr: "and",
    topic0_2_opr: "and",
    topic1_2_opr: "and",
  }).toString();
  const body: { result?: unknown; status?: string; message?: string } | null = await fetchExplorer(url);
  if (
    !Array.isArray(body?.result) ||
    (body.status !== "1" && !(body.message === "No logs found" && body.result.length === 0)) ||
    body.result.length >= EXPLORER_LOG_LIMIT
  ) {
    throw new Error(chain.label + " explorer did not return a complete Gateway delegation history.");
  }
  return body.result.map((log: { data?: unknown }) => {
    if (!isHex(log?.data)) throw new Error("The explorer returned an unreadable Gateway event.");
    const [delegate] = decodeAbiParameters([{ type: "address" }], log.data);
    return getAddress(delegate);
  });
}

async function fetchExplorer(url: URL) {
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(EXPLORER_TIMEOUT_MILLISECONDS),
  });
  if (!response.ok) throw new Error("The explorer could not check Gateway delegations.");
  return response.json();
}
