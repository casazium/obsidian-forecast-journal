import { ok, routes } from "../helpers";
import { __requests, __setRequestHandler } from "obsidian";
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BENCHMARK_DAYS, MAX_SKIPPED, MIN_BETTORS, PAGES, PracticeQuestion, PracticeRecord, applyPractice, askedLine, benchmarkTime,
  fetchDescription, fetchDetail, fetchQuestion, marketBefore, practiceStats, revealLines, searchUrl, statsLine, toQuestion,
} from "../../src/journal/practice";
import { brier, calibrationBins, summarize } from "../../src/journal/scoring";
import { forecast } from "../helpers";

const DAY = 86_400_000;
const CLOSE = Date.UTC(2024, 10, 16);
const CREATED = Date.UTC(2024, 0, 1);

/** A resolved Manifold market as search-markets returns it. */
const mf = (m: Record<string, unknown> = {}) => ({
  id: "abc123", question: "Will it happen?", url: "https://manifold.markets/x/will-it-happen", outcomeType: "BINARY",
  isResolved: true, resolution: "YES", createdTime: CREATED, closeTime: CLOSE, resolutionTime: CLOSE + DAY, uniqueBettorCount: 50, ...m,
});
const Q: PracticeQuestion = { id: "abc123", question: "Will it happen?", url: "https://manifold.markets/x/will-it-happen", yes: true, createdTime: CREATED, closedTime: CLOSE, bettors: 50 };
const rec = (r: Partial<PracticeRecord> = {}): PracticeRecord => ({ id: "a", question: "Q?", p: 0.7, yes: true, at: 1, ...r });

afterEach(() => __setRequestHandler(null));

describe("practice: toQuestion", () => {
  it("takes a popular resolved yes/no market", () => {
    assert.deepEqual(toQuestion(mf()), Q);
    assert.equal(toQuestion(mf({ resolution: "NO" }))!.yes, false);
  });
  it("uses the earlier of close and resolution", () => {
    assert.equal(toQuestion(mf({ resolutionTime: CLOSE - 5 * DAY }))!.closedTime, CLOSE - 5 * DAY);
    assert.equal(toQuestion(mf({ resolutionTime: undefined }))!.closedTime, CLOSE);
    assert.equal(toQuestion(mf({ closeTime: undefined }))!.closedTime, CLOSE + DAY);
    assert.equal(toQuestion(mf({ closeTime: 0 }))!.closedTime, CLOSE + DAY);
  });
  it("leaves out optional fields it doesn't have", () => {
    const q = toQuestion(mf({ url: "", createdTime: undefined }))!;
    assert.equal("url" in q, false);
    assert.equal("createdTime" in q, false);
    assert.equal("createdTime" in toQuestion(mf({ createdTime: 0 }))!, false);
    assert.equal("url" in toQuestion(mf({ url: 5 }))!, false);
  });
  it("trims the id and question", () => {
    const q = toQuestion(mf({ id: " x ", question: "  Q?  " }))!;
    assert.equal(q.id, "x");
    assert.equal(q.question, "Q?");
  });
  it("accepts a question open just over a week", () => {
    assert.ok(toQuestion(mf({ createdTime: CLOSE - 7 * DAY - 1 })));
  });
  it("accepts exactly MIN_BETTORS traders, and numeric strings", () => {
    assert.ok(toQuestion(mf({ uniqueBettorCount: MIN_BETTORS })));
    assert.ok(toQuestion(mf({ uniqueBettorCount: String(MIN_BETTORS) })));
  });
  const bad: [string, Record<string, unknown>][] = [
    ["too few traders", { uniqueBettorCount: MIN_BETTORS - 1 }],
    ["no trader count", { uniqueBettorCount: undefined }],
    ["not binary", { outcomeType: "MULTIPLE_CHOICE" }],
    ["unresolved", { isResolved: false }],
    ["isResolved missing", { isResolved: undefined }],
    ["cancelled", { resolution: "CANCEL" }],
    ["resolved to a probability", { resolution: "MKT" }],
    ["no resolution", { resolution: null }],
    ["lowercase resolution", { resolution: "yes" }],
    ["no id", { id: undefined }],
    ["blank id", { id: "  " }],
    ["numeric id", { id: 5 }],
    ["no question", { question: undefined }],
    ["blank question", { question: " " }],
    ["no times", { closeTime: undefined, resolutionTime: undefined }],
    ["zero times", { closeTime: 0, resolutionTime: 0 }],
    ["garbage times", { closeTime: "soon", resolutionTime: null }],
    ["open exactly a week", { createdTime: CLOSE - 7 * DAY }],
    ["open a day", { createdTime: CLOSE - DAY }],
    ["resolved within a week of creation", { createdTime: CLOSE - 30 * DAY, resolutionTime: CLOSE - 25 * DAY }],
  ];
  for (const [name, m] of bad) it(`refuses: ${name}`, () => assert.equal(toQuestion(mf(m)), undefined));
  it("refuses non-objects", () => {
    for (const v of [null, undefined, 5, "x"]) assert.equal(toQuestion(v as never), undefined);
  });
});

describe("practice: fetchQuestion", () => {
  it("asks for popular resolved binary markets at a random page", async () => {
    routes({ "/search-markets": ok([mf()]) });
    const q = await fetchQuestion(new Set(), () => 0.5);
    assert.deepEqual(q, Q);
    assert.deepEqual(__requests, [searchUrl(5 * 100)]);
    assert.match(__requests[0], /filter=resolved&contractType=BINARY&sort=most-popular&limit=100&offset=500$/);
  });
  it("never asks past offset 1000, Manifold's limit", async () => {
    routes({ "/search-markets": ok([mf()]) });
    await fetchQuestion(new Set(), () => 0.999999);
    assert.ok(__requests[0].endsWith("offset=1000"));
    assert.equal((PAGES - 1) * 100, 1000);
  });
  it("picks at random among the usable ones", async () => {
    const list = [mf({ id: "a" }), mf({ id: "b", uniqueBettorCount: 1 }), mf({ id: "c" }), mf({ id: "d" })];
    routes({ "/search-markets": ok(list) });
    // rand: page pick, then item pick (3 usable: a, c, d).
    const seq = (xs: number[]) => { let i = 0; return () => xs[i++ % xs.length]; };
    assert.equal((await fetchQuestion(new Set(), seq([0, 0]))).id, "a");
    assert.equal((await fetchQuestion(new Set(), seq([0, 0.5]))).id, "c");
    assert.equal((await fetchQuestion(new Set(), seq([0, 0.99]))).id, "d");
  });
  it("skips questions already seen, trying other pages, then the first", async () => {
    let calls = 0;
    routes({ "/search-markets": () => (++calls <= 3 ? ok([mf({ id: "seen" })]) : ok([mf({ id: "seen" }), mf({ id: "new" })])) });
    const q = await fetchQuestion(new Set(["seen"]), () => 0.3);
    assert.equal(q.id, "new");
    assert.equal(__requests.length, 4);
    assert.ok(__requests[3].endsWith("offset=0"));
  });
  it("tolerates a page that isn't a list", async () => {
    let calls = 0;
    routes({ "/search-markets": () => (++calls === 1 ? ok({ error: "x" }) : ok([mf()])) });
    assert.equal((await fetchQuestion(new Set(), () => 0)).id, "abc123");
  });
  it("gives up when nothing new turns up", async () => {
    routes({ "/search-markets": ok([mf({ id: "seen" }), mf({ id: "x", resolution: "CANCEL" })]) });
    await assert.rejects(fetchQuestion(new Set(["seen"]), () => 0), /Couldn't find a new practice question/);
    assert.equal(__requests.length, 4);
  });
  it("gives up on empty pages", async () => {
    routes({ "/search-markets": ok([]) });
    await assert.rejects(fetchQuestion(new Set()), /Couldn't find/);
  });
  it("reports HTTP errors", async () => {
    routes({ "/search-markets": { status: 429, json: null } });
    await assert.rejects(fetchQuestion(new Set()), /rate limiting/);
    routes({ "/search-markets": { status: 500, json: null } });
    await assert.rejects(fetchQuestion(new Set()), /Manifold: HTTP 500/);
    routes({});
    await assert.rejects(fetchQuestion(new Set()), /HTTP 404/);
  });
});

describe("practice: benchmark", () => {
  it("is a week before close", () => {
    assert.equal(benchmarkTime(Q), CLOSE - BENCHMARK_DAYS * DAY);
    assert.equal(benchmarkTime({ ...Q, createdTime: undefined }), CLOSE - BENCHMARK_DAYS * DAY);
  });
  it("is missing for a question open a week or less", () => {
    assert.equal(benchmarkTime({ ...Q, createdTime: CLOSE - BENCHMARK_DAYS * DAY }), undefined);
    assert.equal(benchmarkTime({ ...Q, createdTime: CLOSE - 3 * DAY }), undefined);
    assert.equal(benchmarkTime({ ...Q, createdTime: CLOSE - BENCHMARK_DAYS * DAY - 1 }), CLOSE - BENCHMARK_DAYS * DAY);
  });
  it("reads the price after the last trade before it", async () => {
    routes({ "/bets": ok([{ probAfter: 0.21 }]) });
    assert.equal(await marketBefore(Q), 0.21);
    assert.deepEqual(__requests, [`https://api.manifold.markets/v0/bets?contractId=abc123&beforeTime=${CLOSE - 7 * DAY}&limit=1`]);
  });
  it("encodes the id", async () => {
    routes({ "/bets": ok([{ probAfter: "0.5" }]) });
    assert.equal(await marketBefore({ ...Q, id: "a/b" }), 0.5);
    assert.match(__requests[0], /contractId=a%2Fb&/);
  });
  it("has none without a usable price", async () => {
    for (const body of [[], null, {}, [{}], [{ probAfter: 0 }], [{ probAfter: 1 }], [{ probAfter: -0.1 }], [{ probAfter: "x" }]]) {
      routes({ "/bets": ok(body) });
      assert.equal(await marketBefore(Q), undefined, JSON.stringify(body));
    }
  });
  it("doesn't ask when there's no benchmark time", async () => {
    routes({ "/bets": ok([{ probAfter: 0.3 }]) });
    assert.equal(await marketBefore({ ...Q, createdTime: CLOSE - DAY }), undefined);
    assert.equal(__requests.length, 0);
  });
  it("passes HTTP errors on", async () => {
    routes({ "/bets": { status: 503, json: null } });
    await assert.rejects(marketBefore(Q), /HTTP 503/);
  });
});

describe("practice: description", () => {
  it("fetches and trims it", async () => {
    routes({ "/market/abc": ok({ textDescription: "  Resolves YES if…  " }) });
    assert.equal(await fetchDescription("abc"), "Resolves YES if…");
    assert.deepEqual(__requests, ["https://api.manifold.markets/v0/market/abc"]);
  });
  it("is empty when missing", async () => {
    for (const body of [{}, null, { textDescription: 5 }]) {
      routes({ "/market/": ok(body) });
      assert.equal(await fetchDescription("abc"), "");
    }
  });
  it("passes errors on", async () => {
    routes({});
    await assert.rejects(fetchDescription("abc"), /HTTP 404/);
  });
});

describe("practice: stats", () => {
  it("is empty with no answers", () => {
    const s = practiceStats([]);
    assert.deepEqual(s, { n: 0, you: undefined, vsMarketN: 0, youVsMarket: undefined, market: undefined, right: 0, bins: [] });
  });
  it("averages Brier, and compares with the market only where it had a price", () => {
    const rs = [rec({ id: "a", p: 0.8, yes: true, marketP: 0.6 }), rec({ id: "b", p: 0.3, yes: false }), rec({ id: "c", p: 0.4, yes: true, marketP: 0.9 })];
    const s = practiceStats(rs);
    assert.equal(s.n, 3);
    assert.ok(Math.abs(s.you! - (0.04 + 0.09 + 0.36) / 3) < 1e-12);
    assert.equal(s.vsMarketN, 2);
    assert.ok(Math.abs(s.youVsMarket! - (0.04 + 0.36) / 2) < 1e-12);
    assert.ok(Math.abs(s.market! - (0.16 + 0.01) / 2) < 1e-12);
  });
  it("counts the right side of 50%, a 50% as half", () => {
    const rs = [rec({ p: 0.8, yes: true }), rec({ p: 0.8, yes: false }), rec({ p: 0.2, yes: false }), rec({ p: 0.5, yes: true }), rec({ p: 0.5, yes: false })];
    assert.equal(practiceStats(rs).right, 3);
  });
  it("ignores corrupt records", () => {
    const s = practiceStats([rec({ p: NaN }), rec({ p: 1.5 }), rec({ p: -0.1 }), rec({ p: "x" as never }), rec({ p: 0.6 })]);
    assert.equal(s.n, 1);
  });
  it("bins calibration in fifths by default, or as asked", () => {
    const rs = [rec({ p: 0.05, yes: false }), rec({ p: 0.15, yes: true }), rec({ p: 0.9, yes: true })];
    const s = practiceStats(rs);
    assert.deepEqual(s.bins.map((b) => [b.lo, b.hi, b.n, b.hitRate]), [[0, 0.2, 2, 0.5], [0.8, 1, 1, 1]]);
    assert.equal(practiceStats(rs, 10).bins.length, 3);
  });
});

describe("calibrationBins", () => {
  it("puts 1 in the last bin and edges in the upper bin", () => {
    const b = calibrationBins([{ p: 1, yes: true }, { p: 0.5, yes: false }, { p: 0, yes: false }], 2);
    assert.deepEqual(b.map((x) => [x.lo, x.n]), [[0, 1], [0.5, 2]]);
  });
  it("matches what summarize reports", () => {
    const fs = [forecast({ forecast: 0.3, result: "no" }), forecast({ forecast: 0.75, result: "yes", path: "b.md" })];
    const s = summarize(fs, "latest");
    assert.deepEqual(calibrationBins(s.scored.flatMap((x) => x.pairs)), s.bins);
  });
  it("has no bins for no pairs", () => assert.deepEqual(calibrationBins([]), []));
});

describe("practice: text", () => {
  it("explains Brier before any practice", () => assert.match(statsLine(practiceStats([])), /No practice yet.*0\.25/));
  it("summarizes without a market", () => {
    assert.equal(statsLine(practiceStats([rec({ p: 0.7, yes: true })])), "1 practiced · your Brier 0.090 · right side of 50% on 1 of 1 (lower Brier is better)");
  });
  it("compares with the market on the same questions", () => {
    assert.equal(statsLine(practiceStats([rec({ p: 0.7, yes: true, marketP: 0.9 })])),
      "1 practiced · your Brier 0.090 · market a week out 0.010 · right side of 50% on 1 of 1 (lower Brier is better)");
  });
  it("says when the market comparison covers fewer questions", () => {
    const line = statsLine(practiceStats([rec({ id: "a", p: 0.7, yes: true, marketP: 0.9 }), rec({ id: "b", p: 0.5, yes: false })]));
    assert.equal(line, "2 practiced · your Brier 0.170 · market a week out 0.010 (you 0.090 on those 1) · right side of 50% on 1.5 of 2 (lower Brier is better)");
  });
  it("tells you the date to forecast as of", () => {
    assert.equal(askedLine(Q), "Asked 2024-01-01; trading closed 2024-11-16. Forecast as if it's 2024-11-09: the market's price then is your benchmark.");
    assert.equal(askedLine({ ...Q, createdTime: undefined }), "Trading closed 2024-11-16. Forecast as if it's 2024-11-09: the market's price then is your benchmark.".replace("Trading", "trading"));
  });
  it("says when there's no benchmark", () => {
    assert.match(askedLine({ ...Q, createdTime: CLOSE - DAY }), /^Asked 2024-11-15; trading closed 2024-11-16\. It was open less than 7 days, so there's no market benchmark\.$/);
  });
  it("reveals the outcome and both scores", () => {
    assert.deepEqual(revealLines(Q, 0.35, 0.12), [
      "Resolved YES.", "You said 35%: Brier 0.423.", "The market a week before close said 12%: Brier 0.774. You beat the market.",
    ]);
    assert.deepEqual(revealLines({ ...Q, yes: false }, 0.35, 0.12)[2], "The market a week before close said 12%: Brier 0.014. The market did better.");
    assert.equal(revealLines({ ...Q, yes: false }, 0.35, 0.12)[0], "Resolved NO.");
    assert.match(revealLines(Q, 0.4, 0.4)[2], /A tie with the market\.$/);
  });
  it("reveals without a market price", () => {
    assert.deepEqual(revealLines(Q, 0.995, undefined), ["Resolved YES.", "You said 99.5%: Brier 0.000.", "No market price from a week before close to compare with."]);
    assert.equal(revealLines(Q, 0.005, undefined)[1], `You said 0.5%: Brier ${brier(0.005, true).toFixed(3)}.`);
  });
});

describe("practice: saving", () => {
  it("starts the lists", () => {
    assert.deepEqual(applyPractice({}, {}), { practice: [], practiceSkipped: [] });
    assert.deepEqual(applyPractice({}, { record: rec(), skipped: "z" }), { practice: [rec()], practiceSkipped: ["z"] });
  });
  it("adds answers, replacing an earlier answer to the same question", () => {
    const st = { practice: [rec({ id: "a", p: 0.2 }), rec({ id: "b" })] };
    assert.deepEqual(applyPractice(st, { record: rec({ id: "a", p: 0.9 }) }).practice.map((r) => [r.id, r.p]), [["b", 0.7], ["a", 0.9]]);
    assert.equal(st.practice.length, 2, "doesn't change the input");
  });
  it("remembers a skip once", () => {
    assert.deepEqual(applyPractice({ practiceSkipped: ["a"] }, { skipped: "a" }).practiceSkipped, ["a"]);
    assert.deepEqual(applyPractice({ practiceSkipped: ["a"] }, { skipped: "b" }).practiceSkipped, ["a", "b"]);
    assert.deepEqual(applyPractice({ practiceSkipped: ["a"] }, { skipped: "" }).practiceSkipped, ["a"]);
  });
  it("keeps only the newest skips", () => {
    const many = Array.from({ length: MAX_SKIPPED }, (_, i) => `s${i}`);
    const out = applyPractice({ practiceSkipped: many }, { skipped: "new" }).practiceSkipped;
    assert.equal(out.length, MAX_SKIPPED);
    assert.equal(out[0], "s1");
    assert.equal(out[out.length - 1], "new");
  });
});

describe("practice: topics", () => {
  it("searches a topic's main Manifold slug, and none for any topic", () => {
    assert.ok(searchUrl(0, "tech").endsWith("&offset=0&topicSlug=technology-default"));
    assert.equal(searchUrl(200, "any"), searchUrl(200));
    assert.ok(!searchUrl(200).includes("topicSlug"));
    assert.ok(!searchUrl(0, "astrology").includes("topicSlug"));
  });

  it("asks only for questions on the topic chosen, first page last", async () => {
    routes({ "/search-markets": ok([]) });
    await assert.rejects(fetchQuestion(new Set(), () => 0.5, "sports"), /Couldn't find a new practice question on Sports\. Try again later, or choose another topic\./);
    assert.ok(__requests.length >= 2);
    assert.ok(__requests.every((u) => u.includes("&topicSlug=sports-default")));
    assert.ok(__requests.at(-1)!.includes("offset=0&"));
  });

  it("finds a question on a topic like any other", async () => {
    routes({ "/search-markets": ok([mf()]) });
    assert.deepEqual(await fetchQuestion(new Set(), () => 0, "crypto"), Q);
    assert.match(__requests[0], /topicSlug=crypto-speculation$/);
  });

  it("says nothing about topics when none was chosen", async () => {
    routes({ "/search-markets": ok([]) });
    await assert.rejects(fetchQuestion(new Set(), () => 0), (e: Error) => e.message === "Couldn't find a new practice question. Try again later.");
  });

  it("reads a question's description and topics from its detail", async () => {
    routes({ "/market/abc": ok({ textDescription: " Resolves YES if… ", groupSlugs: ["ai", "openai", "technology-default", "us-politics"] }) });
    assert.deepEqual(await fetchDetail("abc"), { description: "Resolves YES if…", topics: ["politics", "tech"] });
  });

  it("has no topics when the detail has none it knows, or no list", async () => {
    for (const groupSlugs of [undefined, null, "ai", [], ["fun", "personal"], [5]]) {
      routes({ "/market/abc": ok({ textDescription: "x", groupSlugs }) });
      assert.deepEqual((await fetchDetail("abc")).topics, [], JSON.stringify(groupSlugs));
    }
    routes({ "/market/abc": ok(null) });
    assert.deepEqual(await fetchDetail("abc"), { description: "", topics: [] });
  });

  it("passes the detail's errors on", async () => {
    routes({ "/market/abc": { status: 429, json: null } });
    await assert.rejects(fetchDetail("abc"), /rate limiting/);
  });

  it("keeps an answer's topics through applyPractice", () => {
    const r = rec({ topics: ["crypto"] });
    assert.deepEqual(applyPractice({}, { record: r }).practice, [r]);
  });
});
