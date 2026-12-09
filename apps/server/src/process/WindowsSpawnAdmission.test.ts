import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  checkoutQuarantined,
  emptyAdmission,
  nextAdmission,
  transitionAdmission,
  usesAdmissionLane,
  type AdmissionEvent,
  type AdmissionState,
} from "./WindowsSpawnAdmission.ts";

const choices: ReadonlyArray<AdmissionEvent & { readonly type: "enqueue" }> = [
  { type: "enqueue", id: 1, kind: "short-bg", checkout: "a" },
  { type: "enqueue", id: 2, kind: "short-fg", checkout: "a" },
  { type: "enqueue", id: 3, kind: "short-fg", checkout: "b" },
  { type: "enqueue", id: 4, kind: "long-write" },
  { type: "enqueue", id: 5, kind: "reaper" },
];
const operations = [
  "dispatch",
  "ack",
  "release-ticket",
  "cancel",
  "reap",
  "stopped",
  "reclaim-slot",
  "unknown",
] as const;
const events = [
  ...choices,
  ...choices.flatMap(({ id }) => operations.map((type) => ({ type, id }))),
];

function assertInvariants(state: AdmissionState, maxTotal: number) {
  const active = state.requests.filter((request) => request.phase !== "queued");
  assert.isAtMost(active.filter((request) => request.phase !== "checkout-fence").length, maxTotal);
  const lanes = active.filter(usesAdmissionLane);
  assert.isAtMost(lanes.filter((request) => request.kind === "short-bg").length, 1);
  assert.isAtMost(lanes.filter((request) => request.kind === "reaper").length, 1);
  assert.isAtMost(active.filter((request) => request.phase === "spawning").length, 1);
  assert.isAtMost(active.filter((request) => request.checkout === "a").length, 1);
  if (state.ticket !== null) {
    assert.isDefined(active.find((request) => request.id === state.ticket));
  }
  const limits = { maxTotal, maxShort: maxTotal, reapReserve: 0 };
  const next = nextAdmission(state, limits);
  if (next !== undefined) {
    const dispatch = transitionAdmission(state, { type: "dispatch", id: next }, limits);
    assert.equal(dispatch.ticket, next);
    if (state.requests.find((request) => request.id === next)?.kind === "short-bg") {
      assert.isFalse(
        state.requests.some(
          (request) =>
            request.kind === "short-fg" &&
            request.phase === "queued" &&
            !active.some((entry) => entry.checkout === request.checkout),
        ),
      );
    }
  } else if (state.ticket === null && active.length === 0) {
    assert.equal(state.requests.length, 0);
  }
}

describe("Windows spawn admission", () => {
  it.each([1, 2, 3])("exhausts the five-request model at capacity %s", (maxTotal) => {
    const limits = { maxTotal, maxShort: maxTotal, reapReserve: 0 };
    const queue = [emptyAdmission];
    const seen = new Set([JSON.stringify(emptyAdmission)]);
    for (const state of queue) {
      assertInvariants(state, maxTotal);
      for (const event of events) {
        const next = transitionAdmission(state, event, limits);
        if (next === state) continue;
        const key = JSON.stringify(next);
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push(next);
      }
    }
    assert.isAbove(seen.size, 100);
  });

  it("preserves the invariants under repeatable random traffic", () => {
    let random = 0x679e3b1f;
    for (const maxTotal of [1, 2, 3]) {
      const limits = { maxTotal, maxShort: maxTotal, reapReserve: 0 };
      let state = emptyAdmission;
      for (let step = 0; step < 10_000; step++) {
        random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
        state = transitionAdmission(state, events[random % events.length]!, limits);
        assertInvariants(state, maxTotal);
      }
    }
  });

  it("releases a quarantined short lane after launcher termination but retains its checkout fence", () => {
    const limits = { maxTotal: 3, maxShort: 2, reapReserve: 1 };
    const events: ReadonlyArray<AdmissionEvent> = [
      choices[0]!,
      { type: "dispatch", id: 1 },
      { type: "unknown", id: 1 },
      { type: "enqueue", id: 2, kind: "short-bg", checkout: "b" },
      choices[1]!,
    ];
    const state = events.reduce<AdmissionState>(
      (state, event) => transitionAdmission(state, event, limits),
      emptyAdmission,
    );
    assert.isUndefined(nextAdmission(state, limits));
    const terminated = transitionAdmission(state, { type: "release-ticket", id: 1 }, limits);
    assert.isTrue(checkoutQuarantined(terminated, "a"));
    assert.strictEqual(nextAdmission(terminated, limits), 2);
  });

  it("reclaims the leader's slot but keeps its checkout fenced until stopped", () => {
    const limits = { maxTotal: 1, maxShort: 1, reapReserve: 0 };
    let state = emptyAdmission;
    const send = (event: AdmissionEvent) => {
      state = transitionAdmission(state, event, limits);
    };
    send(choices[0]!);
    send({ type: "dispatch", id: 1 });
    send({ type: "ack", id: 1 });
    send({ type: "unknown", id: 1 });
    send(choices[1]!);
    send(choices[2]!);
    assert.isUndefined(nextAdmission(state, limits));
    send({ type: "reclaim-slot", id: 1 });
    assert.isTrue(checkoutQuarantined(state, "a"));
    assert.strictEqual(nextAdmission(state, limits), 3);
    send({ type: "stopped", id: 1 });
    assert.isFalse(checkoutQuarantined(state, "a"));
    assert.strictEqual(nextAdmission(state, limits), 2);
  });

  it("reserves an emergency reaper when normal slots and a quarantined reaper fill the budget", () => {
    const limits = { maxTotal: 3, maxShort: 2, reapReserve: 1 };
    let state = emptyAdmission;
    const send = (event: AdmissionEvent) => {
      state = transitionAdmission(state, event, limits);
    };
    for (const [id, kind] of [
      [1, "live-session"],
      [2, "short-fg"],
      [3, "reaper"],
    ] as const) {
      send({ type: "enqueue", id, kind });
      send({ type: "dispatch", id });
      send({ type: "ack", id });
    }
    send({ type: "enqueue", id: 4, kind: "reaper" });
    assert.isUndefined(nextAdmission(state, limits));
    send({ type: "unknown", id: 3 });
    assert.strictEqual(nextAdmission(state, limits), 4);
    send({ type: "dispatch", id: 4 });
    send({ type: "ack", id: 4 });
    send({ type: "enqueue", id: 5, kind: "short-fg" });
    send({ type: "enqueue", id: 6, kind: "reaper" });
    assert.isUndefined(nextAdmission(state, limits));
    send({ type: "stopped", id: 1 });
    assert.isUndefined(nextAdmission(state, limits), "the isolated reaper is still charged");
    send({ type: "stopped", id: 3 });
    assert.strictEqual(nextAdmission(state, limits), 5);
  });

  it.effect("cancels before dispatch and fences a late ACK until confirmed stopped", () =>
    Effect.gen(function* () {
      const limits = { maxTotal: 1, maxShort: 1, reapReserve: 0 };
      let state = emptyAdmission;
      const send = (event: AdmissionEvent) => {
        state = transitionAdmission(state, event, limits);
      };
      send(choices[0]!);
      send({ type: "cancel", id: 1 });
      send({ type: "dispatch", id: 1 });
      assert.strictEqual(state.ticket, null);

      const ack = yield* Deferred.make<void>();
      send(choices[0]!);
      send({ type: "dispatch", id: 1 });
      const caller = yield* Deferred.await(ack).pipe(
        Effect.timeoutOption("1 second"),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(caller);
      send({ type: "unknown", id: 1 });
      send(choices[1]!);
      yield* Deferred.succeed(ack, undefined);
      send({ type: "ack", id: 1 });
      assert.isTrue(checkoutQuarantined(state, "a"));
      assert.isUndefined(nextAdmission(state, limits));
      send({ type: "stopped", id: 1 });
      assert.strictEqual(nextAdmission(state, limits), 2);
    }),
  );
});
