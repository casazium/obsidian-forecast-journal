import { FakeApp, KB, at, forecast, host, kalshiMarket, manifold, ok, routes } from "../helpers";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { Notice, __requests, __setRequestHandler } from "obsidian";
import {
  EventAnswer, MAX_PICKED, MarketEvent, OTHER, answerChoices, biggestMove, carryOver, defaultPicks, describeEvent, eventOptions,
  eventProblem, eventResolution, keepPicks, marketProbs, roundToOne, savedMultiMessage,
} from "../../src/journal/events";
import { checkEvent, lookupEvent } from "../../src/journal/markets";
import { formatPoint, parsePoint } from "../../src/journal/history";
import { MAX_OPTIONS, fromFrontmatter, parseOptionMarkets } from "../../src/journal/schema";
import { scoreOne, summarize, timeWeighted } from "../../src/journal/scoring";
import { createForecast, forecastForFile, resolveMulti, updateMulti } from "../../src/journal/store";
import { checkAllResolutions } from "../../src/journal/resolver";
import { needsAttention } from "../../src/journal/attention";
import { buildChartModel } from "../../src/journal/chart-model";
import { forecastTable, historyTable, FORECAST_COLUMNS } from "../../src/journal/export";

afterEach(() => { __setRequestHandler(null); Notice.log.length = 0; });

const close = (got: number | undefined, want: number, eps = 1e-9) =>
  assert.ok(got !== undefined && Math.abs(got - want) < eps, `got ${got}, want ${want}`);
const closeAll = (got: number[] | undefined, want: number[], eps = 1e-9) => {
  assert.ok(got, "expected numbers");
  assert.equal(got.length, want.length);
  got.forEach((g, i) => close(g, want[i], eps));
};

const a = (id: string, p: number | undefined, state: EventAnswer["state"] = "open", name = id): EventAnswer => ({ id, name, p, state });
const ev = (answers: EventAnswer[], exclusive = true): MarketEvent => ({ spec: { provider: "kalshi", id: "KXEV" }, title: "Who wins?", exclusive, answers });

// ---------- pure event logic ----------

describe("eventProblem", () => {
  it("accepts an exclusive event with two answers still trading", () => {
    assert.equal(eventProblem(ev([a("A", 0.5), a("B", 0.5)])), undefined);
  });
  it("refuses events where several answers can win", () => {
    assert.match(eventProblem(ev([a("A", 0.5), a("B", 0.5)], false))!, /More than one answer/);
  });
  it("refuses events with fewer than two answers trading", () => {
    for (const answers of [[], [a("A", 0.5)], [a("A", 0.5), a("B", 0, "no")], [a("A", 1, "yes"), a("B", 0, "no")]]) {
      assert.match(eventProblem(ev(answers))!, /fewer than two answers/);
    }
  });
});

describe("answerChoices and defaultPicks", () => {
  const e = ev([a("C", 0.2, "open", "Carol"), a("A", 0.5, "open", "Alice"), a("X", 0, "no", "Xavier"), a("U", undefined, "open", "Uma"), a("B", 0.2, "open", "Bob")]);
  it("lists answers still trading, most likely first, ties by name, unpriced last", () => {
    assert.deepEqual(answerChoices(e).map((c) => c.id), ["A", "B", "C", "U"]);
  });
  it("lists them alphabetically in blind mode, so the order gives nothing away", () => {
    assert.deepEqual(answerChoices(e, true).map((c) => c.name), ["Alice", "Bob", "Carol", "Uma"]);
  });
  it("puts every unpriced answer after the priced ones, by name", () => {
    const u = ev([a("Z", undefined), a("Y", undefined), a("X", 0.1)]);
    assert.deepEqual(answerChoices(u).map((c) => c.id), ["X", "Y", "Z"]);
  });
  it("starts with the most likely answers ticked", () => assert.deepEqual(defaultPicks(e), ["A", "B", "C", "U"]));
  it("ticks at most MAX_PICKED, leaving one option for Other", () => {
    assert.equal(MAX_PICKED, MAX_OPTIONS - 1);
    const many = ev(Array.from({ length: 20 }, (_, i) => a(`M${i}`, (20 - i) / 100)));
    assert.deepEqual(defaultPicks(many), ["M0", "M1", "M2", "M3", "M4", "M5", "M6"]);
  });
  it("keeps earlier picks that still trade, in choice order, capped", () => {
    assert.deepEqual(keepPicks(e, ["U", "X", "gone", "A"]), ["A", "U"]);
    assert.deepEqual(keepPicks(e, ["U", "A"], true), ["A", "U"]);
    const many = ev(Array.from({ length: 10 }, (_, i) => a(`M${i}`, 0.05)));
    assert.equal(keepPicks(many, many.answers.map((x) => x.id)).length, MAX_PICKED);
  });
});

describe("roundToOne", () => {
  it("rounds to 4 places and nudges the largest so they sum to exactly 1", () => {
    const r = roundToOne([1 / 3, 1 / 3, 1 / 3]);
    assert.deepEqual(r, [0.3334, 0.3333, 0.3333]);
    assert.equal(r.reduce((x, y) => x + y, 0), 1);
  });
  it("leaves exact values alone", () => assert.deepEqual(roundToOne([0.5, 0.25, 0.25]), [0.5, 0.25, 0.25]));
});

describe("eventOptions", () => {
  const e = ev([a("A", 0.5, "open", "Alice"), a("B", 0.3, "open", "Bob"), a("C", 0.1, "open", "Carol"), a("Z", 0, "no", "Zed")]);
  it("names the picked answers in order, then Other for the rest", () => {
    assert.deepEqual(eventOptions(e, ["B", "A"]), { options: ["Bob", "Alice", OTHER], optionMarkets: ["B", "A", ""] });
  });
  it("leaves Other out when every answer still trading is picked", () => {
    assert.deepEqual(eventOptions(e, ["A", "B", "C"]), { options: ["Alice", "Bob", "Carol"], optionMarkets: ["A", "B", "C"] });
  });
  it("ignores a repeated pick", () => assert.deepEqual(eventOptions(e, ["A", "A"]), { options: ["Alice", OTHER], optionMarkets: ["A", ""] }));
  it("keeps one picked answer when Other makes a second option", () => {
    assert.deepEqual(eventOptions(e, ["A"]), { options: ["Alice", OTHER], optionMarkets: ["A", ""] });
  });
  it("calls the catch-all 'Any other' when an answer is itself called Other", () => {
    const pm = ev([a("o", 0.1, "open", "Other"), a("x", 0.5, "open", "X"), a("y", 0.4, "open", "Y")]);
    assert.deepEqual(eventOptions(pm, ["o", "x"]), { options: ["Other", "X", "Any other"], optionMarkets: ["o", "x", ""] });
  });
  it("makes repeated names unique (ignoring case), and falls back to the id for a blank name", () => {
    const dup = ev([a("1", 0.3, "open", "Smith"), a("2", 0.3, "open", "smith"), a("3", 0.2, "open", "  "), a("4", 0.2, "open", "Lee")]);
    assert.deepEqual((eventOptions(dup, ["1", "2", "3"]) as { options: string[] }).options, ["Smith", "smith (2)", "3", OTHER]);
  });
  it("refuses no picks, too many, unknown answers, and a single pick with nothing else", () => {
    assert.match(eventOptions(e, []) as string, /at least one/);
    const many = ev(Array.from({ length: 10 }, (_, i) => a(`M${i}`, 0.05)));
    assert.match(eventOptions(many, many.answers.slice(0, MAX_PICKED + 1).map((x) => x.id)) as string, /at most 7/);
    assert.match(eventOptions(e, ["A", "nope"]) as string, /isn't in this event/);
    const two = ev([a("A", 0.5), a("B", 0.5)]);
    assert.deepEqual(eventOptions(two, ["A"]), { options: ["A", OTHER], optionMarkets: ["A", ""] });
    const one = ev([a("A", 0.5), a("B", 0, "no")]);
    assert.match(eventOptions(one, ["A"]) as string, /at least two/);
  });
});

describe("marketProbs", () => {
  it("uses each picked answer's price, with Other taking what's left", () => {
    const e = ev([a("A", 0.5), a("B", 0.3), a("C", 0.1)]);
    closeAll(marketProbs(e, ["A", "B", ""]), [0.5, 0.3, 0.2]);
  });
  it("scales prices down when the event's add up to more than 100%", () => {
    const e = ev([a("A", 0.6), a("B", 0.3), a("C", 0.3)]);
    closeAll(marketProbs(e, ["A", "B", ""]), [0.5, 0.25, 0.25]);
  });
  it("gives Other nothing when the picked answers already reach 100%", () => {
    const e = ev([a("A", 0.7), a("B", 0.3), a("C", 0)]);
    closeAll(marketProbs(e, ["A", "B", ""]), [0.7, 0.3, 0]);
  });
  it("counts an unpriced answer you didn't pick as nothing", () => {
    const e = ev([a("A", 0.6), a("B", undefined), a("C", 0.2)]);
    closeAll(marketProbs(e, ["A", ""]), [0.6, 0.4]);
  });
  it("ignores settled answers in the total", () => {
    const e = ev([a("A", 0.6), a("B", 0.4), a("Z", 1, "yes")]);
    closeAll(marketProbs(e, ["A", ""]), [0.6, 0.4]);
  });
  it("scales the picked prices to 100% when there's no Other", () => {
    const e = ev([a("A", 0.5), a("B", 0.3)]);
    closeAll(marketProbs(e, ["A", "B"]), [0.625, 0.375]);
  });
  it("always sums to exactly 1", () => {
    const e = ev([a("A", 1 / 3), a("B", 1 / 3), a("C", 1 / 3)]);
    assert.equal(marketProbs(e, ["A", "B", "C"])!.reduce((x, y) => x + y, 0), 1);
  });
  it("has no answer when a picked answer has no price, is missing, or is out of range", () => {
    assert.equal(marketProbs(ev([a("A", undefined), a("B", 0.5)]), ["A", ""]), undefined);
    assert.equal(marketProbs(ev([a("A", 0.5)]), ["gone", ""]), undefined);
    assert.equal(marketProbs(ev([a("A", 1.5), a("B", 0.1)]), ["A", ""]), undefined);
    assert.equal(marketProbs(ev([a("A", NaN), a("B", 0.1)]), ["A", ""]), undefined);
  });
  it("has no answer when nothing is priced and there's no Other", () => {
    assert.equal(marketProbs(ev([a("A", 0), a("B", 0)]), ["A", "B"]), undefined);
  });
});

describe("eventResolution", () => {
  const ids = ["A", "B", ""];
  it("is the option whose answer settled YES", () => {
    assert.deepEqual(eventResolution(ev([a("A", 0, "no"), a("B", 1, "yes"), a("C", 0, "open")]), ids), { winner: 1 });
  });
  it("is Other when an answer you didn't pick won", () => {
    assert.deepEqual(eventResolution(ev([a("A", 0, "no"), a("B", 0, "no"), a("C", 1, "yes")]), ids), { winner: 2 });
  });
  it("is Other when every answer settled NO (none of them)", () => {
    assert.deepEqual(eventResolution(ev([a("A", 0, "no"), a("B", 0, "no"), a("C", 0, "no")]), ids), { winner: 2 });
  });
  it("is void when every answer was voided", () => {
    assert.deepEqual(eventResolution(ev([a("A", undefined, "void"), a("B", undefined, "void")]), ids), { result: "void" });
  });
  it("is void when the winner has no option (no Other)", () => {
    assert.deepEqual(eventResolution(ev([a("A", 0, "no"), a("B", 0, "no"), a("NEW", 1, "yes")]), ["A", "B"]), { result: "void" });
    assert.deepEqual(eventResolution(ev([a("A", 0, "no"), a("B", 0, "no")]), ["A", "B"]), { result: "void" });
  });
  it("stays open while any answer trades, and when there's no answer at all", () => {
    assert.equal(eventResolution(ev([a("A", 0, "no"), a("B", 0.4)]), ids), null);
    assert.equal(eventResolution(ev([]), ids), null);
  });
  it("stays open (for you to sort out) if more than one answer settled YES", () => {
    assert.equal(eventResolution(ev([a("A", 1, "yes"), a("B", 1, "yes")]), ids), null);
  });
  it("counts a mix of NO and void as none of them", () => {
    assert.deepEqual(eventResolution(ev([a("A", 0, "no"), a("B", undefined, "void")]), ids), { winner: 2 });
  });
});

describe("biggestMove", () => {
  it("finds the option that moved most, up or down", () => {
    assert.deepEqual(biggestMove([0.5, 0.3, 0.2], [0.45, 0.45, 0.1]), { i: 1, delta: 0.15000000000000002 });
    const down = biggestMove([0.5, 0.3, 0.2], [0.2, 0.4, 0.4])!;
    assert.equal(down.i, 0);
    close(down.delta, -0.3);
  });
  it("has nothing to compare when the lengths differ or there are none", () => {
    assert.equal(biggestMove([0.5, 0.5], [1]), undefined);
    assert.equal(biggestMove([], []), undefined);
  });
});

describe("messages", () => {
  it("describes the event", () => {
    const e = { ...ev([a("A", 0.5), a("B", 0.4), a("C", 0, "no")]), endDate: "2027-01-31" };
    assert.equal(describeEvent(e), "Kalshi event: Who wins? · 2 answers trading · ends 2027-01-31");
    assert.equal(describeEvent({ ...ev([a("A", 0.5)]), spec: { provider: "polymarket", id: "x" } }), "Polymarket event: Who wins? · 1 answer trading");
  });
  it("says where the market was after saving, or just how many options", () => {
    assert.equal(savedMultiMessage(["A", "B"], [0.6, 0.4]), "Forecast saved: 2 options (market: A 60%, B 40%)");
    assert.equal(savedMultiMessage(["A", "B"], [0.6, 0.4], true), "Forecast saved. The market had A 60%, B 40%.");
    assert.equal(savedMultiMessage(["A", "B"], undefined), "Forecast saved: 2 options");
    assert.equal(savedMultiMessage(["A", "B"], [1]), "Forecast saved: 2 options");
  });
  it("keeps typed probabilities by option name when the picks change", () => {
    assert.deepEqual(carryOver([{ name: "Alice", p: "40" }, { name: "Other", p: "60" }], ["Bob", "alice", "Other"]),
      [{ name: "Bob", p: "" }, { name: "alice", p: "40" }, { name: "Other", p: "60" }]);
    assert.deepEqual(carryOver([], ["A"]), [{ name: "A", p: "" }]);
  });
});

// ---------- note format ----------

describe("history entries with the market's probability per option", () => {
  const t = at("2026-12-08 10:00");
  it("round-trip", () => {
    const pt = { t, p: 0.5, ps: [0.5, 0.3, 0.2], ms: [0.45, 0.35, 0.2] };
    assert.equal(formatPoint(pt), "2026-12-08 10:00 · me 50% / 30% / 20% · mkt 45% / 35% / 20%");
    assert.deepEqual(parsePoint(formatPoint(pt)), pt);
  });
  it("write no market part when it doesn't fit the options", () => {
    assert.equal(formatPoint({ t, p: 0.5, ps: [0.5, 0.5], ms: [1] }), "2026-12-08 10:00 · me 50% / 50%");
  });
  it("drop a market part with the wrong count or a value out of range, keeping yours", () => {
    for (const s of ["me 50% / 50% · mkt 40%", "me 50% / 50% · mkt 40% / 30% / 30%", "me 50% / 50% · mkt 40% / 160%"]) {
      assert.deepEqual(parsePoint(`2026-12-08 10:00 · ${s}`), { t, p: 0.5, ps: [0.5, 0.5] }, s);
    }
  });
  it("drop a list as a yes/no market price, keeping yours", () => {
    assert.deepEqual(parsePoint("2026-12-08 10:00 · me 30% · mkt 40% / 60%"), { t, p: 0.3 });
    assert.deepEqual(parsePoint("2026-12-08 10:00 · me 30% · mkt 40%"), { t, p: 0.3, m: 0.4 });
  });
});

describe("parseOptionMarkets", () => {
  it("takes one market per option, with at most one blank for Other", () => {
    assert.deepEqual(parseOptionMarkets(["A", "B", ""], 3), ["A", "B", ""]);
    assert.deepEqual(parseOptionMarkets([" A ", null], 2), ["A", ""]);
    assert.deepEqual(parseOptionMarkets(["A", "B"], 2), ["A", "B"]);
  });
  it("refuses a wrong count, non-text, two blanks, no markets at all, or a repeated market", () => {
    for (const [v, n] of [[undefined, 2], ["A", 1], [["A"], 2], [["A", 5], 2], [["A", "", ""], 3], [["", ""], 2], [["A", "A"], 2], [["A", {}], 2]] as const) {
      assert.equal(parseOptionMarkets(v, n), undefined, JSON.stringify(v));
    }
  });
});

const LINKED = {
  question: "Next Pope?", market: "kalshi:KXNEWPOPE-70", options: ["Parolin", "Tagle", "Other"],
  option_markets: ["KXNEWPOPE-70-PPAR", "KXNEWPOPE-70-LANT", ""], forecast: [0.2, 0.1, 0.7], market_p: [0.05, 0.07, 0.88],
};

describe("linked multiple-choice notes", () => {
  it("read the event, the market behind each option and the market's probabilities", () => {
    const f = forecast({ ...LINKED, market_p_initial: [0.1, 0.1, 0.8], forecast_initial: [0.3, 0.1, 0.6], blind: true });
    assert.deepEqual(f.market, { provider: "kalshi", id: "KXNEWPOPE-70", outcome: undefined });
    assert.deepEqual(f.optionMarkets, LINKED.option_markets);
    assert.deepEqual(f.marketProbs, [0.05, 0.07, 0.88]);
    assert.deepEqual(f.marketProbsInitial, [0.1, 0.1, 0.8]);
    assert.equal(f.blind, true);
  });
  it("aren't linked without valid option markets: no market, no market prices, no blind", () => {
    for (const bad of [{ option_markets: undefined }, { option_markets: ["X", "Y"] }, { market: "nonsense" }, { market: "manifold:slug", option_markets: ["a1", "", ""] }]) {
      const f = forecast({ ...LINKED, ...bad, blind: true, history: ["2026-12-08 10:00 · me 20% / 10% / 70% · mkt 5% / 7% / 88%"] });
      assert.equal(f.market, undefined, JSON.stringify(bad));
      assert.equal(f.optionMarkets, undefined);
      assert.equal(f.marketProbs, undefined);
      assert.equal(f.blind, undefined);
      assert.equal(f.history[0].ms, undefined);
    }
  });
  it("read a Manifold multiple choice question as the event, its answers' ids as the option markets", () => {
    const f = forecast({ ...LINKED, market: "manifold:next-pope", option_markets: ["a1", "a2", ""] });
    assert.deepEqual(f.market, { provider: "manifold", id: "next-pope", outcome: undefined });
    assert.deepEqual(f.optionMarkets, ["a1", "a2", ""]);
    assert.deepEqual(f.marketProbs, [0.05, 0.07, 0.88]);
  });
  it("ignore market probabilities that don't fit the options", () => {
    assert.equal(forecast({ ...LINKED, market_p: [0.5, 0.5] }).marketProbs, undefined);
    assert.equal(forecast({ ...LINKED, market_p: [0.5, 0.5, 0.5] }).marketProbs, undefined);
    assert.equal(forecast({ ...LINKED, market_p: 0.4 }).marketProbs, undefined);
  });
  it("keep the market part of stored history", () => {
    const f = forecast({ ...LINKED, history: ["2026-12-08 10:00 · me 20% / 10% / 70% · mkt 5% / 7% / 88%"] });
    assert.deepEqual(f.history[0].ms, [0.05, 0.07, 0.88]);
  });
  it("rebuild history with the market's probabilities when there is none stored", () => {
    const f = forecast({ ...LINKED, forecast_initial: [0.3, 0.1, 0.6], market_p_initial: [0.1, 0.1, 0.8], created: "2026-12-01", updated: "2026-12-05 09:00" });
    assert.deepEqual(f.history.map((h) => h.ms), [[0.1, 0.1, 0.8], [0.05, 0.07, 0.88]]);
    const one = forecast({ ...LINKED, created: "2026-12-01" });
    assert.deepEqual(one.history.map((h) => h.ms), [[0.05, 0.07, 0.88]]);
    const undated = forecast({ ...LINKED });
    assert.deepEqual(undated.history.map((h) => [h.t, h.ms]), [[0, [0.05, 0.07, 0.88]]]);
  });
  it("leave unlinked multiple choice as it was", () => {
    const f = fromFrontmatter("F/x.md", "x", { type: "forecast", options: ["A", "B"], forecast: [0.5, 0.5] })!;
    assert.equal(f.market, undefined);
    assert.ok(!("marketProbs" in f) && !("optionMarkets" in f));
  });
});

// ---------- scoring ----------

describe("scoring a linked multiple-choice forecast", () => {
  const resolved = (extra: Record<string, unknown> = {}) => forecast({
    ...LINKED, result: "Other", resolved_at: "2026-12-11 10:00",
    history: ["2026-12-01 10:00 · me 20% / 10% / 70% · mkt 10% / 10% / 80%", "2026-12-06 10:00 · me 10% / 10% / 80% · mkt 5% / 7% / 88%"],
    ...extra,
  });
  it("scores the market on the same intervals as you", () => {
    const tw = timeWeighted(resolved());
    // Each point held 5 days. You: (0.07 + 0.03)/2 · ½ ... computed in full below.
    const you1 = (0.2 ** 2 + 0.1 ** 2 + 0.3 ** 2) / 2, you2 = (0.1 ** 2 + 0.1 ** 2 + 0.2 ** 2) / 2;
    const mk1 = (0.1 ** 2 + 0.1 ** 2 + 0.2 ** 2) / 2, mk2 = (0.05 ** 2 + 0.07 ** 2 + 0.12 ** 2) / 2;
    close(tw.you, (you1 + you2) / 2);
    close(tw.market, (mk1 + mk2) / 2);
    close(tw.logMarket, (-Math.log(0.8) - Math.log(0.88)) / 2);
  });
  it("counts in you vs the market, in both scoring modes", () => {
    for (const mode of ["time", "latest"] as const) {
      const s = summarize([resolved()], mode);
      assert.equal(s.h2hN, 1, mode);
      assert.ok(s.marketH2H! > 0);
    }
    const latest = scoreOne(resolved(), "latest")!;
    close(latest.market, (0.05 ** 2 + 0.07 ** 2 + 0.12 ** 2) / 2);
    close(latest.logMarket, -Math.log(0.88));
  });
  it("has no market score if any point lacks the market's probabilities", () => {
    const f = resolved({ history: ["2026-12-01 10:00 · me 20% / 10% / 70%", "2026-12-06 10:00 · me 10% / 10% / 80% · mkt 5% / 7% / 88%"] });
    assert.equal(scoreOne(f, "time")!.market, undefined);
    assert.equal(summarize([f], "time").h2hN, 0);
  });
  it("has no market score without market_p in latest mode", () => {
    assert.equal(scoreOne(resolved({ market_p: undefined }), "latest")!.market, undefined);
  });
});

// ---------- reading events ----------

const kEvent = (markets: unknown[], event: Record<string, unknown> = {}) =>
  ok({ event: { event_ticker: "KXEV-26", title: "Who wins?", mutually_exclusive: true, ...event }, markets });
const kMkt = (ticker: string, m: Record<string, unknown> = {}) => ({ ticker, yes_sub_title: ticker.slice(-1), yes_bid_dollars: "0.20", yes_ask_dollars: "0.20", ...m });
const K = { provider: "kalshi" as const, id: "KXEV-26" };

describe("lookupEvent: Kalshi", () => {
  it("reads the answers, their prices and states, and the earliest end date", async () => {
    routes({
      "/events/KXEV-26": kEvent([
        kMkt("KXEV-26-A", { yes_bid_dollars: "0.40", yes_ask_dollars: "0.44", expected_expiration_time: "2027-03-01T00:00:00Z" }),
        kMkt("KXEV-26-B", { result: "no", close_time: "2027-02-01T00:00:00Z" }),
        kMkt("KXEV-26-C", { result: "YES" }),
        kMkt("KXEV-26-D", { result: "voided", yes_sub_title: "" }),
        null, { ticker: "" },
      ]),
    });
    const e = await lookupEvent(K, KB);
    assert.equal(__requests[0], `${KB}/events/KXEV-26?with_nested_markets=false`);
    assert.deepEqual([e.spec, e.title, e.exclusive, e.endDate], [{ provider: "kalshi", id: "KXEV-26" }, "Who wins?", true, "2027-02-01"]);
    assert.deepEqual(e.answers.map((x) => [x.id, x.name, x.state]), [["KXEV-26-A", "A", "open"], ["KXEV-26-B", "B", "no"], ["KXEV-26-C", "C", "yes"], ["KXEV-26-D", "KXEV-26-D", "void"]]);
    close(e.answers[0].p, 0.42);
    assert.deepEqual(e.answers.slice(1).map((x) => x.p), [0, 1, undefined]);
  });
  it("names an answer by its ticker when it has no sub-title", async () => {
    routes({ "/events/": kEvent([{ ticker: "KXEV-26-Q", yes_bid_dollars: "0.2", yes_ask_dollars: "0.2" }]) });
    assert.equal((await lookupEvent(K, KB)).answers[0].name, "KXEV-26-Q");
  });
  it("isn't exclusive unless Kalshi says so", async () => {
    routes({ "/events/": kEvent([kMkt("KXEV-26-A")], { mutually_exclusive: false }) });
    assert.equal((await lookupEvent(K, KB)).exclusive, false);
    routes({ "/events/": kEvent([kMkt("KXEV-26-A")], { mutually_exclusive: undefined }) });
    assert.equal((await lookupEvent(K, KB)).exclusive, false);
  });
  it("uses the event ticker as the title when there's none, and copes with no markets", async () => {
    routes({ "/events/": ok({ event: { event_ticker: "KXEV-26" } }) });
    const e = await lookupEvent(K, KB);
    assert.deepEqual([e.title, e.answers, e.endDate], ["KXEV-26", [], undefined]);
  });
  it("follows a market ticker to its event", async () => {
    routes({ "/events/KXEV-26?": kEvent([kMkt("KXEV-26-A")]), "/events/": { status: 404 }, "/markets/KXEV-26-A": kalshiMarket({ ticker: "KXEV-26-A", event_ticker: "KXEV-26" }) });
    const e = await lookupEvent({ provider: "kalshi", id: "KXEV-26-A" }, KB);
    assert.equal(e.spec.id, "KXEV-26");
  });
  it("says not found when it's neither an event nor a market, or the market has no event", async () => {
    routes({});
    await assert.rejects(lookupEvent(K, KB), /Kalshi event "KXEV-26" not found/);
    routes({ "/events/": { status: 404 }, "/markets/": kalshiMarket({}) });
    await assert.rejects(lookupEvent(K, KB), /not found/);
  });
  it("passes other errors on", async () => {
    routes({ "/events/": { status: 429 } });
    await assert.rejects(lookupEvent(K, KB), /Rate limited/);
    routes({ "/events/": ok({}) });
    await assert.rejects(lookupEvent(K, KB), /Unexpected Kalshi response/);
    routes({ "/events/": ok(null) });
    await assert.rejects(lookupEvent(K, KB), /Unexpected Kalshi response/);
  });
});

/** A Manifold multiple choice question, as `GET /v0/slug/{slug}` returns it. */
const mfQ = (answers: unknown[], m: Record<string, unknown> = {}) => manifold({
  slug: "who-wins", question: "Who wins?", url: "https://manifold.markets/someone/who-wins", outcomeType: "MULTIPLE_CHOICE",
  probability: undefined, shouldAnswersSumToOne: true, closeTime: Date.UTC(2027, 1, 1, 12), answers, ...m,
});
const mfA = (id: string, probability: number | undefined, a: Record<string, unknown> = {}) => ({ id, text: id.toUpperCase(), probability, index: 0, isOther: false, ...a });
const MF = { provider: "manifold" as const, id: "who-wins" };

describe("lookupEvent: Manifold", () => {
  it("reads a multiple choice question's answers, their probabilities and the close date", async () => {
    routes({ "/v0/slug/who-wins": ok(mfQ([mfA("a1", 0.5), mfA("a2", 0.3), mfA("a3", 0.2, { text: "  Somebody else  ", isOther: true })])) });
    const e = await lookupEvent(MF, KB);
    assert.equal(__requests[0], "https://api.manifold.markets/v0/slug/who-wins");
    assert.deepEqual([e.spec, e.title, e.exclusive, e.endDate, e.url], [MF, "Who wins?", true, "2027-02-01", "https://manifold.markets/someone/who-wins"]);
    assert.deepEqual(e.answers, [{ id: "a1", name: "A1", state: "open", p: 0.5 }, { id: "a2", name: "A2", state: "open", p: 0.3 }, { id: "a3", name: "Somebody else", state: "open", p: 0.2 }]);
    assert.equal(eventProblem(e), undefined);
    assert.match(describeEvent(e), /^Manifold question: Who wins\? · 3 answers trading · ends 2027-02-01$/);
  });
  it("uses the slug Manifold returns, and the slug as the title when there's no question", async () => {
    routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.5)], { slug: "who-wins-2", question: undefined, closeTime: undefined, url: undefined })) });
    const e = await lookupEvent(MF, KB);
    assert.deepEqual([e.spec.id, e.title, e.endDate, e.url], ["who-wins-2", "who-wins-2", undefined, undefined]);
  });
  it("isn't exclusive when its answers don't have to add up to 100%", async () => {
    for (const v of [false, undefined, "true"]) {
      routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.5), mfA("a2", 0.9)], { shouldAnswersSumToOne: v })) });
      const e = await lookupEvent(MF, KB);
      assert.equal(e.exclusive, false, String(v));
      assert.match(eventProblem(e)!, /More than one answer to this question can win/);
    }
  });
  it("says so when fewer than two answers trade", async () => {
    routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.5), mfA("a2", 0.5, { resolution: "NO" })])) });
    assert.equal(eventProblem(await lookupEvent(MF, KB)), "This question has fewer than two answers still trading.");
  });
  it("leaves out answers without an id, names one by its id when it has no text, and drops unusable probabilities", async () => {
    routes({ "/v0/slug/": ok(mfQ([mfA("a1", 1.2), { text: "No id", probability: 0.2 }, mfA("", 0.1), null, mfA("a2", 0.3, { text: "" }), mfA("a3", Number.NaN), mfA("a4", 0, { text: 5 })])) });
    const e = await lookupEvent(MF, KB);
    assert.deepEqual(e.answers, [
      { id: "a1", name: "A1", state: "open" }, { id: "a2", name: "a2", state: "open", p: 0.3 }, { id: "a3", name: "A3", state: "open" }, { id: "a4", name: "a4", state: "open", p: 0 },
    ]);
  });
  it("copes with a question without answers", async () => {
    routes({ "/v0/slug/": ok(mfQ([], { answers: undefined })) });
    const e = await lookupEvent(MF, KB);
    assert.deepEqual(e.answers, []);
    assert.match(eventProblem(e)!, /fewer than two answers/);
  });
  it("reads the winner: the answer the question resolved to wins, the rest lose", async () => {
    routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.6), mfA("a2", 0.4)], { isResolved: true, resolution: "a2" })) });
    const e = await lookupEvent(MF, KB);
    assert.deepEqual(e.answers.map((a) => [a.state, a.p]), [["no", 0], ["yes", 1]]);
    assert.deepEqual(eventResolution(e, ["a1", ""]), { winner: 1 });
    assert.deepEqual(eventResolution(e, ["a2", ""]), { winner: 0 });
    assert.deepEqual(eventResolution(e, ["a1", "a2"]), { winner: 1 });
  });
  it("is void when cancelled, split between answers or resolved to probabilities", async () => {
    for (const r of ["CANCEL", "MKT", "CHOOSE_MULTIPLE", "cancel"]) {
      routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.6), mfA("a2", 0.4)], { isResolved: true, resolution: r })) });
      const e = await lookupEvent(MF, KB);
      assert.deepEqual(e.answers.map((a) => [a.state, a.p]), [["void", undefined], ["void", undefined]], r);
      assert.deepEqual(eventResolution(e, ["a1", ""]), { result: "void" }, r);
    }
  });
  it("leaves it open when the resolution names no answer it has, or it isn't resolved yet", async () => {
    for (const m of [{ isResolved: true, resolution: "gone" }, { isResolved: true, resolution: null }, { isResolved: false, resolution: "a1" }, { isResolved: true, resolution: "YES" }]) {
      routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.6), mfA("a2", 0.4)], m)) });
      const e = await lookupEvent(MF, KB);
      assert.deepEqual(e.answers.map((a) => a.state), ["open", "open"], JSON.stringify(m));
      assert.equal(eventResolution(e, ["a1", ""]), null);
    }
  });
  it("uses an answer's own resolution first (questions whose answers resolve one by one)", async () => {
    routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.6, { resolution: "YES" }), mfA("a2", 0.4, { resolution: "NO" }), mfA("a3", 0.1, { resolution: "CANCEL" }), mfA("a4", 0.1, { resolution: "MKT" }), mfA("a5", 0.2)], { shouldAnswersSumToOne: false })) });
    assert.deepEqual((await lookupEvent(MF, KB)).answers.map((a) => [a.id, a.state, a.p]), [["a1", "yes", 1], ["a2", "no", 0], ["a3", "void", undefined], ["a4", "void", undefined], ["a5", "open", 0.2]]);
    routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.6), mfA("a2", 0.4, { resolution: "NO" })], { isResolved: true, resolution: "a1" })) });
    assert.deepEqual((await lookupEvent(MF, KB)).answers.map((a) => a.state), ["yes", "no"]);
  });
  it("refuses yes/no and other kinds of question, saying what to do", async () => {
    routes({ "/v0/slug/": ok(manifold()) });
    await assert.rejects(lookupEvent(MF, KB), /That's a yes\/no Manifold question; set Kind to Yes\/no/);
    for (const [type, words] of [["PSEUDO_NUMERIC", "pseudo numeric"], ["POLL", "poll"], [undefined, "non-binary"]] as const) {
      routes({ "/v0/slug/": ok(manifold({ outcomeType: type })) });
      await assert.rejects(lookupEvent(MF, KB), new RegExp(`That's a ${words} question; only multiple choice Manifold questions can back a multiple-choice forecast`), String(type));
    }
  });
  it("says which question wasn't found, and passes other errors on", async () => {
    routes({});
    await assert.rejects(lookupEvent(MF, KB), /Manifold question "who-wins" not found/);
    routes({ "/v0/slug/": { status: 429 } });
    await assert.rejects(lookupEvent(MF, KB), /Rate limited/);
    for (const body of [null, {}, { question: "No slug" }]) {
      routes({ "/v0/slug/": ok(body) });
      await assert.rejects(lookupEvent(MF, KB), /Unexpected Manifold response/);
    }
  });
});

const gEvent = (markets: unknown[], e: Record<string, unknown> = {}) => ({ slug: "pm-event", title: "Who will win?", negRisk: true, endDate: "2027-06-30T12:00:00Z", markets, ...e });
const gMkt = (slug: string, m: Record<string, unknown> = {}) => ({ slug, groupItemTitle: slug.toUpperCase(), question: `Will ${slug} win?`, outcomePrices: '["0.3","0.7"]', closed: false, ...m });
const P = { provider: "polymarket" as const, id: "pm-event" };

describe("lookupEvent: Polymarket", () => {
  it("reads the answers, their prices and states", async () => {
    routes({
      "/events/slug/pm-event": ok(gEvent([
        gMkt("a", { bestBid: "0.40", bestAsk: "0.44", lastTradePrice: "0.9" }),
        gMkt("b", { bestBid: "0.1", bestAsk: "0.9", lastTradePrice: "0.25" }),
        gMkt("c"),
        gMkt("d", { closed: true, outcomePrices: '["1","0"]' }),
        gMkt("e", { closed: true, outcomePrices: '["0","1"]' }),
        gMkt("f", { closed: true, outcomePrices: '["0.5","0.5"]' }),
        gMkt("g", { closed: true, outcomePrices: '["0.6","0.4"]' }),
        gMkt("h", { archived: true }),
        gMkt("p", { active: false, closed: false, outcomePrices: undefined, bestBid: "0", bestAsk: "1" }),
        gMkt("q", { active: false }),
        gMkt("s", { active: false, closed: true, outcomePrices: '["0","1"]' }),
        gMkt("t", { active: true }),
        gMkt("i", { groupItemTitle: "" }),
        gMkt("j", { groupItemTitle: "", question: undefined }),
        { slug: "" }, null,
      ])),
    });
    const e = await lookupEvent(P, KB);
    assert.deepEqual([e.spec, e.title, e.exclusive, e.endDate, e.url], [{ provider: "polymarket", id: "pm-event" }, "Who will win?", true, "2027-06-30", "https://polymarket.com/event/pm-event"]);
    assert.deepEqual(e.answers.map((x) => [x.id, x.name, x.state]), [
      ["a", "A", "open"], ["b", "B", "open"], ["c", "C", "open"], ["d", "D", "yes"], ["e", "E", "no"], ["f", "F", "void"], ["g", "G", "open"],
      ["s", "S", "no"], ["t", "T", "open"], ["i", "Will i win?", "open"], ["j", "j", "open"],
    ]);
    close(e.answers[0].p, 0.42);
    close(e.answers[1].p, 0.25);
    close(e.answers[2].p, 0.3);
    assert.deepEqual(e.answers.slice(3, 6).map((x) => x.p), [1, 0, undefined]);
  });
  it("settles even while placeholder answers stay listed, inactive and open", async () => {
    routes({ "/events/slug/pm-event": ok(gEvent([
      gMkt("a", { closed: true, outcomePrices: '["0","1"]' }),
      gMkt("b", { closed: true, outcomePrices: '["1","0"]' }),
      gMkt("person-p", { active: false, outcomePrices: null }),
      gMkt("other", { active: false, groupItemTitle: "Other", outcomePrices: null }),
    ])) });
    const e = await lookupEvent(P, KB);
    assert.deepEqual(e.answers.map((x) => x.id), ["a", "b"]);
    assert.deepEqual(eventResolution(e, ["a", "b"]), { winner: 1 });
    assert.equal(eventProblem(e), "This event has fewer than two answers still trading.");
  });
  it("doesn't count placeholders as answers trading, or offer them", async () => {
    routes({ "/events/slug/pm-event": ok(gEvent([
      gMkt("a", { bestBid: "0.5", bestAsk: "0.52" }), gMkt("b", { bestBid: "0.3", bestAsk: "0.32" }),
      gMkt("person-p", { active: false, outcomePrices: null, bestBid: "0", bestAsk: "1" }),
    ])) });
    const e = await lookupEvent(P, KB);
    assert.equal(eventProblem(e), undefined);
    assert.deepEqual(answerChoices(e).map((x) => x.id), ["a", "b"]);
    assert.deepEqual(eventOptions(e, ["a", "b"]), { options: ["A", "B"], optionMarkets: ["a", "b"] });
  });
  it("names an answer by its question, or slug, when it has no answer title", async () => {
    routes({ "/events/slug/": ok(gEvent([{ slug: "q", question: "Will Q win?", outcomePrices: '["0.2","0.8"]' }, { slug: "r" }])) });
    assert.deepEqual((await lookupEvent(P, KB)).answers.map((x) => [x.name, x.p]), [["Will Q win?", 0.2], ["r", undefined]]);
  });
  it("isn't exclusive unless it's a negRisk event; title falls back to the slug", async () => {
    routes({ "/events/slug/": ok(gEvent([gMkt("a")], { negRisk: false, title: undefined, endDate: undefined, markets: undefined })) });
    const e = await lookupEvent(P, KB);
    assert.deepEqual([e.exclusive, e.title, e.endDate, e.answers], [false, "pm-event", undefined, []]);
  });
  it("follows a market slug to its event", async () => {
    routes({ "/events/slug/pm-event": ok(gEvent([gMkt("a")])), "/events/slug/": { status: 404 }, "/markets/slug/a": ok({ slug: "a", events: [{ slug: "pm-event" }] }) });
    assert.equal((await lookupEvent({ provider: "polymarket", id: "a" }, KB)).spec.id, "pm-event");
  });
  it("says not found when it's neither, or the market's event is missing", async () => {
    routes({});
    await assert.rejects(lookupEvent(P, KB), /Polymarket event "pm-event" not found/);
    routes({ "/events/slug/": ok({}), "/markets/slug/": ok({ slug: "x", events: [] }) });
    await assert.rejects(lookupEvent(P, KB), /Polymarket event "pm-event" not found/);
    routes({ "/events/slug/gone": { status: 404 }, "/events/slug/pm-event": { status: 404 }, "/markets/slug/": ok({ slug: "x", events: [{ slug: "gone" }] }) });
    await assert.rejects(lookupEvent(P, KB), /not found/);
    routes({ "/events/slug/gone": ok(null), "/events/slug/pm-event": { status: 404 }, "/markets/slug/": ok({ slug: "x", events: [{ slug: "gone" }] }) });
    await assert.rejects(lookupEvent(P, KB), /Polymarket event "gone" not found/);
  });
  it("passes other errors on", async () => {
    routes({ "/events/slug/": { status: 500 } });
    await assert.rejects(lookupEvent(P, KB), /HTTP 500/);
  });
});

describe("checkEvent", () => {
  it("gives the market's probabilities while the event trades", async () => {
    routes({ "/events/": kEvent([kMkt("KXEV-26-A", { yes_bid_dollars: "0.5", yes_ask_dollars: "0.5" }), kMkt("KXEV-26-B", { yes_bid_dollars: "0.3", yes_ask_dollars: "0.3" }), kMkt("KXEV-26-C")]) });
    const r = await checkEvent(K, ["KXEV-26-A", ""], KB);
    assert.equal(r.resolution, null);
    closeAll(r.ps, [0.5, 0.5]);
  });
  it("gives the result once it settles", async () => {
    routes({ "/events/": kEvent([kMkt("KXEV-26-A", { result: "no" }), kMkt("KXEV-26-B", { result: "yes" })]) });
    assert.deepEqual(await checkEvent(K, ["KXEV-26-A", ""], KB), { resolution: { winner: 1 } });
  });
  it("reads a Manifold question: its probabilities while open, its winner once resolved", async () => {
    routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.5), mfA("a2", 0.3), mfA("a3", 0.2)])) });
    const r = await checkEvent(MF, ["a2", "a1", ""], KB);
    assert.equal(r.resolution, null);
    closeAll(r.ps, [0.3, 0.5, 0.2]);
    routes({ "/v0/slug/": ok(mfQ([mfA("a1", 0.5), mfA("a2", 0.3), mfA("a3", 0.2)], { isResolved: true, resolution: "a3" })) });
    assert.deepEqual(await checkEvent(MF, ["a2", "a1", ""], KB), { resolution: { winner: 2 } });
  });
});

// ---------- writing notes ----------

describe("createForecast linked to an event", () => {
  const base = {
    question: "Next Pope?", forecast: 0.7, options: ["Parolin", "Tagle", "Other"], probs: [0.2, 0.1, 0.7],
    market: { provider: "kalshi" as const, id: "KXNEWPOPE-70" }, optionMarkets: ["KXNEWPOPE-70-PPAR", "KXNEWPOPE-70-LANT", ""],
  };
  it("writes the event, the market per option and the market's probabilities", async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "F", { ...base, marketProbs: [0.05, 0.07, 0.88], blind: true });
    const fm = app.fm(file.path);
    assert.deepEqual([fm.market, fm.option_markets, fm.market_p, fm.market_p_initial, fm.blind], ["kalshi:KXNEWPOPE-70", base.optionMarkets, [0.05, 0.07, 0.88], [0.05, 0.07, 0.88], true]);
    assert.match(String((fm.history as string[])[0]), / · me 20% \/ 10% \/ 70% · mkt 5% \/ 7% \/ 88%$/);
    assert.match(app.body(file.path), /· created · me 20\.0% \/ 10\.0% \/ 70\.0% · market 5\.0% \/ 7\.0% \/ 88\.0%\n/);
    assert.doesNotMatch(app.body(file.path), /```market/);
    const f = forecastForFile(app as never, file)!;
    assert.deepEqual([f.optionMarkets, f.marketProbs, f.history[0].ms], [base.optionMarkets, [0.05, 0.07, 0.88], [0.05, 0.07, 0.88]]);
  });
  it("rounds the market's probabilities to sum to exactly 1", async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "F", { ...base, marketProbs: [1 / 3, 1 / 3, 1 / 3] });
    assert.deepEqual(app.fm(file.path).market_p, [0.3334, 0.3333, 0.3333]);
  });
  it("links without market probabilities when the event had no prices", async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "F", base);
    const fm = app.fm(file.path);
    assert.equal(fm.market, "kalshi:KXNEWPOPE-70");
    assert.ok(!("market_p" in fm) && !("blind" in fm));
  });
  it("links a Manifold multiple choice question like an event", async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "F", { ...base, market: { provider: "manifold", id: "who-wins" } });
    const fm = app.fm(file.path);
    assert.equal(fm.market, "manifold:who-wins");
    assert.deepEqual(fm.option_markets, base.optionMarkets);
    assert.deepEqual(forecastForFile(app as never, file)!.optionMarkets, base.optionMarkets);
  });
  it("refuses option markets that don't fit, and market probabilities that don't fit", async () => {
    const app = new FakeApp();
    await assert.rejects(createForecast(app as never, "F", { ...base, optionMarkets: ["X", ""] }), /Each option needs its market/);
    await assert.rejects(createForecast(app as never, "F", { ...base, optionMarkets: ["X", "", ""] }), /Each option needs its market/);
    for (const ms of [[0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.6, -0.1], [NaN, 0.5, 0.5]]) {
      await assert.rejects(createForecast(app as never, "F", { ...base, marketProbs: ms }), /don't fit the options/, JSON.stringify(ms));
    }
    assert.equal(app.files.size, 0);
  });
  it("ignores option markets without an event, and blind without a link", async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "F", { ...base, market: undefined, marketProbs: [0.1, 0.1, 0.8], blind: true });
    const fm = app.fm(file.path);
    assert.ok(!("market" in fm) && !("option_markets" in fm) && !("market_p" in fm) && !("blind" in fm));
  });
});

describe("updateMulti and resolveMulti on a linked forecast", () => {
  const add = (app: FakeApp) => app.add("F/pope.md", {
    type: "forecast", ...LINKED, forecast_initial: [0.2, 0.1, 0.7], market_p_initial: [0.05, 0.07, 0.88], created: "2026-12-01",
    history: ["2026-12-01 10:00 · me 20% / 10% / 70% · mkt 5% / 7% / 88%"],
  }, "## Log\n");
  it("records the market's probabilities with the update", async () => {
    const app = new FakeApp(), file = add(app);
    await updateMulti(app as never, file, [0.3, 0.1, 0.6], "conclave news", [0.1, 0.1, 0.8]);
    const fm = app.fm(file.path);
    assert.deepEqual([fm.forecast, fm.market_p, fm.market_p_initial], [[0.3, 0.1, 0.6], [0.1, 0.1, 0.8], [0.05, 0.07, 0.88]]);
    assert.deepEqual(forecastForFile(app as never, file)!.history.map((h) => h.ms), [[0.05, 0.07, 0.88], [0.1, 0.1, 0.8]]);
    assert.match(app.body(file.path), /· updated · me 30\.0% \/ 10\.0% \/ 60\.0% · market 10\.0% \/ 10\.0% \/ 80\.0% — conclave news\n/);
  });
  it("drops the stale market probabilities when the market had none", async () => {
    const app = new FakeApp(), file = add(app);
    await updateMulti(app as never, file, [0.3, 0.1, 0.6]);
    const fm = app.fm(file.path);
    assert.ok(!("market_p" in fm));
    assert.equal(forecastForFile(app as never, file)!.history[1].ms, undefined);
  });
  it("refuses market probabilities that don't fit, writing nothing", async () => {
    const app = new FakeApp(), file = add(app);
    const before = app.read(file.path);
    await assert.rejects(updateMulti(app as never, file, [0.3, 0.1, 0.6], undefined, [0.5, 0.5]), /don't fit/);
    assert.equal(app.read(file.path), before);
  });
  it("ignores market probabilities for an unlinked forecast", async () => {
    const app = new FakeApp();
    const file = app.add("F/x.md", { type: "forecast", options: ["A", "B"], forecast: [0.5, 0.5], history: ["2026-12-01 10:00 · me 50% / 50%"] }, "## Log\n");
    await updateMulti(app as never, file, [0.6, 0.4], undefined, [0.3, 0.7]);
    assert.ok(!("market_p" in app.fm(file.path)));
  });
  it("puts the market's score in the review", async () => {
    const app = new FakeApp(), file = add(app);
    await resolveMulti(app as never, file, 2, "kalshi");
    const body = app.body(file.path);
    assert.match(body, /Resolved \*\*Other\*\* .* gave it 70\.0% \(Parolin 20\.0%, Tagle 10\.0%, Other 70\.0%\), the market 88\.0% at that time\./);
    assert.match(body, /Brier, last forecast: you 0\.070 · market 0\.011 \(lower is better; spreading evenly would score 0\.333\)\. The market beat you\./);
  });
  it("says when you beat the market over time", async () => {
    const app = new FakeApp();
    const file = app.add("F/p.md", {
      type: "forecast", ...LINKED, created: "2026-12-01",
      history: ["2026-12-01 10:00 · me 10% / 10% / 80% · mkt 50% / 25% / 25%", "2026-12-02 10:00 · me 20% / 10% / 70% · mkt 5% / 7% / 88%"],
    }, "## Log\n");
    await resolveMulti(app as never, file, 2, "kalshi");
    assert.match(app.body(file.path), /Brier, averaged over time \(2 forecasts, each counted for as long as it stood\): you 0\.\d{3} · market 0\.\d{3}\. /);
  });
});

// ---------- background check ----------

describe("checkAllResolutions with linked multiple choice", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());
  const run = async <T>(p: Promise<T>) => {
    for (let i = 0; i < 50; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(250); }
    return p;
  };
  it("resolves settled events, records the market for open ones, and reports errors", async () => {
    const app = new FakeApp();
    const linked = (event: string) => ({ type: "forecast", question: event, market: `kalshi:${event}`, options: ["A", "Other"], option_markets: [`${event}-A`, ""], forecast: [0.6, 0.4], history: ["2026-12-01 10:00 · me 60% / 40%"] });
    app.add("F/won.md", linked("KXWON"), "## Log\n");
    app.add("F/other.md", linked("KXOTHER"), "## Log\n");
    app.add("F/void.md", linked("KXVOID"), "## Log\n");
    app.add("F/open.md", linked("KXOPEN"), "## Log\n");
    app.add("F/broken.md", linked("KXBROKEN"), "## Log\n");
    app.add("F/unlinked.md", { type: "forecast", options: ["A", "B"], forecast: [0.5, 0.5] });
    routes({
      "/events/KXWON": kEvent([kMkt("KXWON-A", { result: "yes" }), kMkt("KXWON-B", { result: "no" })]),
      "/events/KXOTHER": kEvent([kMkt("KXOTHER-A", { result: "no" }), kMkt("KXOTHER-B", { result: "no" })]),
      "/events/KXVOID": kEvent([kMkt("KXVOID-A", { result: "void" }), kMkt("KXVOID-B", { result: "void" })]),
      "/events/KXOPEN": kEvent([kMkt("KXOPEN-A", { yes_bid_dollars: "0.3", yes_ask_dollars: "0.3" }), kMkt("KXOPEN-B")]),
      "/events/KXBROKEN": { status: 500 },
    });
    const observed: Record<string, number | number[]> = {};
    const h = { ...host(app), recordObserved: (p: string, v: number | number[]) => { observed[p] = v; }, saveState: async () => {}, notifyChanged: () => {} } as never;
    const r = await run(checkAllResolutions(h));
    assert.equal(r.checked, 5);
    assert.deepEqual(r.resolved.map((x) => [x.path, x.result]), [["F/won.md", "A"], ["F/other.md", "Other"], ["F/void.md", "void"]]);
    assert.deepEqual(r.errors, [{ question: "KXBROKEN", error: "HTTP 500" }]);
    assert.deepEqual([app.fm("F/won.md").result, app.fm("F/other.md").result, app.fm("F/void.md").status, app.fm("F/won.md").resolution_source], ["A", "Other", "void", "kalshi"]);
    closeAll(observed["F/open.md"] as number[], [0.3, 0.7]);
    assert.equal(app.fm("F/open.md").status, undefined);
  });
  it("resolves and tracks linked Manifold questions", async () => {
    const app = new FakeApp();
    const linked = (slug: string) => ({ type: "forecast", question: slug, market: `manifold:${slug}`, options: ["A", "Other"], option_markets: ["a1", ""], forecast: [0.6, 0.4], history: ["2026-12-01 10:00 · me 60% / 40%"] });
    for (const s of ["mf-won", "mf-other", "mf-void", "mf-open"]) app.add(`F/${s}.md`, linked(s), "## Log\n");
    const two = (m: Record<string, unknown> = {}) => ok(mfQ([mfA("a1", 0.25), mfA("a2", 0.75)], m));
    routes({
      "/v0/slug/mf-won": two({ isResolved: true, resolution: "a1" }),
      "/v0/slug/mf-other": two({ isResolved: true, resolution: "a2" }),
      "/v0/slug/mf-void": two({ isResolved: true, resolution: "CANCEL" }),
      "/v0/slug/mf-open": two(),
    });
    const observed: Record<string, number | number[]> = {};
    const h = { ...host(app), recordObserved: (p: string, v: number | number[]) => { observed[p] = v; }, saveState: async () => {}, notifyChanged: () => {} } as never;
    const r = await run(checkAllResolutions(h));
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.resolved.map((x) => [x.path, x.result]), [["F/mf-won.md", "A"], ["F/mf-other.md", "Other"], ["F/mf-void.md", "void"]]);
    assert.equal(app.fm("F/mf-won.md").resolution_source, "manifold");
    closeAll(observed["F/mf-open.md"] as number[], [0.25, 0.75]);
  });
});

// ---------- reminders, chart, export ----------

describe("market moved, for linked multiple choice", () => {
  const S = { dueSoonDays: 7, staleDays: 30, driftPoints: 10 };
  const now = new Date(at("2026-12-10 12:00"));
  const f = forecast({ ...LINKED, history: ["2026-12-08 10:00 · me 20% / 10% / 70% · mkt 5% / 7% / 88%"] }, "F/p.md");
  const drift = (ps: number[] | undefined, when = at("2026-12-09 10:00")) =>
    needsAttention([f], { "F/p.md": { p: 0, at: when, ...(ps ? { ps } : {}) } }, {}, S, now)[0]?.reasons.find((r) => r.kind === "drift")?.text;
  it("flags the option that moved most", () => {
    assert.equal(drift([0.2, 0.07, 0.73]), "Market moved up 15 pts on Parolin since your last forecast (5% → 20%; you're at 20%)");
    assert.equal(drift([0.05, 0.07, 0.7]), "Market moved down 18 pts on Other since your last forecast (88% → 70%; you're at 70%)");
  });
  it("stays quiet below the threshold, on a mismatched or older reading, or without one", () => {
    assert.equal(drift([0.1, 0.07, 0.83]), undefined);
    assert.equal(drift([0.5, 0.5]), undefined);
    assert.equal(drift([0.5, 0.2, 0.3], at("2026-12-07 10:00")), undefined);
    assert.equal(drift(undefined), undefined);
  });
  it("needs the market's probabilities in your last forecast", () => {
    const bare = forecast({ ...LINKED, history: ["2026-12-08 10:00 · me 20% / 10% / 70%"] }, "F/p.md");
    assert.equal(needsAttention([bare], { "F/p.md": { p: 0, at: at("2026-12-09 10:00"), ps: [0.9, 0.05, 0.05] } }, {}, S, now).length, 0);
  });
  it("never uses a yes/no price on a multiple-choice forecast", () => {
    assert.equal(drift(undefined), undefined);
    const yn = forecast({ forecast: 0.3, history: ["2026-12-08 10:00 · me 30% · mkt 30%"] }, "F/p.md");
    assert.match(needsAttention([yn], { "F/p.md": { p: 0.6, at: at("2026-12-09 10:00") } }, {}, S, now)[0].reasons[0].text, /up 30 pts/);
  });
});

describe("chart of a linked multiple-choice forecast", () => {
  it("has the market's steps for each option, with gaps where a point lacks them", () => {
    const f = forecast({ ...LINKED, history: ["2026-12-01 10:00 · me 20% / 10% / 70% · mkt 5% / 7% / 88%", "2026-12-05 10:00 · me 30% / 10% / 60%"], result: "Tagle", resolved_at: "2026-12-09 10:00" });
    const m = buildChartModel(f, at("2026-12-10 10:00"))!;
    assert.deepEqual(m.options!.map((o) => o.market.map((s) => s.p)), [[0.05], [0.07], [0.88]]);
    assert.deepEqual(m.options![0].market[0], { from: at("2026-12-01 10:00"), to: at("2026-12-05 10:00"), p: 0.05 });
    assert.deepEqual(m.points.map((p) => p.ms), [[0.05, 0.07, 0.88], undefined]);
  });
  it("has no market steps when unlinked", () => {
    const f = forecast({ options: ["A", "B"], forecast: [0.5, 0.5], history: ["2026-12-01 10:00 · me 50% / 50%"] });
    assert.deepEqual(buildChartModel(f, at("2026-12-10 10:00"))!.options!.map((o) => o.market), [[], []]);
  });
});

describe("CSV export of a linked multiple-choice forecast", () => {
  it("lists the market's probabilities per option", () => {
    const f = forecast({ ...LINKED, market_p_initial: [0.1, 0.1, 0.8], created: "2026-12-01", history: ["2026-12-01 10:00 · me 20% / 10% / 70% · mkt 5% / 7% / 88%"] });
    const row = forecastTable([f], "time")[1];
    const col = (c: (typeof FORECAST_COLUMNS)[number]) => row[FORECAST_COLUMNS.indexOf(c)];
    assert.deepEqual([col("market"), col("market_p"), col("market_p_initial")], ["kalshi:KXNEWPOPE-70", "0.05; 0.07; 0.88", "0.1; 0.1; 0.8"]);
    assert.deepEqual(historyTable([f])[1].slice(3), ["0.2; 0.1; 0.7", "0.05; 0.07; 0.88"]);
  });
});
