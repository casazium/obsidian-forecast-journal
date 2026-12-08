/**
 * Checks against the real Kalshi, Polymarket and Manifold APIs. Run with `npm run test:live`.
 * These catch API changes the unit tests' fakes can't.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkEvent, checkMarket, checkResolution, lookup, lookupDateRange, lookupEvent, lookupRange } from "../src/journal/markets";
import { dateResolution, dateMarketEnded } from "../src/journal/date-markets";
import { isoOf } from "../src/journal/dates";
import { liveEdges, marketCdf, marketQuantile, rangeResolution } from "../src/journal/numeric-markets";
import { defaultPicks, eventOptions, eventProblem, eventResolution, marketProbs } from "../src/journal/events";
import { eventLinkProblem, mappingChoices, mappingProblem, marketProblem, suggestMapping } from "../src/journal/link";
import { detectKind } from "../src/detect";
import { gammaEventQuote, kalshiEventQuote, manifoldEventQuote, shownAnswers } from "../src/event-quote";
import { fetchDescription, fetchDetail, fetchQuestion, marketBefore } from "../src/journal/practice";
import { linkCheck, readCdf, readForLink } from "../src/journal/link-numeric";
import { numericFromFrontmatter } from "../src/journal/numeric-note";
import { fetchRangeQuestion, rangeAskedLine, readingMarkets } from "../src/journal/practice-ranges";

// Practice paces Kalshi with window.setTimeout, as in Obsidian.
(globalThis as unknown as { window: unknown }).window = globalThis;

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
    catch (e) { eq("bad ticker rejected", (e as Error).message, 'Kalshi market or event "NOPE-NOPE" not found'); }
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
    const recent: any[] = [];
    for (let off = 0; off < 1000; off += 100) {
      recent.push(...await (await fetch(`https://gamma-api.polymarket.com/markets?closed=true&order=closedTime&ascending=false&limit=100&offset=${off}`)).json());
    }
    const fifty = recent.find((m: any) => oldEnough(m) && JSON.parse(m.outcomePrices).every((x: string) => Number(x) === 0.5));
    if (fifty) eq(`pm ${fifty.slug.slice(0, 34)} settled 50-50 → void`, await checkResolution({ provider: "polymarket", id: fifty.slug }, KB), { result: "void" });
    else console.log("   (no market settled 50-50 in the sample; skipped)");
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

    console.log("— live: Manifold");
    const MF = "https://api.manifold.markets/v0";
    const search = (filter: string) => fetch(`${MF}/search-markets?term=&filter=${filter}&contractType=BINARY&sort=most-popular&limit=100`).then((r) => r.json());
    const openM = (await search("open"))[0];
    const mo = await lookup({ provider: "manifold", id: openM.slug }, KB);
    console.log("   manifold:", mo.title, "p=", mo.p, "end=", mo.endDate);
    eq("manifold open has p", typeof mo.p, "number");
    eq("manifold open unresolved", await checkResolution({ provider: "manifold", id: openM.slug }, KB), null);
    const cmM = await checkMarket({ provider: "manifold", id: openM.slug }, KB);
    eq("checkMarket open manifold -> price", [cmM.resolution, typeof cmM.p], [null, "number"]);
    const resolvedM: any[] = await search("resolved");
    for (const [r, want] of [["YES", { result: "yes" }], ["NO", { result: "no" }], ["CANCEL", { result: "void" }], ["MKT", { result: "void" }]] as const) {
      const m = resolvedM.find((x) => x.resolution === r);
      if (m) eq(`manifold ${m.slug.slice(0, 30)} ${r}`, await checkResolution({ provider: "manifold", id: m.slug }, KB), want);
      else console.log(`   (no ${r} question in the sample; skipped)`);
    }
    const mc = (await fetch(`${MF}/search-markets?term=&filter=open&contractType=MULTIPLE_CHOICE&limit=1`).then((r) => r.json()))[0];
    if (mc) {
      try { await lookup({ provider: "manifold", id: mc.slug }, KB); eq("manifold multiple choice refused for yes/no", false, true); }
      catch (e) { eq("manifold multiple choice refused for yes/no", /set Kind to Multiple choice/.test((e as Error).message), true); }
    }
    try { await lookup({ provider: "manifold", id: "definitely-not-a-real-question-xyz" }, KB); eq("nonexistent manifold rejected", false, true); }
    catch (e) { eq("nonexistent manifold rejected", /not found/.test((e as Error).message), true); }
  });
  it("Manifold multiple choice questions behind multiple-choice forecasts and event cards", async () => {
    console.log("— live: Manifold multiple choice");
    const MF = "https://api.manifold.markets/v0";
    const list = async (filter: string) => (await fetch(`${MF}/search-markets?term=&filter=${filter}&contractType=MULTIPLE_CHOICE&sort=most-popular&limit=40`).then((r) => r.json())) as any[];
    const full = async (slug: string) => fetch(`${MF}/slug/${slug}`).then((r) => r.json()) as Promise<any>;
    // An open question whose answers add up to 100%: exclusive, priced, its probabilities summing to 1.
    let open: any;
    for (const m of await list("open")) { const q = await full(m.slug); if (q.shouldAnswersSumToOne && q.answers?.length >= 3) { open = q; break; } }
    if (open) {
      const e = await lookupEvent({ provider: "manifold", id: open.slug }, KB);
      console.log("  ", open.slug, e.answers.length, "answers");
      eq("manifold exclusive", e.exclusive, true);
      eq("manifold can back a forecast", eventProblem(e), undefined);
      eq("manifold answers all open and priced", e.answers.filter((a) => a.state !== "open" || a.p === undefined).map((a) => a.id), []);
      const picks = defaultPicks(e).slice(0, 2);
      const opts = eventOptions(e, picks);
      eq("manifold options", typeof opts === "object" && opts.options.length, 3);
      const ms = marketProbs(e, [...picks, ""])!;
      eq("manifold market probs sum to 1", Math.round(ms.reduce((a, b) => a + b, 0) * 1e6) / 1e6, 1);
      const c = await checkEvent({ provider: "manifold", id: open.slug }, [...picks, ""], KB);
      eq("manifold checkEvent open", [c.resolution, c.ps?.length], [null, 3]);
      eq("manifold card", manifoldEventQuote(open, Date.now())?.event.answers.length, e.answers.length);
      eq("manifold block is an event", (await detectKind({ provider: "manifold", id: open.slug }, KB)).kind, "event");
    } else console.log("   (no open question whose answers add up to 100%; skipped)");
    // An open question whose answers don't: refused, several can win.
    let indep: any;
    for (const m of await list("open")) { const q = await full(m.slug); if (q.shouldAnswersSumToOne === false) { indep = q; break; } }
    if (indep) eq("manifold independent refused", /More than one answer/.test(eventProblem(await lookupEvent({ provider: "manifold", id: indep.slug }, KB)) ?? ""), true);
    // Resolved ones: to an answer (that answer wins), or cancelled / split (void).
    const resolved = await list("resolved");
    const toAnswer = resolved.find((m) => m.resolution && !["MKT", "CANCEL", "CHOOSE_MULTIPLE"].includes(m.resolution));
    if (toAnswer) {
      const q = await full(toAnswer.slug);
      const e = await lookupEvent({ provider: "manifold", id: q.slug }, KB);
      eq("manifold resolved winner", e.answers.filter((a) => a.state === "yes").map((a) => a.id), [q.resolution]);
      const winner = q.resolution as string;
      eq("manifold resolved: picked winner wins", eventResolution(e, [winner, ""]), { winner: 0 });
      eq("manifold resolved: unpicked winner is Other", eventResolution(e, [e.answers.find((a) => a.id !== winner)!.id, ""]), { winner: 1 });
    } else console.log("   (no question resolved to one answer in the sample; skipped)");
    const split = resolved.find((m) => m.resolution === "CHOOSE_MULTIPLE" || m.resolution === "CANCEL");
    if (split) {
      const full2 = await full(split.slug);
      if (full2.shouldAnswersSumToOne) eq(`manifold ${split.resolution} is void`, eventResolution(await lookupEvent({ provider: "manifold", id: split.slug }, KB), [full2.answers[0].id, ""]), { result: "void" });
    }
  });
  it("events behind multiple-choice forecasts: answers, prices, placeholders, settlement", async () => {
    console.log("— live: events");
    // Polymarket: an open exclusive event with many answers; placeholders (inactive, unpriced) are left out.
    const open = (await fetch("https://gamma-api.polymarket.com/events?closed=false&active=true&limit=50&order=volume24hr&ascending=false").then((r) => r.json()) as any[])
      .find((e) => e.negRisk && (e.markets?.length ?? 0) >= 5);
    if (open) {
      const e = await lookupEvent({ provider: "polymarket", id: open.slug }, KB);
      const raw = (open.markets as any[]).filter((m) => !m.archived);
      const placeholders = raw.filter((m) => m.active === false && !m.closed).length;
      console.log("  ", open.slug, e.answers.length, "answers,", placeholders, "placeholders left out");
      eq("placeholders left out", e.answers.length, raw.length - placeholders);
      eq("exclusive", e.exclusive, true);
      eq("every open answer has a price", e.answers.filter((a) => a.state === "open" && a.p === undefined).map((a) => a.id), []);
      eq("can back a forecast", eventProblem(e), undefined);
    } else console.log("   (no open Polymarket event found; skipped)");
    // An event known to list placeholders ("Person P"… "Other", inactive): none of them are offered.
    const fr = await fetch("https://gamma-api.polymarket.com/events/slug/next-french-presidential-election").then((r) => r.json()).catch(() => null);
    if (fr?.markets && !fr.closed) {
      const e = await lookupEvent({ provider: "polymarket", id: "next-french-presidential-election" }, KB);
      const placeholders = (fr.markets as any[]).filter((m) => m.active === false && !m.closed && !m.archived).length;
      console.log("   next-french-presidential-election", fr.markets.length, "markets ->", e.answers.length, "answers;", placeholders, "placeholders");
      eq("French election: no placeholder offered", e.answers.some((a) => /^Person [A-Z]+$/.test(a.name)), false);
      eq("French election: open answers priced", e.answers.filter((a) => a.state === "open" && a.p === undefined).length, 0);
    }
    // Polymarket: a settled event resolves to its winner.
    const dem = await lookupEvent({ provider: "polymarket", id: "democratic-nominee-2024" }, KB);
    const harris = "will-kamala-harris-win-the-2024-democratic-presidential-nomination";
    eq("settled Polymarket event", eventResolution(dem, ["will-joe-biden-win-the-2024-democratic-presidential-nomination", harris, ""]), { winner: 1 });
    eq("winner not picked -> Other", eventResolution(dem, ["will-joe-biden-win-the-2024-democratic-presidential-nomination", ""]), { winner: 1 });
    // Kalshi: an open exclusive event with several markets.
    const kev = (await fetch(`${KB}/events?status=open&limit=200&with_nested_markets=true`).then((r) => r.json())).events
      .find((e: any) => e.mutually_exclusive && (e.markets?.length ?? 0) >= 3);
    if (kev) {
      const e = await lookupEvent({ provider: "kalshi", id: kev.event_ticker }, KB);
      console.log("  ", kev.event_ticker, e.answers.length, "answers");
      eq("Kalshi exclusive", e.exclusive, true);
      eq("Kalshi answers", e.answers.length >= 3, true);
    } else console.log("   (no open exclusive Kalshi event; skipped)");
  });
  it("kalshi.com page links: an event ticker resolves to its market, or lists them", async () => {
    console.log("— live: Kalshi events");
    const ev = await fetch(`${KB}/events?status=open&limit=200&with_nested_markets=true`).then((r) => r.json());
    const one = ev.events.find((e: any) => e.markets?.length === 1 && e.markets[0].ticker !== e.event_ticker);
    if (one) {
      const i = await lookup({ provider: "kalshi", id: one.event_ticker }, KB);
      console.log("   single-market event", one.event_ticker, "->", i.spec.id, i.title, i.p);
      eq("single-market event -> its market", i.spec.id, one.markets[0].ticker);
    } else console.log("   (no single-market event open; skipped)");
    try { await lookup({ provider: "kalshi", id: "KXWC-30" }, KB); eq("multi-market event refused", false, true); }
    catch (e) { console.log("  ", (e as Error).message.slice(0, 120)); eq("multi-market event refused", /That's a Kalshi event with \d+ markets.*kalshi:KXWC-30-/.test((e as Error).message), true); }
    try { await lookup({ provider: "kalshi", id: "KXNOPE-NOPE" }, KB); eq("unknown ticker refused", false, true); }
    catch (e) { eq("unknown ticker refused", (e as Error).message, 'Kalshi market or event "KXNOPE-NOPE" not found'); }
  });

  it("linking a forecast later: whether a market still trades, and matching options to answers", async () => {
    console.log("— live: linking");
    const kOpen = await lookup({ provider: "kalshi", id: "KXWC-30-ESP" }, KB);
    eq("open Kalshi market trades", [kOpen.closed, marketProblem(kOpen)], [undefined, undefined]);
    const ks = await (await fetch(`${KB}/markets?status=settled&limit=50`)).json();
    const kDone = await lookup({ provider: "kalshi", id: ks.markets[0].ticker }, KB);
    console.log("   settled kalshi", ks.markets[0].ticker, "status", ks.markets[0].status, "->", kDone.closed);
    eq("settled Kalshi market refused", kDone.closed, "settled");
    const pOpen = await lookup({ provider: "polymarket", id: "will-marine-le-pen-win-the-2027-french-presidential-election" }, KB);
    eq("open Polymarket market trades", pOpen.closed, undefined);
    const pDone = await lookup({ provider: "polymarket", id: "will-kamala-harris-win-the-2024-democratic-presidential-nomination" }, KB);
    eq("settled Polymarket market refused", pDone.closed, "settled");
    const MF = "https://api.manifold.markets/v0";
    const search = (filter: string) => fetch(`${MF}/search-markets?term=&filter=${filter}&contractType=BINARY&sort=most-popular&limit=20`).then((r) => r.json());
    const mOpen = await lookup({ provider: "manifold", id: (await search("open"))[0].slug }, KB);
    eq("open Manifold question trades", mOpen.closed, undefined);
    const mDone = await lookup({ provider: "manifold", id: (await search("resolved"))[0].slug }, KB);
    eq("resolved Manifold question refused", mDone.closed, "settled");
    // Options named after a real event's answers match them; Other takes the rest.
    const kev = (await fetch(`${KB}/events?status=open&limit=200&with_nested_markets=true`).then((r) => r.json())).events
      .find((e: any) => e.mutually_exclusive && (e.markets?.length ?? 0) >= 3);
    if (kev) {
      const e = await lookupEvent({ provider: "kalshi", id: kev.event_ticker }, KB);
      const top = mappingChoices(e).filter((a) => a.state === "open").slice(0, 2);
      const options = [...top.map((a) => a.name.toUpperCase()), "Other"];
      const mapping = suggestMapping(options, e);
      console.log("  ", kev.event_ticker, options, "->", mapping);
      eq("Kalshi options matched by name", mapping, [...top.map((a) => a.id), ""]);
      eq("Kalshi mapping accepted", mappingProblem(options, mapping, e), undefined);
      const problem = eventLinkProblem(e, mapping as string[]);
      eq("Kalshi event linkable (or only unpriced)", problem === undefined || /no price/.test(problem), true);
    } else console.log("   (no open exclusive Kalshi event; skipped)");
    const pev = (await fetch("https://gamma-api.polymarket.com/events?closed=false&active=true&limit=50&order=volume24hr&ascending=false").then((r) => r.json()) as any[])
      .find((x) => x.negRisk && (x.markets?.length ?? 0) >= 3);
    if (pev) {
      const e = await lookupEvent({ provider: "polymarket", id: pev.slug }, KB);
      const top = mappingChoices(e).filter((a) => a.state === "open" && a.p !== undefined).slice(0, 2);
      const options = [...top.map((a) => a.name), "Any other"];
      const mapping = suggestMapping(options, e);
      console.log("  ", pev.slug, options, "->", mapping);
      eq("Polymarket options matched by name", mapping, [...top.map((a) => a.id), ""]);
      eq("Polymarket event linkable", eventLinkProblem(e, mapping as string[]), undefined);
    } else console.log("   (no open Polymarket event; skipped)");
  });

  it("practice mode: a resolved Manifold question and its benchmark", async () => {
    console.log("— live: practice");
    const q = await fetchQuestion(new Set());
    console.log("   practice:", q.question, q.yes ? "YES" : "NO", "bettors", q.bettors);
    eq("practice question has an id and time", [typeof q.id, q.closedTime > 0], ["string", true]);
    const p = await marketBefore(q);
    console.log("   market a week before close:", p);
    eq("benchmark is a probability or missing", p === undefined || (p > 0 && p < 1), true);
    eq("description is text", typeof (await fetchDescription(q.id)), "string");
    const again = await fetchQuestion(new Set([q.id]));
    eq("a seen question doesn't come back", again.id !== q.id, true);
  });
  it("practice topics: questions found on a topic belong to it", async () => {
    console.log("— live: practice topics");
    for (const topic of ["tech", "politics"]) {
      const q = await fetchQuestion(new Set(), Math.random, topic);
      const d = await fetchDetail(q.id);
      console.log(`   ${topic}: ${q.question} -> ${d.topics.join(", ")}`);
      assert.ok(d.topics.includes(topic), `${q.id} is on ${topic}`);
    }
    for (const filter of [{ topic: "tech", kind: "any" }, { topic: "any", kind: "date" }, { topic: "economy", kind: "number" }] as const) {
      const pick = await fetchRangeQuestion(new Set(), KB, new Set(), Math.random, Date.now(), filter);
      console.log(`   ${filter.topic}/${filter.kind}: ${pick.q.id} (${pick.q.kind}) ${pick.q.src.title} -> ${pick.topics.join(", ")}`);
      if (filter.kind !== "any") eq(`${pick.q.id} is a ${filter.kind}`, pick.q.kind, filter.kind);
      if (filter.topic !== "any") assert.ok(pick.topics.includes(filter.topic), `${pick.q.id} is on ${filter.topic}`);
    }
  });
  it("event cards: detection, answers, order, and the live stream", async () => {
    console.log("— live: event cards");
    // Detection: a market stays a market, an event with several answers becomes an event.
    const kev = (await fetch(`${KB}/events?status=open&limit=200&with_nested_markets=true`).then((r) => r.json())).events
      .find((e: any) => (e.markets?.length ?? 0) >= 3);
    eq("Kalshi market stays", await detectKind({ provider: "kalshi", id: kev.markets[0].ticker }, KB), { provider: "kalshi", id: kev.markets[0].ticker });
    eq("Kalshi event detected", await detectKind({ provider: "kalshi", id: kev.event_ticker }, KB), { provider: "kalshi", id: kev.event_ticker, kind: "event" });
    eq("unknown left as given", await detectKind({ provider: "kalshi", id: "KXNOPE-NOPE" }, KB), { provider: "kalshi", id: "KXNOPE-NOPE" });
    const k = kalshiEventQuote(await fetch(`${KB}/events/${kev.event_ticker}?with_nested_markets=false`).then((r) => r.json()))!;
    console.log("  ", kev.event_ticker, k.event.answers.length, "answers, ordered:", k.event.ordered, "exclusive:", k.event.exclusive);
    eq("Kalshi answers read", k.event.answers.length, kev.markets.length);
    eq("Kalshi open answers all live", k.event.answers.every((a) => a.live), true);
    if (kev.markets.every((m: any) => m.strike_type === "custom")) eq("a list of names isn't ordered", k.event.ordered, false);
    // A range event reads in its own order.
    const ranged = (await fetch(`${KB}/events?status=open&limit=200&with_nested_markets=true`).then((r) => r.json())).events
      .find((e: any) => e.markets?.some((m: any) => m.strike_type === "between"));
    if (ranged) {
      const r = kalshiEventQuote(await fetch(`${KB}/events/${ranged.event_ticker}?with_nested_markets=false`).then((x) => x.json()))!;
      console.log("  ", ranged.event_ticker, "ranges:", r.event.answers.slice(0, 3).map((a) => a.name).join(" | "));
      eq("ranges ordered", r.event.ordered, true);
    } else console.log("   (no open range event; skipped)");
    // Polymarket: an event with placeholders; tokens for every open answer.
    const pev = (await fetch("https://gamma-api.polymarket.com/events?closed=false&active=true&limit=50&order=volume24hr&ascending=false").then((r) => r.json()) as any[])
      .find((e) => e.negRisk && (e.markets?.length ?? 0) >= 5);
    eq("Polymarket event detected", (await detectKind({ provider: "polymarket", id: pev.slug }, KB)).kind, "event");
    eq("Polymarket market stays", await detectKind({ provider: "polymarket", id: pev.markets[0].slug }, KB), { provider: "polymarket", id: pev.markets[0].slug });
    const g = gammaEventQuote(await fetch(`https://gamma-api.polymarket.com/events/slug/${pev.slug}`).then((r) => r.json()))!;
    const open = shownAnswers(g.event).filter((a) => a.state === "open");
    console.log("  ", pev.slug, g.event.answers.length, "answers,", open.length, "open");
    eq("every open answer has a YES token", open.every((a) => !!a.token), true);
    // The stream sends a book for each YES token asked for.
    const tokens = open.slice(0, 5).map((a) => a.token!);
    const books = await new Promise<Set<string>>((resolve) => {
      const seen = new Set<string>();
      const ws = new WebSocket("wss://ws-subscriptions-clob.polymarket.com/ws/market");
      const done = () => { try { ws.close(); } catch { /* ignore */ } resolve(seen); };
      const timer = setTimeout(done, 15_000);
      ws.onopen = () => ws.send(JSON.stringify({ assets_ids: tokens, type: "market" }));
      ws.onmessage = (ev) => {
        let p: any; try { p = JSON.parse(String(ev.data)); } catch { return; }
        for (const e of Array.isArray(p) ? p : [p]) if (e?.event_type === "book" && tokens.includes(e.asset_id)) seen.add(e.asset_id);
        if (seen.size === tokens.length) { clearTimeout(timer); done(); }
      };
    });
    console.log("   stream: books for", books.size, "of", tokens.length, "tokens");
    eq("a book for every token", books.size, tokens.length);
  });
  it("range events behind number forecasts: distribution, steps and settlement", async () => {
    console.log("— live: range events (number forecasts)");
    // Settled Kalshi events resolve to the value Kalshi reports.
    const fed = await lookupRange({ provider: "kalshi", id: "KXFED-26OCT" }, KB);
    eq("KXFED step", fed.step, 0.25);
    eq("KXFED settled value", rangeResolution(fed, fed.step), { value: 4 });
    const cpi = await lookupRange({ provider: "kalshi", id: "KXCPIYOY-26SEP" }, KB);
    eq("KXCPIYOY step and unit", [cpi.step, cpi.unit], [0.1, "%"]);
    eq("KXCPIYOY settled value", rangeResolution(cpi, cpi.step), { value: 3.7 });

    // An open daily-high event: brackets that tile, a monotone CDF, a median inside it.
    const open = await (await fetch(`${KB}/events?series_ticker=KXHIGHNY&status=open&limit=5`)).json();
    const ticker = open.events?.[0]?.event_ticker as string | undefined;
    assert.ok(ticker, "an open KXHIGHNY event");
    const ny = await lookupRange({ provider: "kalshi", id: ticker }, KB);
    console.log("   kalshi:", ny.title, ny.kind, "step", ny.step, "unit", ny.unit, ny.markets.length, "markets");
    eq("KXHIGHNY brackets", [ny.kind, ny.step], ["brackets", 1]);
    const c = marketCdf(ny, ny.step);
    assert.ok(typeof c !== "string", `KXHIGHNY CDF: ${c}`);
    if (typeof c !== "string") {
      eq("CDF increasing", c.cum.every((x, i) => x >= 0 && x <= 1 && (i === 0 || x >= c.cum[i - 1])), true);
      const med = marketQuantile(c, 0.5);
      console.log("   median", med, "live edges", liveEdges(c).edges.length);
      eq("median inside the edges", med >= c.edges[0] - 5 && med <= c.edges[c.edges.length - 1] + 5, true);
    }
    eq("open event unresolved", rangeResolution(ny, ny.step), null);

    // Not a number: a yes/no market's event, and Manifold.
    await assert.rejects(lookupRange({ provider: "manifold", id: "x" }, KB), /Manifold/);

    // Polymarket: most active negRisk events of numbers read as one; at least one must.
    const evs = await (await fetch("https://gamma-api.polymarket.com/events?closed=false&active=true&order=volume24hr&ascending=false&limit=100")).json();
    let read = 0, tried = 0;
    for (const e of evs) {
      if (!e.negRisk || !/(price|temperature|high|°|%|how many|inflation|GDP|rate)/i.test(e.title)) continue;
      tried++;
      try {
        const src = await lookupRange({ provider: "polymarket", id: e.slug }, KB);
        const pc = marketCdf(src, src.step);
        if (typeof pc !== "string") { read++; if (read === 1) console.log("   polymarket:", src.title, src.kind, "step", src.step, "unit", src.unit); }
      } catch { /* refused: not a range event */ }
      if (read >= 2 || tried >= 25) break;
    }
    console.log(`   polymarket: read ${read} of ${tried} candidate events`);
    assert.ok(read >= 1, "at least one Polymarket range event reads as a distribution");
  });

  it("date ladders behind date forecasts: deadlines, distribution and refusals", async () => {
    console.log("— live: date ladders (date forecasts)");
    // Kalshi "When will…?": deadlines in order, a CDF that only rises, still open.
    const fus = await lookupDateRange({ provider: "kalshi", id: "KXFUSION" }, KB);
    console.log("   kalshi:", fus.title, fus.markets.map((m) => `${m.name} -> ${isoOf(m.iv.hi!)}`).join(" | "));
    eq("KXFUSION is a ladder by day", [fus.kind, fus.step, fus.unit], ["ladder", 1, ""]);
    eq("deadlines sorted", fus.markets.every((m, i) => i === 0 || m.iv.hi! > fus.markets[i - 1].iv.hi!), true);
    eq("\"Before 2030\" is Dec 31, 2029", fus.markets.some((m) => m.name === "Before 2030" && isoOf(m.iv.hi!) === "2029-12-31"), true);
    const fc = marketCdf(fus, 1);
    assert.ok(typeof fc !== "string", `KXFUSION CDF: ${fc}`);
    if (typeof fc !== "string") {
      eq("open top", fc.openTop, true);
      eq("CDF rises", fc.cum.every((x, i) => x >= 0 && x <= 1 && (i === 0 || x >= fc.cum[i - 1])), true);
      eq("median after today", marketQuantile(fc, 0.5) > fus.dates!.today, true);
    }
    eq("KXFUSION unresolved", [dateResolution(fus), dateMarketEnded(fus)], [null, undefined]);

    // Refusals: a rate event (its markets are ranges, not deadlines) and Manifold.
    await assert.rejects(lookupDateRange({ provider: "kalshi", id: "KXFED-26OCT" }, KB), /Only one market|Not every market/);
    await assert.rejects(lookupDateRange({ provider: "manifold", id: "x" }, KB), /Manifold/);

    // Polymarket "…by …?" events: of the most active, at least one reads as a ladder.
    const evs = await (await fetch("https://gamma-api.polymarket.com/events?closed=false&active=true&order=volume24hr&ascending=false&limit=200")).json();
    let read = 0, tried = 0, refusedNeg = false;
    for (const e of evs) {
      if (e.negRisk) {
        if (!refusedNeg) { await assert.rejects(lookupDateRange({ provider: "polymarket", id: e.slug }, KB), /Only one market/); refusedNeg = true; }
        continue;
      }
      if (!/\b(by|before)\b/i.test(e.title)) continue;
      tried++;
      try {
        const src = await lookupDateRange({ provider: "polymarket", id: e.slug }, KB);
        const pc = marketCdf(src, 1);
        if (typeof pc !== "string" && pc.cum.every((x, i) => i === 0 || x >= pc.cum[i - 1])) {
          read++;
          if (read === 1) console.log("   polymarket:", src.title, src.markets.map((m) => isoOf(m.iv.hi!)).join(", "), "dropped:", src.dropped ?? []);
        }
      } catch { /* refused: not a date ladder */ }
      if (read >= 2 || tried >= 25) break;
    }
    console.log(`   polymarket: read ${read} of ${tried} candidate events`);
    assert.ok(read >= 1, "at least one Polymarket \"by\" event reads as a date ladder");
    eq("a one-winner Polymarket event was refused", refusedNeg, true);

    // "…continues through …?": read as when it ends. The Iran ceasefire of May 2026 was still going through May 24
    // and had ended by May 25.
    const iran = await lookupDateRange({ provider: "polymarket", id: "iran-ceasefire-continues-through" }, KB);
    console.log("   how long:", iran.title, iran.markets.map((m) => `${isoOf(m.iv.hi!)}:${m.state}`).join(", "));
    eq("read as when it ends", iran.until, true);
    const ir = dateResolution(iran);
    eq("ended on May 25", ir && "value" in ir ? isoOf(ir.value) : ir, "2026-05-25");
    // Open ones: the chance it has ended rises with the deadline.
    let until = 0;
    for (const e of evs) {
      if (e.negRisk || !/continues? through/i.test(e.title)) continue;
      const src = await lookupDateRange({ provider: "polymarket", id: e.slug }, KB).catch(() => undefined);
      const uc = src && marketCdf(src, 1);
      if (!src || typeof uc !== "object") continue;
      eq(`${e.slug} read as when it ends`, src.until, true);
      eq(`${e.slug} CDF rises`, uc.cum.every((x, i) => i === 0 || x >= uc.cum[i - 1] - 0.05), true);
      console.log("   how long (open):", src.title, src.markets.map((m) => `${isoOf(m.iv.hi!)}:${m.p ?? m.state}`).join(", "));
      if (++until >= 2) break;
    }
    console.log(`   how long: read ${until} open "continues through" events`);
  });
  it("linking number and date forecasts later: reading real events through the Link window's steps", async () => {
    console.log("— live: linking number and date forecasts");
    const today = isoOf(Math.floor(Date.now() / 86_400_000));
    // A number forecast at the market's own 10/50/90 points: accepted, with no warning about the median.
    const kev = (await fetch(`${KB}/events?series_ticker=KXCPIYOY&status=open&limit=10`).then((r) => r.json())).events as { event_ticker: string }[];
    let linkedNumber = false;
    for (const e of kev) {
      const probe = numericFromFrontmatter("x.md", "x", { type: "forecast", kind: "number", value_unit: "%", value_step: 0.1, quantiles: [1, 2, 3], created: today, status: "open" })!;
      const r = await readForLink(probe, `kalshi:${e.event_ticker}`, KB);
      const c = readCdf(r);
      if (!c || c.edges.length < 2 || c.cum[0] > 0.1 || c.cum[c.cum.length - 1] < 0.9) continue;
      const q = [0.1, 0.5, 0.9].map((p) => Math.round(marketQuantile(c, p) * 10) / 10);
      if (!(q[0] <= q[1] && q[1] <= q[2])) continue;
      const f = numericFromFrontmatter("x.md", "x", { type: "forecast", kind: "number", value_unit: "%", value_step: 0.1, quantiles: q, created: today, status: "open" })!;
      const check = linkCheck(f, r, true, 0);
      console.log(`   kalshi: ${e.event_ticker} at ${q.join(" / ")}:`, check);
      eq("a CPI event at the market's points links cleanly", check, { warnings: [] });
      eq("unconfirmed is stopped", linkCheck(f, r, false, 0).problem, "Check that the event asks the same question first.");
      linkedNumber = true;
      break;
    }
    assert.ok(linkedNumber, "some open KXCPIYOY event reads with its range inside 10–90%");

    // A date forecast after today: KXFUSION reads through the window's steps, and a CPI event is refused for it.
    const later = numericFromFrontmatter("x.md", "x", { type: "forecast", kind: "date", quantiles: ["2028-01-01", "2032-01-01", "2040-01-01"], created: today, status: "open" })!;
    const fus = await readForLink(later, "kalshi:KXFUSION", KB);
    eq("KXFUSION reads as a date ladder", [fus.src.kind, readCdf(fus)?.openTop], ["ladder", true]);
    eq("KXFUSION can be linked", linkCheck(later, fus, true, 0).problem, undefined);
    await assert.rejects(readForLink(later, `kalshi:${kev[0].event_ticker}`, KB), /Not every market|Only one market/);
  });

  it("Kalshi's archive and practice with numbers and dates", { timeout: 300_000 }, async () => {
    console.log("— live: Kalshi archive, range practice");
    // A market and an event that settled months ago: gone from /markets, found in the archive.
    eq("archived market resolves", await checkResolution({ provider: "kalshi", id: "KXCPIYOY-26AUG-T3.3" }, KB), { result: "yes" });
    const old = await lookupRange({ provider: "kalshi", id: "KXCPIYOY-26AUG" }, KB);
    const r = rangeResolution(old, old.step);
    console.log("   archived event:", old.title, old.markets.length, "markets ->", JSON.stringify(r), "closed", old.closedAt && new Date(old.closedAt).toISOString());
    assert.ok(old.markets.length >= 10, "archived event has its markets");
    assert.ok(r && "value" in r, "archived event settles on one value");
    assert.ok(old.closedAt !== undefined, "archived event has a close time");

    // Practice questions: settled, read a week before the answer, with a reading that day.
    const tried = new Set<string>(), seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const { q, reading } = await fetchRangeQuestion(seen, KB, tried);
      seen.add(q.id);
      console.log(`   practice: ${q.id} (${q.kind}, ${readingMarkets(q).length} markets, ${((Date.now() - t0) / 1000).toFixed(1)}s) ${q.src.title}`);
      console.log(`     ${rangeAskedLine(q)} answer ${JSON.stringify(q.result)} · market edges ${reading.edges.length}`);
      eq(`${q.id} as of a week before`, q.knownAt - q.asOf, 7 * 86_400_000);
      assert.ok(q.knownAt < Date.now(), "settled in the past");
      assert.ok(reading.edges.length >= 1 && reading.cum.every((c, k) => c >= 0 && c <= 1 && (k === 0 || c >= reading.cum[k - 1])), "a rising reading");
      if (q.kind === "date") {
        const first = "value" in q.result ? q.result.value : q.result.lo;
        assert.ok(first === undefined || q.asOf < first * 86_400_000, "as of before it can have happened");
      }
    }
  });
});
