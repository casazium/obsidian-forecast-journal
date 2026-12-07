import { FakeApp, at, gamma, host, kalshiMarket, ok, routes } from "../helpers";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { Notice, TFile, __setRequestHandler } from "obsidian";
import { createForecast, eolOf, forecastForFile, listForecasts, migrateHistories, resolveForecast, setExcluded, setResolves, updateForecast } from "../../src/journal/store";
import { checkAllResolutions } from "../../src/journal/resolver";
import { saveAllDrafts, saveDraft } from "../../src/journal/inline";
import { parseHistory } from "../../src/journal/history";

afterEach(() => { __setRequestHandler(null); Notice.log.length = 0; mock.timers.reset(); });

describe("createForecast", () => {
  it("writes frontmatter, a market block and the standard sections", async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "Forecasts", {
      question: "Will X happen by June?", forecast: 0.33333, market: { provider: "polymarket", id: "slug", outcome: "No" }, marketP: 0.41056,
      resolves: "2027-06-30", topic: "Politics", reasoning: "  Base rate is low.  ", origin: "[[Daily/2026-12-06]]",
    });
    assert.equal(file.path, "Forecasts/Will X happen by June.md");
    assert.ok(app.folders.has("Forecasts"));
    const fm = app.fm(file.path);
    assert.deepEqual(
      [fm.type, fm.question, fm.market, fm.outcome, fm.forecast, fm.market_p, fm.forecast_initial, fm.market_p_initial, fm.resolves, fm.topic, fm.origin, fm.status],
      ["forecast", "Will X happen by June?", "polymarket:slug", "No", 0.3333, 0.4106, 0.3333, 0.4106, "2027-06-30", "Politics", "[[Daily/2026-12-06]]", "open"],
    );
    assert.match(String(fm.created), /^\d{4}-\d{2}-\d{2}$/);
    assert.match(String(fm.updated), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.deepEqual(parseHistory(fm.history).map((h) => [h.p, h.m]), [[0.3333, 0.4106]]);
    const body = app.body(file.path);
    assert.match(body, /```market\npolymarket:slug\noutcome: No\n```\n\n```forecast-chart\n```\n\n## Reasoning/);
    assert.match(body, /## Reasoning\nBase rate is low\.\n\n## What would change my mind\n- \n\n## Log\n- .* · created · me 33\.3% · market 41\.1%\n$/);
    const f = forecastForFile(app as never, file)!;
    assert.deepEqual([f.status, f.forecast, f.marketP, f.market?.outcome], ["open", 0.3333, 0.4106, "No"]);
  });

  it("marks a forecast made in blind mode, but only if it has a market to be blind to", async () => {
    const app = new FakeApp();
    const mkt = { provider: "kalshi" as const, id: "KXA" };
    const blind = await createForecast(app as never, "F", { question: "A?", forecast: 0.3, market: mkt, marketP: 0.5, blind: true });
    assert.equal(app.fm(blind.path).blind, true);
    assert.equal(forecastForFile(app as never, blind)!.blind, true);
    const seen = await createForecast(app as never, "F", { question: "B?", forecast: 0.3, market: mkt, marketP: 0.5 });
    const noMarket = await createForecast(app as never, "F", { question: "C?", forecast: 0.3, blind: true });
    for (const f of [seen, noMarket]) {
      assert.ok(!("blind" in app.fm(f.path)), f.path);
      assert.ok(!("blind" in forecastForFile(app as never, f)!));
    }
  });

  it("leaves out everything optional", async () => {
    const app = new FakeApp();
    const file = await createForecast(app as never, "", { question: "Q", forecast: 0.5 });
    assert.equal(file.path, "Q.md");
    const fm = app.fm(file.path);
    for (const k of ["market", "outcome", "market_p", "market_p_initial", "resolves", "topic", "origin"]) assert.ok(!(k in fm), k);
    assert.doesNotMatch(app.body(file.path), /```market/);
    assert.match(app.body(file.path), /^\n```forecast-chart\n```\n\n## Reasoning/);
    assert.match(app.body(file.path), /## Reasoning\n- \n/);
    assert.match(app.body(file.path), /created · me 50\.0%\n$/);
  });

  it("numbers duplicate names instead of overwriting", async () => {
    const app = new FakeApp();
    const paths = [];
    for (let i = 0; i < 3; i++) paths.push((await createForecast(app as never, "F", { question: "Same?", forecast: 0.5 })).path);
    assert.deepEqual(paths, ["F/Same.md", "F/Same (2).md", "F/Same (3).md"]);
  });

  it("uses an existing folder and normalises its path", async () => {
    const app = new FakeApp();
    app.folders.add("A/B");
    assert.equal((await createForecast(app as never, "/A//B/", { question: "Q", forecast: 0.5 })).path, "A/B/Q.md");
  });

  const names: [string, string][] = [
    ['Will "A/B" win: yes or no? #1 [x] ^y|z*<>\\', "Will AB win yes or no 1 x yz"],
    ["  lots   of\tspace  ", "lots of space"],
    ["???", "Forecast"],
    ["...and then?", "and then"],
    ["Will it happen...", "Will it happen"],
    ["  . ", "Forecast"],
    ["x".repeat(100), "x".repeat(80)],
    ["a".repeat(79) + " b and more", "a".repeat(79)],
    ["a".repeat(79) + "😀😀", "a".repeat(79) + "😀"],
  ];
  for (const [q, name] of names) {
    it(`names the note safely for ${JSON.stringify(q.slice(0, 30))}`, async () => {
      const app = new FakeApp();
      const file = await createForecast(app as never, "", { question: q, forecast: 0.5 });
      assert.equal(file.path, `${name}.md`);
      assert.equal(app.fm(file.path).question, q); // the question itself is kept verbatim
    });
  }
});

describe("updateForecast", () => {
  const setup = (fm: Record<string, unknown>, body = "\n## Log\n- 2026-12-01 10:00 · created · me 40.0% · market 50.0%\n") => {
    const app = new FakeApp();
    const file = app.add("F/q.md", { type: "forecast", question: "Q", forecast: 0.4, market_p: 0.5, ...fm }, body);
    return { app, file };
  };

  it("appends to history, sets the new pair and logs the note", async () => {
    const { app, file } = setup({ history: ["2026-12-01 10:00 · me 40% · mkt 50%"] });
    await updateForecast(app as never, file, 0.45678, 0.61234, "new poll");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.forecast, fm.market_p], [0.4568, 0.6123]);
    assert.deepEqual(parseHistory(fm.history).map((h) => [h.p, h.m]), [[0.4, 0.5], [0.4568, 0.6123]]);
    assert.match(app.body(file.path), /- 2026-12-01 10:00 · created · me 40\.0% · market 50\.0%\n- .* · updated · me 45\.7% · market 61\.2% — new poll\n$/);
    assert.equal(forecastForFile(app as never, file)!.history.length, 2);
  });

  it("drops the stored market price when the new forecast has none", async () => {
    const { app, file } = setup({ history: ["2026-12-01 10:00 · me 40% · mkt 50%"] });
    await updateForecast(app as never, file, 0.3, undefined);
    const fm = app.fm(file.path);
    assert.ok(!("market_p" in fm));
    assert.match(app.body(file.path), /updated · me 30\.0%\n$/);
  });

  it("rebuilds a missing history from the Log before appending", async () => {
    const { app, file } = setup({ created: "2026-12-01", forecast_initial: 0.4, market_p_initial: 0.5 });
    await updateForecast(app as never, file, 0.3, 0.55);
    assert.deepEqual(parseHistory(app.fm(file.path).history).map((h) => [h.t, h.p, h.m]).slice(0, 1), [[at("2026-12-01 10:00"), 0.4, 0.5]]);
    assert.equal(parseHistory(app.fm(file.path).history).length, 2);
  });

  it("creates a Log section if the note has none", async () => {
    const { app, file } = setup({ history: ["2026-12-01 10:00 · me 40%"] }, "\nJust notes.\n\n\n");
    await updateForecast(app as never, file, 0.3, undefined);
    assert.match(app.body(file.path), /Just notes\.\n\n## Log\n- .* · updated · me 30\.0%\n$/);
  });

  it("inserts at the end of the Log, before the next heading and its blank lines", async () => {
    const { app, file } = setup({ history: ["2026-12-01 10:00 · me 40%"] }, "\n## log\n- first\n\n\n## Next\ntext\n");
    await updateForecast(app as never, file, 0.3, undefined);
    assert.match(app.body(file.path), /## log\n- first\n- [^\n]*updated[^\n]*\n\n\n## Next\ntext\n$/);
  });

  it("still updates a note whose frontmatter isn't a valid forecast", async () => {
    const app = new FakeApp();
    const file = app.add("F/odd.md", { type: "forecast" }, "");
    await updateForecast(app as never, file, 0.3, 0.4);
    assert.deepEqual([app.fm(file.path).forecast, parseHistory(app.fm(file.path).history).length], [0.3, 1]);
  });

  it("copes with a note the metadata cache hasn't seen yet", async () => {
    const app = new FakeApp();
    app.files.set("F/new.md", "## Log\n");
    await updateForecast(app as never, new TFile("F/new.md"), 0.3, undefined);
    assert.equal(app.fm("F/new.md").forecast, 0.3);
  });

  it("keeps CRLF line endings", async () => {
    const app = new FakeApp();
    app.files.set("F/q.md", '---\r\n{"type":"forecast","question":"Q","forecast":0.4,"history":["2026-12-01 10:00 · me 40%"]}\r\n---\r\n\r\n## Log\r\n- first\r\n\r\n## Next\r\n');
    const file = new TFile("F/q.md");
    await updateForecast(app as never, file, 0.45, undefined, "note");
    const text = app.read(file.path);
    assert.doesNotMatch(text, /[^\r]\n/);
    assert.match(text, /- first\r\n- [^\r\n]*updated[^\r\n]*\r\n\r\n## Next/);
  });

  it("eolOf detects the note's line ending", () => {
    assert.equal(eolOf("a\r\nb"), "\r\n");
    assert.equal(eolOf("a\nb"), "\n");
    assert.equal(eolOf("ab"), "\n");
  });
});

describe("resolveForecast", () => {
  const setup = (fm: Record<string, unknown> = {}) => {
    const app = new FakeApp();
    const file = app.add("F/q.md", {
      type: "forecast", question: "Q", forecast: 0.8, market_p: 0.6, status: "open",
      history: ["2026-12-01 10:00 · me 50% · mkt 60%", "2026-12-02 10:00 · me 80% · mkt 60%"], ...fm,
    }, "\n## Log\n- x\n");
    return { app, file };
  };

  it("records the result, logs it and writes a review with both scores", async () => {
    const { app, file } = setup();
    await resolveForecast(app as never, file, "yes", "kalshi");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.status, fm.result, fm.resolution_source], ["resolved", "yes", "kalshi"]);
    assert.match(String(fm.resolved), /^\d{4}-\d{2}-\d{2}$/);
    assert.match(String(fm.resolved_at), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    const body = app.body(file.path);
    assert.match(body, /## Log\n- x\n- .* · resolved YES \(kalshi\)\n/);
    assert.match(body, /## Review\n- Resolved \*\*YES\*\* on .*\. Your last forecast was 80\.0%, the market 60\.0% at that time\.\n/);
    assert.match(body, /- Brier, last forecast: you 0\.040 · market 0\.160 \(lower is better\)\. You beat the market\.\n/);
    assert.match(body, /- Brier, averaged over time \(2 forecasts, each counted for as long as it stood\): you 0\.\d{3} · market 0\.160\./);
    assert.match(body, /- What did I get right\?\n- What did I miss\?\n$/);
    assert.equal(forecastForFile(app as never, file)!.status, "resolved");
  });

  it("says when the market won or tied", async () => {
    let { app, file } = setup({ forecast: 0.5, history: ["2026-12-01 10:00 · me 50% · mkt 60%"] });
    await resolveForecast(app as never, file, "yes", "manual");
    assert.match(app.body(file.path), /The market beat you\./);
    ({ app, file } = setup({ forecast: 0.6, history: ["2026-12-01 10:00 · me 60% · mkt 60%"] }));
    await resolveForecast(app as never, file, "no", "manual");
    assert.match(app.body(file.path), /Tie with the market\./);
  });

  it("leaves out market comparisons and the time-weighted line when they don't apply", async () => {
    const { app, file } = setup({ market_p: undefined, history: ["2026-12-01 10:00 · me 80%"] });
    await resolveForecast(app as never, file, "no", "manual");
    const body = app.body(file.path);
    assert.match(body, /Your last forecast was 80\.0%\.\n- Brier, last forecast: you 0\.640 \(lower is better\)\.\n- What did I get right/);
    assert.doesNotMatch(body, /averaged over time|market/);
  });

  it("time-weighted line leaves out the market when an older point had no price", async () => {
    const { app, file } = setup({ history: ["2026-12-01 10:00 · me 50%", "2026-12-02 10:00 · me 80% · mkt 60%"] });
    await resolveForecast(app as never, file, "yes", "manual");
    assert.match(app.body(file.path), /averaged over time \(2 forecasts, each counted for as long as it stood\): you 0\.\d{3}\.\n/);
  });

  it("void: excluded from scores, no review", async () => {
    const { app, file } = setup({ result: "yes" });
    await resolveForecast(app as never, file, "void", "manual");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.status, "result" in fm], ["void", false]);
    assert.match(app.body(file.path), /resolved VOID \(manual\)/);
    assert.doesNotMatch(app.body(file.path), /## Review/);
  });

  it("never writes a second review", async () => {
    const { app, file } = setup();
    await resolveForecast(app as never, file, "yes", "manual");
    await resolveForecast(app as never, file, "no", "manual");
    assert.equal(app.body(file.path).match(/## Review/g)!.length, 1);
    assert.equal(app.fm(file.path).result, "no");
  });

  it("still records the result on a note that isn't a valid forecast", async () => {
    const app = new FakeApp();
    const file = app.add("F/odd.md", { type: "forecast" }, "");
    await resolveForecast(app as never, file, "yes", "manual");
    assert.equal(app.fm(file.path).result, "yes");
    assert.doesNotMatch(app.body(file.path), /## Review/);
  });
});

describe("setExcluded", () => {
  const setup = () => {
    const app = new FakeApp();
    const file = app.add("F/q.md", { type: "forecast", question: "Q", forecast: 0.8, status: "resolved", result: "no", topic: "T" }, "\n## Log\n- x\n");
    return { app, file };
  };

  it("sets the flag, logs it, and leaves everything else alone", async () => {
    const { app, file } = setup();
    await setExcluded(app as never, file, true);
    const fm = app.fm(file.path);
    assert.equal(fm.exclude_from_stats, true);
    assert.deepEqual([fm.forecast, fm.status, fm.result, fm.topic], [0.8, "resolved", "no", "T"]);
    assert.match(app.body(file.path), /## Log\n- x\n- .* · excluded from stats\n/);
    assert.equal(forecastForFile(app as never, file)!.excluded, true);
  });

  it("removes the field when included again, rather than writing false", async () => {
    const { app, file } = setup();
    await setExcluded(app as never, file, true);
    await setExcluded(app as never, file, false);
    assert.ok(!("exclude_from_stats" in app.fm(file.path)));
    assert.match(app.body(file.path), /included in stats again\n$/);
    assert.equal(forecastForFile(app as never, file)!.excluded, false);
  });

  it("is safe to repeat", async () => {
    const { app, file } = setup();
    await setExcluded(app as never, file, false);
    assert.ok(!("exclude_from_stats" in app.fm(file.path)));
    await setExcluded(app as never, file, true);
    await setExcluded(app as never, file, true);
    assert.equal(app.fm(file.path).exclude_from_stats, true);
  });
});

describe("listForecasts and migrateHistories", () => {
  it("lists only valid forecast notes, anywhere in the vault", () => {
    const app = new FakeApp();
    app.add("A/one.md", { type: "forecast", forecast: 0.3 });
    app.add("B/C/two.md", { type: "forecast", forecast: 0.4 });
    app.add("note.md", { type: "note" });
    app.add("plain.md", null, "no frontmatter");
    app.add("bad.md", { type: "forecast", forecast: 5 });
    app.files.set("img.png", "");
    assert.deepEqual(listForecasts(app as never).map((f) => f.path).sort(), ["A/one.md", "B/C/two.md"]);
    assert.equal(forecastForFile(app as never, null), null);
  });

  it("adds a history to old notes once, from their Log, and leaves others alone", async () => {
    const app = new FakeApp();
    app.add("old.md", { type: "forecast", forecast: 0.3, forecast_initial: 0.4 }, "## Log\n- 2026-12-01 10:00 · created · me 40.0%\n- 2026-12-02 10:00 · updated · me 30.0%\n");
    app.add("new.md", { type: "forecast", forecast: 0.3, history: ["2026-12-01 10:00 · me 30%"] });
    app.add("undatable.md", { type: "forecast", forecast: 0.3 });
    assert.equal(await migrateHistories(app as never), 1);
    assert.deepEqual(parseHistory(app.fm("old.md").history).map((h) => h.p), [0.4, 0.3]);
    assert.ok(!("history" in app.fm("undatable.md")));
    assert.equal(await migrateHistories(app as never), 0);
  });
});

describe("checkAllResolutions", () => {
  const resolverHost = (app: FakeApp) => {
    const observed: Record<string, number> = {};
    const calls: string[] = [];
    return {
      observed, calls,
      h: { ...host(app), recordObserved: (p: string, v: number) => { observed[p] = v; }, saveState: async () => { calls.push("save"); }, notifyChanged: () => { calls.push("notify"); } } as never,
    };
  };
  const runWithTimers = async <T>(p: Promise<T>) => {
    for (let i = 0; i < 50; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(250); }
    return p;
  };
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));

  it("resolves settled markets, records prices for open ones, and reports errors", async () => {
    const app = new FakeApp();
    app.add("F/settled.md", { type: "forecast", question: "Settled?", forecast: 0.7, market: "kalshi:KXDONE", history: ["2026-12-01 10:00 · me 70%"] }, "## Log\n");
    app.add("F/open.md", { type: "forecast", question: "Open?", forecast: 0.4, market: "kalshi:KXOPEN" });
    app.add("F/broken.md", { type: "forecast", question: "Broken?", forecast: 0.4, market: "kalshi:KXGONE" });
    app.add("F/nomarket.md", { type: "forecast", question: "No market", forecast: 0.4 });
    app.add("F/done.md", { type: "forecast", question: "Done", forecast: 0.4, market: "kalshi:KXOLD", result: "no" });
    routes({
      KXDONE: kalshiMarket({ result: "yes" }),
      KXOPEN: kalshiMarket({ result: "", yes_bid_dollars: 0.3, yes_ask_dollars: 0.34 }),
      KXGONE: { status: 404 },
    });
    const { h, observed, calls } = resolverHost(app);
    const r = await runWithTimers(checkAllResolutions(h));
    assert.equal(r.checked, 3);
    assert.deepEqual(r.resolved, [{ question: "Settled?", result: "yes", path: "F/settled.md" }]);
    assert.deepEqual(r.errors, [{ question: "Broken?", error: "Market not found" }]);
    assert.equal(app.fm("F/settled.md").result, "yes");
    assert.equal(app.fm("F/settled.md").resolution_source, "kalshi");
    assert.ok(Math.abs(observed["F/open.md"] - 0.32) < 1e-9);
    assert.deepEqual(Object.keys(observed), ["F/open.md"]);
    assert.deepEqual(calls, ["save", "notify"]);
  });

  it("shares a run already in progress, then allows a new one", async () => {
    const app = new FakeApp();
    app.add("F/a.md", { type: "forecast", forecast: 0.4, market: "kalshi:KXA" });
    routes({ KXA: kalshiMarket({}) });
    const { h } = resolverHost(app);
    const p1 = checkAllResolutions(h), p2 = checkAllResolutions(h);
    assert.equal(p1, p2);
    await runWithTimers(p1);
    const p3 = checkAllResolutions(h);
    assert.notEqual(p3, p1);
    await runWithTimers(p3);
  });

  it("handles a vault with nothing to check", async () => {
    const { h, calls } = resolverHost(new FakeApp());
    assert.deepEqual(await checkAllResolutions(h), { checked: 0, resolved: [], errors: [] });
    assert.deepEqual(calls, ["save", "notify"]);
  });

  it("doesn't record a price when the market has none", async () => {
    const app = new FakeApp();
    app.add("F/a.md", { type: "forecast", forecast: 0.4, market: "kalshi:KXA" });
    routes({ KXA: kalshiMarket({}) });
    const { h, observed } = resolverHost(app);
    await runWithTimers(checkAllResolutions(h));
    assert.deepEqual(observed, {});
  });
});

describe("saving inline forecasts", () => {
  it("creates the note with the market snapshot and rewrites the draft into a link", async () => {
    const app = new FakeApp();
    app.add("Daily/2026-12-06.md", null, "Today: `fc 30% Will it happen? | polymarket:test-market | #Politics` ok\n");
    routes({ "/markets/slug/": ok(gamma()), midpoint: ok({ mid: "0.41" }) });
    const file = await saveDraft(host(app) as never, "fc 30% Will it happen? | polymarket:test-market | #Politics", "Daily/2026-12-06.md");
    assert.equal(file.path, "Forecasts/Will it happen.md");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.forecast, fm.market_p, fm.market, fm.resolves, fm.topic, fm.origin], [0.3, 0.41, "polymarket:test-market", "2027-06-30", "Politics", "[[Daily/2026-12-06]]"]);
    assert.equal(app.read("Daily/2026-12-06.md"), "Today: `fc [[Forecasts/Will it happen]]` ok\n");
    assert.match(Notice.log.at(-1)!, /Forecast saved: 30% \(market 41%\)/);
  });

  it("keeps the draft's own resolve date over the market's", async () => {
    const app = new FakeApp();
    app.add("n.md", null, "`fc 30% Q | kalshi:KXTEST | 2027-01-01`");
    routes({ "/markets/": kalshiMarket({ close_time: "2027-09-09T00:00:00Z" }) });
    const file = await saveDraft(host(app) as never, "fc 30% Q | kalshi:KXTEST | 2027-01-01", "n.md");
    assert.equal(app.fm(file.path).resolves, "2027-01-01");
  });

  it("saves without a market and without a source note", async () => {
    const app = new FakeApp();
    const file = await saveDraft(host(app) as never, "fc 0.3 Q?", "gone.md");
    const fm = app.fm(file.path);
    assert.deepEqual([fm.forecast, "origin" in fm, "market" in fm], [0.3, false, false]);
    assert.match(Notice.log.join("\n"), /wasn't rewritten/);
  });

  it("warns instead of rewriting when the text changed meanwhile", async () => {
    const app = new FakeApp();
    app.add("n.md", null, "nothing here");
    await saveDraft(host(app) as never, "fc 30% Q", "n.md");
    assert.equal(app.read("n.md"), "nothing here");
    assert.match(Notice.log.join("\n"), /wasn't rewritten/);
  });

  it("refuses saved links, errors and bad markets", async () => {
    const h = host(new FakeApp()) as never;
    await assert.rejects(saveDraft(h, "fc [[X]]", "n.md"), /Not a draft forecast/);
    await assert.rejects(saveDraft(h, "not fc", "n.md"), /Not a draft forecast/);
    await assert.rejects(saveDraft(h, "fc 30% Q | nonsense", "n.md"), /Didn't understand/);
    routes({});
    await assert.rejects(saveDraft(h, "fc 30% Q | kalshi:KXNOPE", "n.md"), /Market not found/);
  });

  it("saveAllDrafts saves every draft, skips saved ones, and collects errors", async () => {
    const app = new FakeApp();
    const note = app.add("n.md", null, [
      "`fc 30% First?` and `fc 40% Second?`",
      "`fc [[Forecasts/Old]]` stays", "`fc oops` is wrong", "`fc 50% Gone | kalshi:KXNOPE`", "`code` too", "",
    ].join("\n"));
    routes({});
    const r = await saveAllDrafts(host(app) as never, note);
    assert.equal(r.saved, 2);
    assert.deepEqual(r.errors.map((e) => e.replace(/:.*/, "")), ["fc oops", "Gone"]);
    assert.match(app.read("n.md"), /^`fc \[\[Forecasts\/First\]\]` and `fc \[\[Forecasts\/Second\]\]`\n`fc \[\[Forecasts\/Old\]\]` stays/);
    assert.ok(app.files.has("Forecasts/First.md") && app.files.has("Forecasts/Second.md"));
  });

  it("saveAllDrafts on a note without drafts does nothing", async () => {
    const app = new FakeApp();
    const note = app.add("n.md", null, "plain `code` only");
    assert.deepEqual(await saveAllDrafts(host(app) as never, note), { saved: 0, errors: [] });
    assert.deepEqual(app.writes, []);
  });
});


describe("setResolves", () => {
  const setup = (fm: Record<string, unknown> = {}) => {
    const app = new FakeApp();
    const file = app.add("F/q.md", { type: "forecast", question: "Q", forecast: 0.4, status: "open", resolves: "2027-01-31", topic: "T", ...fm }, "\n## Log\n- x\n");
    return { app, file };
  };

  it("moves the date, logs from and to, and leaves everything else alone", async () => {
    const { app, file } = setup();
    assert.equal(await setResolves(app as never, file, "2027-03-15"), true);
    const fm = app.fm(file.path);
    assert.deepEqual([fm.resolves, fm.forecast, fm.status, fm.topic, fm.question], ["2027-03-15", 0.4, "open", "T", "Q"]);
    assert.match(app.body(file.path), /## Log\n- x\n- .* · resolve date moved from 2027-01-31 to 2027-03-15\n$/);
    assert.equal(forecastForFile(app as never, file)!.resolves, "2027-03-15");
  });

  it("sets a date on a forecast that had none", async () => {
    const { app, file } = setup({ resolves: undefined });
    assert.equal(await setResolves(app as never, file, " 2027-02-01 "), true);
    assert.equal(app.fm(file.path).resolves, "2027-02-01");
    assert.match(app.body(file.path), / · resolve date set to 2027-02-01\n$/);
  });

  for (const blank of [undefined, "", "   "]) {
    it(`clears the date when given ${JSON.stringify(blank)}, removing the field`, async () => {
      const { app, file } = setup();
      assert.equal(await setResolves(app as never, file, blank), true);
      assert.ok(!("resolves" in app.fm(file.path)));
      assert.match(app.body(file.path), / · resolve date cleared \(was 2027-01-31\)\n$/);
      assert.equal(forecastForFile(app as never, file)!.resolves, undefined);
    });
  }

  it("writes and logs nothing when the date is unchanged", async () => {
    const { app, file } = setup();
    const body = app.body(file.path);
    assert.equal(await setResolves(app as never, file, "2027-01-31"), false);
    assert.equal(app.body(file.path), body);
    const none = setup({ resolves: undefined });
    assert.equal(await setResolves(none.app as never, none.file, ""), false);
    assert.equal(none.app.body(none.file.path), body);
  });

  it("compares against the normalised date, so a YAML Date object counts as the same day", async () => {
    const { app, file } = setup({ resolves: new Date("2027-01-31T00:00:00Z") });
    assert.equal(await setResolves(app as never, file, "2027-01-31"), false);
  });

  it("treats an unreadable stored date as no date", async () => {
    const { app, file } = setup({ resolves: "someday" });
    assert.equal(await setResolves(app as never, file, "2027-05-01"), true);
    assert.match(app.body(file.path), / · resolve date set to 2027-05-01\n$/);
  });

  for (const bad of ["2027-02-30", "2027-13-01", "27-01-01", "2027/01/31", "soon", "2027-01-31T10:00"]) {
    it(`rejects ${JSON.stringify(bad)} and changes nothing`, async () => {
      const { app, file } = setup();
      const body = app.body(file.path);
      await assert.rejects(setResolves(app as never, file, bad), /isn't a date/);
      assert.equal(app.fm(file.path).resolves, "2027-01-31");
      assert.equal(app.body(file.path), body);
    });
  }

  it("refuses a note that isn't a forecast", async () => {
    const app = new FakeApp();
    const file = app.add("F/note.md", { type: "idea" }, "hi\n");
    await assert.rejects(setResolves(app as never, file, "2027-01-01"), /isn't a forecast/);
    assert.ok(!("resolves" in app.fm(file.path)));
  });

  it("works for multiple-choice forecasts too", async () => {
    const { app, file } = setup({ options: ["A", "B"], forecast: [0.6, 0.4] });
    assert.equal(await setResolves(app as never, file, "2027-06-01"), true);
    assert.equal(forecastForFile(app as never, file)!.resolves, "2027-06-01");
  });
});
