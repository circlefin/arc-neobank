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

import type { WebAuthnKey } from "@zerodev/webauthn-key";
import type { Address } from "viem";
import {
  createAccountClient,
  createBusinessAccount,
  getChainClient,
  isBackupPasskeyFor,
  rotateAccountPasskey,
} from "./business-account";
import { APP_CHAINS, ARC, type AppChain } from "./chains";
import { gatewayDelegateCall, readGatewayDelegates } from "./gateway-delegates";

const recoveryActions = {
  hasAccount: async (chain: AppChain, address: Address) =>
    Boolean(await getChainClient(chain.viem).getCode({ address })),
  readDelegates: readGatewayDelegates,
  hasBackup: isBackupPasskeyFor,
  rotate: rotateAccountPasskey,
  async revoke(
    address: Address,
    passkey: WebAuthnKey,
    chain: AppChain,
    delegates: readonly Address[],
  ) {
    const account = await createBusinessAccount(passkey, address, chain.viem);
    const client = createAccountClient(account, chain.viem);
    const calls = delegates.map((delegate) => gatewayDelegateCall(chain, delegate, "removeDelegate"));
    const hash = await client.sendUserOperation({ calls });
    const { success } = await client.waitForUserOperationReceipt({ hash });
    if (!success) throw new RecoveryError("Gateway delegate removal failed on " + chain.label + ". Try recovery again.");
  },
};

export class RecoveryError extends Error {}

// The backup authorizes the rotation. The new owner then revokes delegations on each
// affected chain before recovery can be reported as complete.
export async function recoverAccount(
  address: Address,
  backup: WebAuthnKey,
  replacement: WebAuthnKey,
  actions = recoveryActions,
) {
  const coverage = await Promise.all(APP_CHAINS.map(async (chain) => {
    if (!(await actions.hasAccount(chain, address))) return { chain, protected: false, delegates: [] };
    const [protectedByBackup, delegates] = await Promise.all([
      actions.hasBackup(address, backup, chain),
      actions.readDelegates(chain, address),
    ]);
    return { chain, protected: protectedByBackup, delegates };
  }));
  for (const { chain, protected: protectedByBackup, delegates } of coverage) {
    if (!protectedByBackup && (chain === ARC || delegates.length > 0)) {
      throw new RecoveryError(
        chain.label + " has no matching backup passkey. A passkey that still controls that account is required to complete recovery.",
      );
    }
  }

  // Leave Arc, which the server uses for sign-in, until other protected chains are secured.
  for (const { chain, protected: protectedByBackup } of coverage.reverse()) {
    if (!protectedByBackup) continue;
    await actions.rotate(address, backup, replacement, chain);
    // Re-read after rotating so even a delegate granted during recovery is revoked.
    const delegates = await actions.readDelegates(chain, address);
    if (delegates.length > 0) await actions.revoke(address, replacement, chain, delegates);
    if ((await actions.readDelegates(chain, address)).length > 0) {
      throw new RecoveryError("Gateway delegations are still active on " + chain.label + ". Try recovery again.");
    }
  }
}

// Sign-in with a replacement key is another entry point after an interrupted recovery.
export async function hasActiveGatewayDelegates(address: Address) {
  const checks = await Promise.all(APP_CHAINS.map(async (chain) =>
    (await recoveryActions.hasAccount(chain, address)) &&
    (await readGatewayDelegates(chain, address)).length > 0,
  ));
  return checks.some(Boolean);
}
