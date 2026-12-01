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

"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import type { WebAuthnKey } from "@zerodev/webauthn-key";
import type { Address } from "viem";
import { Button } from "@/components/ui/button";
import { recoverAccount, RecoveryError } from "@/lib/account-recovery";
import { isBackupPasskeyFor } from "@/lib/business-account";
import {
  confirmNewPasskey,
  createPasskey,
  describePasskeyError,
  forgetPasskey,
  requestBackupPasskey,
} from "../passkey";

type RecoverAccountProps = {
  email: string;
  accountAddress: Address;
  oldPasskeyId: string;
  onCancel: () => void;
};

export function RecoverAccount({
  email,
  accountAddress,
  oldPasskeyId,
  onCancel,
}: RecoverAccountProps) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const replacement = useRef<WebAuthnKey | null>(null);

  async function recover() {
    const backupPasskey = await requestBackupPasskey();
    if (!(await isBackupPasskeyFor(accountAddress, backupPasskey))) {
      setError(`That passkey isn't the backup for ${email}.`);
      return;
    }

    const newPasskey = replacement.current ?? await createPasskey(email, "main");
    replacement.current = newPasskey;
    await recoverAccount(accountAddress, backupPasskey, newPasskey);
    // Signing in with the new passkey is what proves to our server it's now the account's.
    await confirmNewPasskey(newPasskey);
    await forgetPasskey(oldPasskeyId);
    router.replace("/");
  }

  async function handleClick() {
    setPending(true);
    setError(undefined);
    try {
      await recover();
    } catch (caught) {
      console.error(caught);
      setError(
        caught instanceof RecoveryError ? caught.message : describePasskeyError(
          caught,
          "We couldn't recover your account. Try again.",
        ),
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex w-full max-w-sm flex-col gap-4">
      <p className="text-center">
        Use your backup passkey, then create a new one. You may need to confirm on each protected network.
      </p>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      <div className="flex flex-col">
        <Button
          type="button"
          onClick={handleClick}
          disabled={pending}
          size="lg"
        >
          {pending ? "Recovering…" : "Use backup passkey"}
        </Button>
        <Button
          type="button"
          onClick={onCancel}
          disabled={pending}
          variant="link"
        >
          Back
        </Button>
      </div>
    </div>
  );
}
