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
import type { WebAuthnKey } from "@zerodev/webauthn-key";
import { zeroAddress, zeroHash, type Address } from "viem";
import { recoverAccount } from "./account-recovery";
import { APP_CHAINS, ARC, OTHER_CHAINS, type AppChain } from "./chains";

const BACKUP: WebAuthnKey = {
  pubX: BigInt(1), pubY: BigInt(2), authenticatorId: "backup", authenticatorIdHash: zeroHash, rpID: "localhost",
};
const REPLACEMENT: WebAuthnKey = {
  ...BACKUP, pubX: BigInt(3), pubY: BigInt(4), authenticatorId: "replacement",
};
const DELEGATE: Address = "0x0000000000000000000000000000000000000001";
const LATE_DELEGATE: Address = "0x0000000000000000000000000000000000000002";

function setup() {
  const actions: string[] = [];
  const active = new Map<AppChain, Address[]>(APP_CHAINS.map((chain) => [chain, [DELEGATE]]));
  const recovery = {
    hasAccount: async () => true,
    hasBackup: async () => true,
    readDelegates: async (chain: AppChain) => active.get(chain) ?? [],
    async rotate(_account: Address, backup: WebAuthnKey, replacement: WebAuthnKey, chain: AppChain) {
      assert.equal(backup, BACKUP);
      assert.equal(replacement, REPLACEMENT);
      actions.push("rotate " + chain.label);
      // Include delegations that became active after the first read.
      active.get(chain)?.push(LATE_DELEGATE);
    },
    async revoke(_account: Address, passkey: WebAuthnKey, chain: AppChain, delegates: readonly Address[]) {
      assert.equal(passkey, REPLACEMENT);
      assert.deepEqual(delegates, [DELEGATE, LATE_DELEGATE]);
      actions.push("revoke " + chain.label);
      active.delete(chain);
    },
  };
  return { recovery, actions, active };
}

test("passkey recovery rotates and revokes every active Gateway delegate before it completes", async () => {
  const { recovery, actions, active } = setup();
  await recoverAccount(zeroAddress, BACKUP, REPLACEMENT, recovery);

  assert.deepEqual(actions, ["rotate Base", "revoke Base", "rotate Arc", "revoke Arc"]);
  assert.equal(active.size, 0);
});

test("recovery refuses to complete when an older Base account has a delegate but no backup", async () => {
  const { recovery, actions, active } = setup();
  await assert.rejects(recoverAccount(zeroAddress, BACKUP, REPLACEMENT, {
    ...recovery,
    hasBackup: async (_address, _passkey, chain = ARC) => chain === ARC,
  }), /Base has no matching backup/);

  assert.deepEqual(actions, []);
  assert.deepEqual(active.get(OTHER_CHAINS[0]), [DELEGATE]);
});

test("recovery remains incomplete if Gateway still authorizes a previous delegate", async () => {
  const { recovery } = setup();
  await assert.rejects(recoverAccount(zeroAddress, BACKUP, REPLACEMENT, {
    ...recovery,
    revoke: async () => {},
  }), /delegations are still active/);
});
