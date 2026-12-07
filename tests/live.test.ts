/**
 * Checks against the real Kalshi and Polymarket APIs. Run with `npm run test:live`.
 * These catch API changes the unit tests' fakes can't.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkMarket, checkResolution, lookup } from "../src/journal/markets";

const KB = "https://api.elections.kalshi.com/trade-api/v2";
const eq = (name: string, got: unknown, want: unknown) => assert.deepEqual(got, want, name);

describe("live market APIs", { timeout: 120_000 }, () => {
  it("lookup, resolution and fallbacks behave as the unit tests assume", async () => {
    console.log("— live: open markets (lookup)");
    const k = await lookup({ provider: "kalshi", id: "KXWC-30-ESP" }, KB);
    console.log("   kalshi:", k.title, "p=", k.p, "end=", k.endDate);
    eq("kalshi has p", typeof k.p, "number");
    const pmYes = await lookup({ provider: "polymarket", id: "will-marine-le-pen-win-the-2027-french-presidential-election" }, KB);
    const pmNo = await lookup({ provider: "polymarket", id: "will-marine-le-pen-win-the-2027-french-presidential-election", outcome: "No" }, KB);
    console.log("   pm yes:", pmYes.p, "no:", pmNo.p, "end:", pmYes.endDate, "outcomes:", pmYes.outcomes, "spec:", JSON.stringify(pmNo.spec));
    eq("pm yes+no ≈ 1", Math.abs((pmYes.p ?? 0) + (pmNo.p ?? 0) - 1) < 0.02, true);
    eq("pm No keeps outcome in spec", pmNo.spec.outcome, "No");
    try { await lookup({ provider: "polymarket", id: "will-marine-le-pen-win-the-2027-french-presidential-election", outcome: "Maybe" }, KB); eq("bad outcome rejected", false, true); }
    catch (e) { eq("bad outcome rejected", (e as Error).message.startsWith("Outcome"), true); }
    try { await lookup({ provider: "kalshi", id: "NOPE-NOPE" }, KB); eq("bad ticker rejected", false, true); }
    catch (e) { eq("bad ticker rejected", (e as Error).message, "Market not found"); }
    eq("open kalshi unresolved", await checkResolution({ provider: "kalshi", id: "KXWC-30-ESP" }, KB), null);
    const cmK = await checkMarket({ provider: "kalshi", id: "KXWC-30-ESP" }, KB);
    eq("checkMarket open kalshi -> price", [cmK.resolution, typeof cmK.p], [null, "number"]);
    const cmP = await checkMarket({ provider: "polymarket", id: "will-marine-le-pen-win-the-2027-french-presidential-election" }, KB);
    eq("checkMarket open pm -> price", [cmP.resolution, typeof cmP.p], [null, "number"]);
    eq("open pm unresolved", await checkResolution({ provider: "polymarket", id: "will-marine-le-pen-win-the-2027-french-presidential-election" }, KB), null);

    console.log("— live: settled markets (resolution)");
    const ks = await (await fetch(`${KB}/markets?status=settled&limit=200`)).json();
    const kYes = ks.markets.find((m: any) => m.result === "yes"), kNo = ks.markets.find((m: any) => m.result === "no");
    eq(`kalshi ${kYes.ticker.slice(0, 30)}… yes`, await checkResolution({ provider: "kalshi", id: kYes.ticker }, KB), { result: "yes" });
    eq(`kalshi ${kNo.ticker.slice(0, 30)}… no`, await checkResolution({ provider: "kalshi", id: kNo.ticker }, KB), { result: "no" });
    const pc = await (await fetch("https://gamma-api.polymarket.com/markets?closed=true&order=closedTime&ascending=false&limit=200")).json();
    // Gamma's cached endpoint can lag up to 5 min, so only use markets that closed > 6 min ago.
    const oldEnough = (m: any) => m.closedTime && Date.now() - Date.parse(String(m.closedTime).replace(" ", "T").replace(/\+00$/, "Z")) > 6 * 60_000;
    const settledAll = pc.filter((m: any) => oldEnough(m) && JSON.parse(m.outcomePrices).every((x: string) => x === "0" || x === "1"));
    // mix of market types: take up to 6 with distinct slug prefixes
    const seenPrefix = new Set<string>(); const sample: any[] = [];
    for (const m of settledAll) { const pre = m.slug.split("-").slice(0, 2).join("-"); if (!seenPrefix.has(pre)) { seenPrefix.add(pre); sample.push(m); } if (sample.length >= 6) break; }
    for (const settled of sample) {
      const outs = JSON.parse(settled.outcomes), prices = JSON.parse(settled.outcomePrices).map(Number);
      const win = outs[prices.indexOf(1)], lose = outs[prices.indexOf(0)];
      eq(`pm ${settled.slug.slice(0, 34)} winner ${win}`, await checkResolution({ provider: "polymarket", id: settled.slug, outcome: win }, KB), { result: "yes" });
      eq(`pm ${settled.slug.slice(0, 34)} loser ${lose}`, await checkResolution({ provider: "polymarket", id: settled.slug, outcome: lose }, KB), { result: "no" });
    }
    // the 5-minute market type that the slug query can't find
    const upd = pc.find((m: any) => /updown/.test(m.slug) && oldEnough(m) && JSON.parse(m.outcomePrices).every((x: string) => x === "0" || x === "1"));
    if (upd) { const o = JSON.parse(upd.outcomes), pr = JSON.parse(upd.outcomePrices).map(Number);
      eq(`pm updown ${upd.slug} winner`, await checkResolution({ provider: "polymarket", id: upd.slug, outcome: o[pr.indexOf(1)] }, KB), { result: "yes" }); }


    console.log("— live: event-URL fallback + nonexistent");
    const ev = await (await fetch("https://gamma-api.polymarket.com/events?active=true&closed=false&limit=50")).json();
    const single = ev.find((e: any) => (e.markets ?? []).length === 1 && e.slug !== e.markets[0].slug);
    if (single) {
      const info = await lookup({ provider: "polymarket", id: single.slug }, KB);
      eq(`event slug ${single.slug.slice(0, 30)} → its market`, info.spec.id, single.markets[0].slug);
    } else console.log("   (no single-market event with distinct slug found; skipped)");
    try { await lookup({ provider: "polymarket", id: "definitely-not-a-real-market-xyz" }, KB); eq("nonexistent pm rejected", false, true); }
    catch (e) { eq("nonexistent pm rejected", /not found/.test((e as Error).message), true); }
  });
});
