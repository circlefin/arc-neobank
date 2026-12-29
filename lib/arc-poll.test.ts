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
import { waitFor } from "../scripts/arc-poll";

test("a stalled first read cannot block the E2E runner indefinitely", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const result = waitFor(() => new Promise<number>((resolve) => setTimeout(() => resolve(1), 130_000)), Boolean, 120_000);
  context.mock.timers.tick(130_000);
  await assert.rejects(result, /timed out/i);
});

test("returns the last observation without starting a read after the deadline", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let reads = 0;
  const result = waitFor(async () => ++reads, () => false, 5_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.mock.timers.tick(10_000);
  assert.equal(await result, 1);
  assert.equal(reads, 1);
});

test("returns a matching observation on the next poll", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let reads = 0;
  const result = waitFor(async () => ++reads, (value) => value === 2, 120_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.mock.timers.tick(10_000);
  assert.equal(await result, 2);
});
