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

const POLL_MILLISECONDS = 10_000;

// Unified Balance and Earn show a change a little after it lands, so read until it's there.
export async function waitFor<T>(read: () => Promise<T>, isDone: (value: T) => boolean, waitMilliseconds: number) {
  const deadline = Date.now() + waitMilliseconds;
  async function readBeforeDeadline() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Read timed out after ${waitMilliseconds} ms of polling.`)), deadline - Date.now());
    });
    try {
      return await Promise.race([read(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  let value = await readBeforeDeadline();
  while (!isDone(value)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MILLISECONDS, remaining)));
    if (Date.now() >= deadline) break;
    value = await readBeforeDeadline();
  }
  return value;
}
