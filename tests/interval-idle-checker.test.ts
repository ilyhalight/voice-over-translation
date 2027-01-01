import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

import { IntervalIdleChecker } from "../src/utils/intervalIdleChecker";

type FakeDocument = EventTarget & {
  hidden: boolean;
  visibilityState: string;
};

// the checker only reads `hidden` and listens to `visibilitychange`
function stubDocument(): FakeDocument {
  const fakeDocument = Object.assign(new EventTarget(), {
    hidden: false,
    visibilityState: "visible",
  });
  vi.stubGlobal("document", fakeDocument);
  return fakeDocument;
}

function setHidden(fakeDocument: FakeDocument, hidden: boolean): void {
  fakeDocument.hidden = hidden;
  fakeDocument.visibilityState = hidden ? "hidden" : "visible";
  fakeDocument.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("IntervalIdleChecker polling cost", () => {
  test("does not poll while nobody is subscribed", () => {
    const checker = new IntervalIdleChecker();
    checker.start();
    assert.equal(vi.getTimerCount(), 0, "no subscribers, no timer");

    const unsubscribe = checker.subscribe(() => {});
    assert.equal(vi.getTimerCount(), 1);

    unsubscribe();
    assert.equal(vi.getTimerCount(), 0, "timer released with last subscriber");
    checker.destroy();
  });

  test("backs the poll rate off to 1s once idle and restores it on activity", () => {
    const checker = new IntervalIdleChecker();
    let ticks = 0;
    checker.subscribe(() => {
      ticks += 1;
    });
    checker.start();
    assert.equal(ticks, 1, "start tick");

    vi.advanceTimersByTime(249);
    assert.equal(ticks, 1, "active rate is 250ms");
    vi.advanceTimersByTime(1);
    assert.equal(ticks, 2);

    // the first tick is already past idleAfterMs, so the next poll waits 1s
    vi.advanceTimersByTime(999);
    assert.equal(ticks, 2, "idle rate is 1000ms");
    vi.advanceTimersByTime(1);
    assert.equal(ticks, 3);

    checker.markActivity();
    vi.advanceTimersByTime(249);
    assert.equal(ticks, 3, "activity restores the 250ms rate");
    vi.advanceTimersByTime(1);
    assert.equal(ticks, 4);
    checker.destroy();
  });

  test("keeps exactly one timer armed across mode flips", () => {
    const checker = new IntervalIdleChecker();
    checker.subscribe(() => {});
    checker.start();
    for (let i = 0; i < 5; i += 1) {
      vi.advanceTimersByTime(1000);
      checker.markActivity();
      assert.equal(vi.getTimerCount(), 1, "never leaks a timer");
    }
    checker.destroy();
    assert.equal(vi.getTimerCount(), 0);
  });

  test("still delivers immediate ticks when the poll is slow", async () => {
    const checker = new IntervalIdleChecker();
    let ticks = 0;
    checker.subscribe(() => {
      ticks += 1;
    });
    checker.start();
    vi.advanceTimersByTime(5000);
    const baseline = ticks;

    checker.requestImmediateTick();
    await Promise.resolve();
    assert.equal(ticks, baseline + 1, "immediate tick is not throttled");

    checker.requestImmediateTick();
    checker.requestImmediateTick();
    await Promise.resolve();
    assert.equal(ticks, baseline + 2, "repeated requests coalesce");
    checker.destroy();
  });

  test("honours explicit profile overrides", () => {
    const checker = new IntervalIdleChecker({
      profile: { checkIntervalMs: 100, idleAfterMs: 50, idleIntervalMs: 400 },
    });
    let ticks = 0;
    checker.subscribe(() => {
      ticks += 1;
    });
    checker.start();
    assert.equal(ticks, 1);

    vi.advanceTimersByTime(99);
    assert.equal(ticks, 1, "custom active rate is 100ms");
    vi.advanceTimersByTime(1);
    assert.equal(ticks, 2);

    vi.advanceTimersByTime(399);
    assert.equal(ticks, 2, "custom idle rate is 400ms");
    vi.advanceTimersByTime(1);
    assert.equal(ticks, 3);
    checker.destroy();
  });
});

describe("IntervalIdleChecker dormancy", () => {
  test("stops polling when no subscriber reports pending work", async () => {
    // a huge idleAfterMs keeps the mode active, so dormancy is the only switch here
    const checker = new IntervalIdleChecker({
      profile: { idleAfterMs: 60000 },
    });
    let pending = false;
    let ticks = 0;
    checker.subscribe(
      () => {
        ticks += 1;
      },
      { hasPendingWork: () => pending },
    );
    checker.start();

    assert.equal(vi.getTimerCount(), 0, "dormant while nothing is pending");
    assert.equal(ticks, 1, "only the start tick runs");

    pending = true;
    checker.markActivity();
    assert.equal(vi.getTimerCount(), 1, "pending work re-arms the timer");
    vi.advanceTimersByTime(250);
    assert.equal(ticks, 2, "ticks resume while work is pending");

    pending = false;
    vi.advanceTimersByTime(250);
    assert.equal(ticks, 3, "one trailing tick drains the work");
    assert.equal(vi.getTimerCount(), 0, "then it goes dormant again");

    checker.requestImmediateTick();
    await Promise.resolve();
    assert.equal(ticks, 4, "immediate ticks still work while dormant");
    checker.destroy();
  });

  test("keeps polling for subscribers that declare no predicate", () => {
    const checker = new IntervalIdleChecker();
    let ticks = 0;
    checker.subscribe(() => {
      ticks += 1;
    });
    checker.start();
    assert.equal(vi.getTimerCount(), 1, "legacy subscribers keep polling");
    vi.advanceTimersByTime(250);
    assert.equal(ticks, 2);
    checker.destroy();
  });

  test("does not poll a hidden document and resumes when visible", async () => {
    const fakeDocument = stubDocument();
    const removeListener = vi.spyOn(fakeDocument, "removeEventListener");
    // a huge idleAfterMs keeps the mode active, so visibility is the only switch here
    const checker = new IntervalIdleChecker({
      profile: { idleAfterMs: 60000 },
    });
    const modes: string[] = [];
    let ticks = 0;
    checker.subscribe(
      (ctx) => {
        ticks += 1;
        modes.push(ctx.mode);
      },
      { hasPendingWork: () => true },
    );
    checker.start();
    assert.equal(vi.getTimerCount(), 1, "polls a visible document");
    assert.equal(modes.at(-1), "active");

    setHidden(fakeDocument, true);
    await Promise.resolve();
    assert.equal(vi.getTimerCount(), 0, "hidden document drops the timer");
    assert.equal(modes.at(-1), "hidden");

    const hiddenTicks = ticks;
    vi.advanceTimersByTime(5000);
    assert.equal(ticks, hiddenTicks, "no interval ticks while hidden");
    assert.equal(vi.getTimerCount(), 0, "still no timer after a long wait");

    setHidden(fakeDocument, false);
    await Promise.resolve();
    assert.equal(vi.getTimerCount(), 1, "visible document polls again");
    const visibleTicks = ticks;
    vi.advanceTimersByTime(249);
    assert.equal(ticks, visibleTicks, "active rate is back");
    vi.advanceTimersByTime(1);
    assert.equal(ticks, visibleTicks + 1, "interval ticks resume");
    assert.equal(modes.at(-1), "active");

    checker.destroy();
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(
      removeListener.mock.calls.filter(([type]) => type === "visibilitychange")
        .length,
      1,
      "unsubscribes on destroy",
    );
  });
});
