/**
 * Unit tests for the pure journal logic, plus (with LIVE=1) checks against the real Kalshi and
 * Polymarket APIs. Run with `npm test` or `LIVE=1 npm test`.
 */
(globalThis as any).window = globalThis;
const { summarize, brier, timeWeighted } = await import("../src/journal/scoring");
const { parsePoint, formatPoint, parseLog, synthesizeHistory, parseStamp } = await import("../src/journal/history");
const { needsAttention } = await import("../src/journal/attention");
const { parseInline } = await import("../src/journal/inline-parse");
const { fromFrontmatter, parseProbability, fmtPct } = await import("../src/journal/schema");
const { parseMarketInput, lookup, checkResolution, checkMarket } = await import("../src/journal/markets");
const KB = "https://api.elections.kalshi.com/trade-api/v2";
let fails = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want) || (typeof want === "number" && typeof got === "number" && Math.abs(got - want) < 1e-9);
  if (!ok) fails++;
  console.log(ok ? "  ok  " : "  FAIL", name, ok ? "" : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
};

console.log("— parsing");
eq("35 -> .35", parseProbability("35"), 0.35);
eq("35% -> .35", parseProbability("35%"), 0.35);
eq("0.35", parseProbability("0.35"), 0.35);
eq("1% is 1%", parseProbability("1%"), 0.01);
eq("0.5% is half a percent", parseProbability("0.5%"), 0.005);
eq("150 invalid", parseProbability("150"), undefined);
eq("abc invalid", parseProbability("abc"), undefined);
eq("fmt 0.4%", fmtPct(0.004), "0.4%");
eq("fmt 35%", fmtPct(0.35), "35%");
eq("kalshi prefix", parseMarketInput("kalshi:kxwc-30-esp"), { provider: "kalshi", id: "KXWC-30-ESP" });
eq("bare ticker", parseMarketInput("KXWC-30-ESP"), { provider: "kalshi", id: "KXWC-30-ESP" });
eq("pm url event/market", parseMarketInput("https://polymarket.com/event/foo-bar/baz-qux?tid=1"), { provider: "polymarket", id: "baz-qux" });
eq("pm url event only", parseMarketInput("https://polymarket.com/event/foo-bar"), { provider: "polymarket", id: "foo-bar" });
eq("junk", typeof parseMarketInput("hello"), "string");

console.log("— frontmatter");
const fm = (o: any) => fromFrontmatter("F/x.md", "x", o);
eq("non-forecast ignored", fm({ type: "note", forecast: 0.3 }), null);
eq("missing forecast ignored", fm({ type: "forecast" }), null);
const f1 = fm({ type: "forecast", question: "Q", forecast: 0.3, market_p: "45%", market: "polymarket:abc", outcome: "No", result: "yes", status: "resolved", resolves: new Date("2027-01-02") });
eq("parsed status/result", [f1?.status, f1?.result, f1?.marketP, f1?.resolves, f1?.market], ["resolved", "yes", 0.45, "2027-01-02", { provider: "polymarket", id: "abc", outcome: "No" }]);
eq("void", fm({ type: "forecast", forecast: 0.3, status: "void" })?.status, "void");

console.log("— scoring");
const mk = (p: number, m: number | undefined, r: "yes" | "no" | undefined, topic?: string) =>
  fm({ type: "forecast", forecast: p, market_p: m, result: r, topic })!;
const set = [mk(0.8, 0.6, "yes", "Tech"), mk(0.2, 0.4, "no", "Tech"), mk(0.7, 0.9, "no", "Politics"), mk(0.5, undefined, "yes", "Politics"), mk(0.3, 0.3, undefined)];
const s = summarize(set, "latest");
eq("brier(.8,yes)", brier(0.8, true), 0.04);
eq("counts", [s.open, s.resolved, s.h2hN], [1, 4, 3]);
eq("youAll", s.youAll, (0.04 + 0.04 + 0.49 + 0.25) / 4);
eq("youH2H", s.youH2H, (0.04 + 0.04 + 0.49) / 3);
eq("marketH2H", s.marketH2H, (0.16 + 0.16 + 0.81) / 3);
eq("wins/losses", [s.wins, s.losses], [3, 0]);
eq("bins", s.bins.map((b) => [b.lo, b.n, b.hitRate]), [[0.2, 1, 0], [0.5, 1, 1], [0.7, 1, 0], [0.8, 1, 1]]);
eq("p=1.0 lands in last bin", summarize([mk(1, undefined, "yes")]).bins.map((b) => b.lo), [0.9]);
eq("topics", s.topics.map((t) => [t.topic, t.n, t.vsMarketN]), [["Politics", 2, 1], ["Tech", 2, 2]]);

console.log("— history");
const T = (x: string) => parseStamp(x)!;
eq("point round-trip", parsePoint(formatPoint({ t: T("2026-12-06 11:04"), p: 0.33, m: 0.4105 })), { t: T("2026-12-06 11:04"), p: 0.33, m: 0.4105 });
eq("point text", formatPoint({ t: T("2026-12-06 11:04"), p: 0.33, m: 0.4105 }), "2026-12-06 11:04 · me 33% · mkt 41.05%");
eq("point without market", parsePoint("2026-12-07 09:00 · me 5%"), { t: T("2026-12-07 09:00"), p: 0.05 });
eq("bad point", parsePoint("yesterday · me 5%"), undefined);
const log = "## Log\n- 2026-12-01 10:00 · created · me 40.0% · market 50.0%\n- 2026-12-03 10:00 · updated · me 30.0%\n- 2026-12-04 10:00 · resolved YES (manual)\n";
eq("log parse", parseLog(log).map((h) => [h.p, h.m]), [[0.4, 0.5], [0.3, undefined]]);
eq("synth from log patches exact ends", synthesizeHistory({ forecast: 0.305, forecastInitial: 0.4012, marketPInitial: 0.5 }, log).map((h) => [h.p, h.m]), [[0.4012, 0.5], [0.305, undefined]]);
eq("synth from created/updated", synthesizeHistory({ created: "2026-12-01", updated: "2026-12-05 08:00", forecast: 0.3, marketP: 0.2, forecastInitial: 0.5, marketPInitial: 0.4 }).map((h) => [h.p, h.m]), [[0.5, 0.4], [0.3, 0.2]]);
eq("synth unchanged -> one point", synthesizeHistory({ created: "2026-12-01", updated: "2026-12-05 08:00", forecast: 0.3, forecastInitial: 0.3 }).length, 1);
eq("frontmatter history wins", fm({ type: "forecast", forecast: 0.3, history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 30%"] })!.history.length, 2);

console.log("— time-weighted scoring");
// 50% for 1 day, then 90% for 3 days, resolves YES: (1*.25 + 3*.01)/4 = .07
const tw = fm({ type: "forecast", forecast: 0.9, market_p: 0.8, status: "resolved", result: "yes", resolved_at: "2026-12-05 10:00",
  history: ["2026-12-01 10:00 · me 50% · mkt 60%", "2026-12-02 10:00 · me 90% · mkt 80%"] })!;
const twr = timeWeighted(tw, true);
eq("tw you", twr.you, (1 * 0.25 + 3 * 0.01) / 4);
eq("tw market", twr.market, (1 * 0.16 + 3 * 0.04) / 4);
eq("tw meanP", twr.meanP, (0.5 + 3 * 0.9) / 4);
eq("tw points", twr.points, 2);
eq("latest only differs", summarize([tw], "latest").youAll, 0.01);
eq("time mode uses tw", summarize([tw], "time").youAll, 0.07);
eq("time mode calibration uses mean p", summarize([tw], "time").bins.map((b) => b.lo), [0.8]);
const twNoM = fm({ type: "forecast", forecast: 0.9, market_p: 0.8, status: "resolved", result: "yes", resolved_at: "2026-12-05 10:00",
  history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 90% · mkt 80%"] })!;
eq("tw market needs all points", timeWeighted(twNoM, true).market, undefined);
const sameMinute = fm({ type: "forecast", forecast: 0.9, status: "resolved", result: "no", resolved_at: "2026-12-01 10:00", history: ["2026-12-01 10:00 · me 90%"] })!;
eq("zero duration falls back to latest", timeWeighted(sameMinute, false).you, 0.81);

console.log("— attention");
const now = new Date(2026, 11, 6, 12, 0);
const AS = { dueSoonDays: 7, staleDays: 30, driftPoints: 10 };
const open = (path: string, extra: any) => fromFrontmatter(path, path, { type: "forecast", question: path, forecast: 0.3, status: "open", ...extra })!;
const fresh = ["2026-12-05 10:00 · me 30% · mkt 40%"];
const A = [
  open("overdue", { resolves: "2026-12-01", history: fresh }),
  open("soon", { resolves: "2026-12-10", history: fresh }),
  open("stale", { resolves: "2027-06-01", history: ["2026-10-01 10:00 · me 30% · mkt 40%"] }),
  open("drift", { resolves: "2027-06-01", history: fresh }),
  open("fine", { resolves: "2027-06-01", history: fresh }),
  fromFrontmatter("done", "done", { type: "forecast", forecast: 0.3, status: "resolved", result: "no", resolves: "2026-11-01" })!,
];
const obs = { drift: { p: 0.55, at: now.getTime() - 1000 }, fine: { p: 0.45, at: now.getTime() - 1000 } };
const att = needsAttention(A, obs, {}, AS, now);
eq("attention order + kinds", att.map((a) => [a.f.path, a.reasons.map((r) => r.kind)]), [["overdue", ["overdue"]], ["drift", ["drift"]], ["soon", ["due-soon"]], ["stale", ["stale"]]]);
eq("drift text", att[1].reasons[0].text.startsWith("Market moved up 15 pts"), true);
eq("snooze hides all but overdue", needsAttention(A, obs, { overdue: "2026-12-20", drift: "2026-12-20", soon: "2026-12-20", stale: "2026-12-20" }, AS, now).map((a) => a.f.path), ["overdue"]);
eq("expired snooze ignored", needsAttention(A, obs, { stale: "2026-12-06" }, AS, now).some((a) => a.f.path === "stale"), true);
eq("observation older than forecast ignored", needsAttention(A, { drift: { p: 0.9, at: T("2026-12-04 10:00") } }, {}, AS, now).some((a) => a.f.path === "drift"), false);

console.log("— inline parse");
eq("draft full", parseInline("fc 30% Will X happen? | polymarket:some-slug | 2027-06-30 | #Politics"), { kind: "draft", p: 0.3, question: "Will X happen?", market: "polymarket:some-slug", resolves: "2027-06-30", topic: "Politics" });
eq("draft bare number", parseInline("fc 30 Will X?"), { kind: "draft", p: 0.3, question: "Will X?" });
eq("draft fraction", (parseInline("fc 0.3 Will X?") as any).p, 0.3);
eq("draft tiny percent", (parseInline("fc 0.5% Will X?") as any).p, 0.005);
eq("draft kalshi ticker", (parseInline("fc 12% Rain? | KXHIGHNY-26DEC05-B65.5") as any).market, "KXHIGHNY-26DEC05-B65.5");
eq("saved", parseInline("fc [[Forecasts/Will X]]"), { kind: "saved", link: "Forecasts/Will X" });
eq("saved with alias", parseInline("fc [[Forecasts/Will X|x]]"), { kind: "saved", link: "Forecasts/Will X" });
eq("100% rejected", parseInline("fc 100% Sure thing")?.kind, "error");
eq("no prob", parseInline("fc Will X?")?.kind, "error");
eq("junk part", parseInline("fc 30% Q | whatever")?.kind, "error");
eq("not fc", parseInline("const x = 1"), null);


console.log("— line endings");
{
  const { updateForecast, eolOf } = await import("../src/journal/store");
  eq("eolOf CRLF", eolOf("a\r\nb"), "\r\n");
  eq("eolOf LF", eolOf("a\nb"), "\n");
  let text = "---\r\ntype: forecast\r\n---\r\n\r\n## Log\r\n- first\r\n\r\n## Next\r\n";
  const fm: Record<string, unknown> = { type: "forecast", question: "Q", forecast: 0.4, history: ["2026-12-01 10:00 · me 40%"] };
  const app = {
    metadataCache: { getFileCache: () => ({ frontmatter: fm }) },
    fileManager: { processFrontMatter: async (_f: unknown, fn: (x: Record<string, unknown>) => void) => fn(fm) },
    vault: { process: async (_f: unknown, fn: (t: string) => string) => { text = fn(text); return text; }, cachedRead: async () => text },
  };
  await updateForecast(app as any, { path: "Q.md", basename: "Q" } as any, 0.45, undefined, "note");
  eq("CRLF note: no bare LF after update", /[^\r]\n/.test(text), false);
  eq("CRLF note: log line lands in Log section", /- first\r\n- [^\r\n]*updated[^\r\n]*\r\n\r\n## Next/.test(text), true);
}

if (!process.env.LIVE) {
  console.log(fails ? `\n${fails} FAILED` : "\nall offline checks passed (set LIVE=1 to also hit the Kalshi and Polymarket APIs)");
  process.exit(fails ? 1 : 0);
}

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

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
