import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AUTO_CHECK_TICK_MS, autoCheckDue } from "../../src/journal/resolver";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 7, 9);

describe("autoCheckDue", () => {
  it("is due once the interval has passed since the last check", () => {
    assert.equal(autoCheckDue(T0 + 6 * H, T0, 6), true);
    assert.equal(autoCheckDue(T0 + 7 * H, T0, 6), true);
  });
  it("isn't due a moment before", () => {
    assert.equal(autoCheckDue(T0 + 6 * H - 1, T0, 6), false);
    assert.equal(autoCheckDue(T0, T0, 6), false);
  });
  it("follows a changed setting without a restart", () => {
    // Three hours after the last check: not due at 6 hours, due as soon as it's lowered to 2.
    const now = T0 + 3 * H;
    assert.equal(autoCheckDue(now, T0, 6), false);
    assert.equal(autoCheckDue(now, T0, 2), true);
    // Raised to 12: waits again.
    assert.equal(autoCheckDue(now, T0, 12), false);
  });
  it("takes fractions of an hour", () => {
    assert.equal(autoCheckDue(T0 + 30 * 60_000, T0, 0.5), true);
    assert.equal(autoCheckDue(T0 + 29 * 60_000, T0, 0.5), false);
  });
  it("never runs when off or set to nonsense", () => {
    for (const h of [0, -1, NaN, Infinity, -Infinity]) assert.equal(autoCheckDue(T0 + 1000 * H, T0, h), false, String(h));
  });
  it("is asked often enough for any setting of a minute or more", () => {
    assert.ok(AUTO_CHECK_TICK_MS <= 60_000);
  });
});
