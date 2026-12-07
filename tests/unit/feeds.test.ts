import { gamma, kalshiMarket, manifold, ok, routes } from "../helpers";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { __requests, __setRequestHandler } from "obsidian";
import { Feed } from "../../src/feed";
import { KalshiFeed } from "../../src/kalshi";
import { MarketHub } from "../../src/hub";
import { ManifoldFeed } from "../../src/manifold";
import { PolymarketFeed, PolymarketSocket } from "../../src/polymarket";
import type { Quote } from "../../src/types";

/** Let pending promise chains (fake HTTP) settle without advancing the fake clock. */
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

class FakeWS {
  static OPEN = 1;
  static all: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeWS.all.push(this); }
  send(d: string) { this.sent.push(d); }
  close() { this.closed = true; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  msg(d: unknown) { this.onmessage?.({ data: typeof d === "string" ? d : JSON.stringify(d) }); }
  drop() { this.readyState = 3; this.onclose?.(); }
}
(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS;
const lastWS = () => FakeWS.all[FakeWS.all.length - 1];

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  FakeWS.all = [];
});
afterEach(() => { mock.timers.reset(); __setRequestHandler(null); });

/** A feed whose updates the test drives directly. */
class TestFeed extends Feed {
  constructor() { super("poll"); }
  start() { this.running = true; }
  stop() { this.running = false; }
  push(p: Partial<Quote>, counts = true) { this.update(p, counts); }
}

describe("Feed", () => {
  it("sends the current quote to a new listener at once", () => {
    const f = new TestFeed();
    const got: Quote[] = [];
    f.addListener((q) => got.push({ ...q }));
    assert.equal(got.length, 1);
    assert.equal(got[0].status, "connecting");
    assert.equal(f.listenerCount, 1);
  });

  it("throttles bursts of updates into one emit per 250 ms", () => {
    const f = new TestFeed();
    let n = 0;
    f.addListener(() => n++);
    for (let i = 0; i < 20; i++) f.push({ bid: 0.4, ask: 0.41 + i / 1000 });
    assert.equal(n, 1);
    mock.timers.tick(250);
    assert.equal(n, 2);
    f.push({ last: 0.5 });
    mock.timers.tick(249);
    assert.equal(n, 2);
    mock.timers.tick(1);
    assert.equal(n, 3);
    assert.equal(f.quote.updates, 21);
  });

  it("records history only when the headline moves, capped at 240 points", () => {
    const f = new TestFeed();
    f.push({ bid: 0.4, ask: 0.42 });
    f.push({ bid: 0.4, ask: 0.42 });
    f.push({ status: "live" }, false);
    assert.equal(f.quote.history.length, 1);
    assert.equal(f.quote.updates, 2);
    for (let i = 0; i < 300; i++) f.push({ last: (i % 100) / 100, bid: undefined, ask: undefined });
    assert.equal(f.quote.history.length, 240);
    assert.equal(f.quote.history[239][1], 0.99);
  });

  it("stops emitting after a listener is removed or the feed disposed", () => {
    const f = new TestFeed();
    let n = 0;
    const l = () => n++;
    f.addListener(l);
    f.removeListener(l);
    f.push({ last: 0.3 });
    mock.timers.tick(1000);
    assert.equal(n, 1);
    f.addListener(l);
    f.push({ last: 0.4 });
    f.dispose();
    mock.timers.tick(1000);
    assert.equal(n, 2);
    assert.equal(f.listenerCount, 0);
    assert.equal(f.running, false);
  });
});

describe("KalshiFeed", () => {
  const opts = (poll = 30) => ({ baseUrl: () => "https://k.test/v2/", pollSeconds: () => poll });

  it("polls the market and publishes a live quote", async () => {
    routes({ "/markets/KXA": kalshiMarket({ title: "Winner", yes_sub_title: "Spain", yes_bid_dollars: "0.40", yes_ask_dollars: "0.44", last_price_dollars: "0.41", status: "active" }) });
    const f = new KalshiFeed("KXA", opts());
    f.start();
    f.start(); // no-op
    await flush();
    assert.equal(__requests.length, 1);
    assert.equal(__requests[0], "https://k.test/v2/markets/KXA");
    assert.deepEqual([f.quote.title, f.quote.outcome, f.quote.bid, f.quote.ask, f.quote.last, f.quote.status, f.quote.error, f.quote.transport],
      ["Winner — Spain", "Yes", 0.4, 0.44, 0.41, "live", undefined, "poll"]);
    mock.timers.tick(30_000);
    await flush();
    assert.equal(__requests.length, 2);
    f.stop();
  });

  it("never polls faster than every 10 s", async () => {
    routes({ "/markets/": kalshiMarket({}) });
    const f = new KalshiFeed("KXA", opts(1));
    f.start();
    await flush();
    mock.timers.tick(9_999);
    await flush();
    assert.equal(__requests.length, 1);
    mock.timers.tick(1);
    await flush();
    assert.equal(__requests.length, 2);
    f.stop();
  });

  it("uses the ticker as the title and drops unreadable prices", async () => {
    routes({ "/markets/": ok({ market: { yes_bid_dollars: "abc", yes_ask_dollars: null, last_price_dollars: "0.3" } }) });
    const f = new KalshiFeed("KXA", opts());
    f.start();
    await flush();
    assert.deepEqual([f.quote.title, f.quote.bid, f.quote.ask, f.quote.last, f.quote.status], ["KXA", undefined, undefined, 0.3, "live"]);
    f.stop();
  });

  it("marks a closed market stale and says why", async () => {
    routes({ "/markets/": kalshiMarket({ status: "settled", result: "yes" }) });
    const f = new KalshiFeed("KXA", opts());
    f.start();
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error], ["stale", "Market is settled (result: yes)"]);
    routes({ "/markets/": kalshiMarket({ status: "closed" }) });
    mock.timers.tick(30_000);
    await flush();
    assert.equal(f.quote.error, "Market is closed");
    f.stop();
  });

  it("gives up on an unknown ticker", async () => {
    routes({});
    const f = new KalshiFeed("KXNOPE", opts());
    f.start();
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error, f.running], ["error", "Kalshi market or event KXNOPE not found", false]);
    mock.timers.tick(10 * 60_000);
    f.start();
    await flush();
    assert.equal(__requests.length, 1);
  });

  it("backs off exponentially on errors, up to 5 minutes, and recovers", async () => {
    let status = 429;
    __setRequestHandler(() => (status === 200 ? kalshiMarket({ last_price_dollars: 0.5 }) : { status }));
    const f = new KalshiFeed("KXA", opts(30));
    f.start();
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error], ["error", "Kalshi rate limit (429), backing off"]);
    const gaps = [60_000, 120_000, 240_000, 300_000, 300_000];
    for (const [i, gap] of gaps.entries()) {
      mock.timers.tick(gap - 1);
      await flush();
      assert.equal(__requests.length, i + 1, `before retry ${i + 1}`);
      mock.timers.tick(1);
      await flush();
      assert.equal(__requests.length, i + 2, `retry ${i + 1}`);
    }
    status = 500;
    mock.timers.tick(300_000);
    await flush();
    assert.equal(f.quote.error, "Kalshi HTTP 500");
    status = 200;
    mock.timers.tick(300_000);
    await flush();
    assert.deepEqual([f.quote.status, f.quote.last], ["live", 0.5]);
    const n = __requests.length;
    mock.timers.tick(30_000);
    await flush();
    assert.equal(__requests.length, n + 1); // back to the normal interval
    f.stop();
  });

  it("keeps old prices but marks them stale when a later poll fails", async () => {
    let fail = false;
    __setRequestHandler(() => (fail ? { status: 200, json: {} } : kalshiMarket({ last_price_dollars: 0.5 })));
    const f = new KalshiFeed("KXA", opts());
    f.start();
    await flush();
    fail = true;
    mock.timers.tick(30_000);
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error, f.quote.last], ["stale", "Unexpected Kalshi response", 0.5]);
    f.stop();
  });

  it("pauses when stopped, resumes stale or connecting, and keeps errors", async () => {
    routes({ "/markets/": kalshiMarket({ last_price_dollars: 0.5 }) });
    const f = new KalshiFeed("KXA", opts());
    f.stop();
    assert.equal(f.quote.status, "paused");
    f.start();
    assert.equal(f.quote.status, "connecting");
    await flush();
    f.stop();
    assert.equal(f.quote.status, "paused");
    mock.timers.tick(60_000);
    await flush();
    assert.equal(__requests.length, 1); // no polling while stopped
    f.start();
    assert.equal(f.quote.status, "stale");
    await flush();
    assert.equal(f.quote.status, "live");
    f.dispose();

    routes({});
    const bad = new KalshiFeed("KXNOPE", opts());
    bad.start();
    await flush();
    bad.stop();
    assert.equal(bad.quote.status, "error");
  });

  it("ignores a stop/start while a request is in flight", async () => {
    let release!: () => void;
    __setRequestHandler(() => new Promise((r) => { release = () => r(kalshiMarket({ last_price_dollars: 0.2 })); }));
    const f = new KalshiFeed("KXA", opts());
    f.start();
    f.stop();
    f.start();
    await flush();
    assert.equal(__requests.length, 1);
    release();
    await flush();
    assert.equal(f.quote.last, 0.2);
    f.stop();
  });
});

describe("ManifoldFeed", () => {
  const NOW = 1_000_000; // the fake clock's start

  it("polls the question and publishes its probability as a live quote", async () => {
    routes({ "/v0/slug/": ok(manifold({ closeTime: NOW + 86_400_000 })) });
    const f = new ManifoldFeed("will-it-happen", () => 20);
    f.start();
    await flush();
    assert.deepEqual(__requests, ["https://api.manifold.markets/v0/slug/will-it-happen"]);
    const q = f.quote;
    assert.deepEqual([q.title, q.outcome, q.url, q.last, q.bid, q.ask, q.status, q.error, q.transport, q.updatedAt],
      ["Will it happen?", "Yes", "https://manifold.markets/someone/will-it-happen", 0.37, undefined, undefined, "live", undefined, "poll", NOW]);
    mock.timers.tick(20_000);
    await flush();
    assert.equal(__requests.length, 2);
    f.stop();
  });

  it("uses the poll setting, never faster than every 10 s", async () => {
    routes({ "/v0/slug/": ok(manifold()) });
    const f = new ManifoldFeed("s", () => 1);
    f.start();
    await flush();
    mock.timers.tick(9_999);
    await flush();
    assert.equal(__requests.length, 1);
    mock.timers.tick(1);
    await flush();
    assert.equal(__requests.length, 2);
    f.stop();
  });

  it("marks a resolved question stale and says how it resolved", async () => {
    routes({ "/v0/slug/": ok(manifold({ isResolved: true, resolution: "YES", probability: 1 })) });
    const f = new ManifoldFeed("s", () => 30);
    f.start();
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error, f.quote.last], ["stale", "Resolved YES", 1]);
    f.stop();
  });

  it("marks a question whose trading has closed stale", async () => {
    routes({ "/v0/slug/": ok(manifold({ closeTime: NOW })) }); // closes this very moment
    const f = new ManifoldFeed("s", () => 30);
    f.start();
    await flush();
    assert.deepEqual([f.quote.status, f.quote.error], ["stale", "Trading has closed"]);
    f.stop();
  });

  it("says Resolved alone when the resolution is missing, and falls back to the slug as title", async () => {
    routes({ "/v0/slug/": ok({ slug: "s", outcomeType: "BINARY", isResolved: true }) });
    const f = new ManifoldFeed("s", () => 30);
    f.start();
    await flush();
    assert.deepEqual([f.quote.title, f.quote.error, f.quote.last, f.quote.status], ["s", "Resolved", undefined, "stale"]);
    f.stop();
  });

  for (const p of [-1, 2, "0.5", null]) {
    it(`drops an unusable probability (${JSON.stringify(p)})`, async () => {
      routes({ "/v0/slug/": ok(manifold({ probability: p })) });
      const f = new ManifoldFeed("s", () => 30);
      f.start();
      await flush();
      assert.equal(f.quote.last, undefined);
      f.stop();
    });
  }

  for (const [name, resp, msg] of [
    ["an unknown question", { status: 404 }, /Manifold question s not found/],
    ["a question that isn't yes/no", ok(manifold({ outcomeType: "MULTIPLE_CHOICE" })), /Only yes\/no Manifold questions/],
  ] as const) {
    it(`gives up on ${name}`, async () => {
      routes({ "/v0/slug/": resp });
      const f = new ManifoldFeed("s", () => 30);
      f.start();
      await flush();
      assert.deepEqual([f.quote.status, f.running], ["error", false]);
      assert.match(f.quote.error!, msg);
      mock.timers.tick(10 * 60_000);
      await flush();
      f.start(); // stays given up
      await flush();
      assert.equal(__requests.length, 1);
    });
  }

  for (const [name, resp, msg] of [
    ["a rate limit", { status: 429 }, /rate limit/],
    ["a server error", { status: 503 }, /Manifold HTTP 503/],
    ["an unexpected body", ok({ question: "no slug" }), /Unexpected Manifold response/],
  ] as const) {
    it(`retries with backoff after ${name}, then recovers`, async () => {
      let fail = true;
      routes({ "/v0/slug/": () => (fail ? resp : ok(manifold())) });
      const f = new ManifoldFeed("s", () => 30);
      f.start();
      await flush();
      assert.equal(f.quote.status, "error");
      assert.match(f.quote.error!, msg);
      assert.equal(f.running, true);
      mock.timers.tick(30_000);
      await flush();
      assert.equal(__requests.length, 1); // first retry waits 60 s
      fail = false;
      mock.timers.tick(30_000);
      await flush();
      assert.deepEqual([__requests.length, f.quote.status, f.quote.error, f.quote.last], [2, "live", undefined, 0.37]);
      f.stop();
    });
  }
});

describe("MarketHub", () => {
  const hub = () => new MarketHub({ baseUrl: () => "https://k.test/v2", pollSeconds: () => 30 });
  const K = { provider: "kalshi" as const, id: "KXA" };

  it("shares one feed per market and runs it only while something is visible", async () => {
    routes({ "/markets/": kalshiMarket({ last_price_dollars: 0.3 }) });
    const h = hub();
    const seen: number[] = [];
    const a = h.subscribe(K, (q) => seen.push(q.updates));
    const b = h.subscribe(K, () => {});
    assert.deepEqual(h.stats(), { feeds: 1, running: 0, socket: "idle", wsMessages: 0 });
    a.setVisible(true);
    b.setVisible(true);
    assert.equal(h.stats().running, 1);
    await flush();
    mock.timers.tick(250);
    assert.ok(seen.length >= 2);
    a.setVisible(false);
    assert.equal(h.stats().running, 1);
    b.setVisible(false);
    assert.equal(h.stats().running, 0);
    h.dispose();
  });

  it("pauses everything while the window is hidden", () => {
    routes({ "/markets/": kalshiMarket({}) });
    const h = hub();
    const s = h.subscribe(K, () => {});
    s.setVisible(true);
    h.setDocumentVisible(false);
    assert.equal(h.stats().running, 0);
    h.setDocumentVisible(true);
    assert.equal(h.stats().running, 1);
    h.dispose();
  });

  it("keeps a feed a minute after its last subscriber leaves, and reuses it if one returns", () => {
    routes({ "/markets/": kalshiMarket({}) });
    const h = hub();
    const s1 = h.subscribe(K, () => {});
    s1.setVisible(true);
    s1.unsubscribe();
    s1.unsubscribe(); // idempotent
    s1.setVisible(true); // ignored after unsubscribe
    assert.deepEqual([h.stats().feeds, h.stats().running], [1, 0]);
    mock.timers.tick(59_999);
    assert.equal(h.stats().feeds, 1);
    const s2 = h.subscribe(K, () => {});
    mock.timers.tick(10 * 60_000);
    assert.equal(h.stats().feeds, 1);
    s2.unsubscribe();
    mock.timers.tick(60_000);
    assert.equal(h.stats().feeds, 0);
    h.dispose();
  });

  it("polls Manifold questions on the Kalshi poll interval", async () => {
    routes({ "/v0/slug/": ok(manifold()) });
    const h = hub();
    let last: Quote | undefined;
    const s = h.subscribe({ provider: "manifold", id: "will-it-happen" }, (q) => (last = q));
    s.setVisible(true);
    await flush();
    mock.timers.tick(250);
    assert.deepEqual([last?.title, last?.last, last?.transport], ["Will it happen?", 0.37, "poll"]);
    mock.timers.tick(30_000);
    await flush();
    assert.equal(__requests.filter((u) => u.includes("manifold")).length, 2);
    assert.equal(h.stats().socket, "idle"); // no Polymarket socket involved
    h.dispose();
  });

  it("keys Polymarket feeds by outcome", () => {
    const h = hub();
    h.subscribe({ provider: "polymarket", id: "s" }, () => {});
    h.subscribe({ provider: "polymarket", id: "s", outcome: "No" }, () => {});
    h.subscribe({ provider: "polymarket", id: "s", outcome: "no" }, () => {});
    assert.equal(h.stats().feeds, 2);
    h.dispose();
    assert.equal(h.stats().feeds, 0);
  });

  it("disposes pending feeds too", () => {
    const h = hub();
    h.subscribe(K, () => {}).unsubscribe();
    h.dispose();
    mock.timers.tick(60_000);
    assert.equal(h.stats().feeds, 0);
  });
});

describe("Polymarket stream", () => {
  let n = 0;
  const slug = () => `mkt-${++n}`; // the resolve cache is per slug, so keep tests apart

  const startFeed = async (s: string, outcome?: string, m: Record<string, unknown> = {}) => {
    routes({ [`/markets/slug/${s}`]: ok(gamma({ slug: s, bestBid: "0.40", bestAsk: "0.42", lastTradePrice: "0.41", ...m })) });
    const sock = new PolymarketSocket();
    const states: string[] = [];
    sock.onState = () => states.push(sock.state);
    const f = new PolymarketFeed(s, outcome, sock);
    f.start();
    f.start(); // no-op
    await flush();
    return { f, sock, states };
  };

  it("seeds the quote from Gamma, then subscribes over one socket", async () => {
    const { f, sock, states } = await startFeed(slug());
    assert.deepEqual([f.quote.title, f.quote.outcome, f.quote.bid, f.quote.ask, f.quote.last, f.quote.status, f.quote.url],
      ["Will it happen?", "Yes", 0.4, 0.42, 0.41, "connecting", "https://polymarket.com/event/test-event"]);
    assert.equal(FakeWS.all.length, 0);
    mock.timers.tick(300); // subscriptions are batched
    const ws = lastWS();
    assert.equal(ws.url, "wss://ws-subscriptions-clob.polymarket.com/ws/market");
    ws.open();
    assert.deepEqual(JSON.parse(ws.sent[0]), { assets_ids: ["tok-yes"], type: "market" });
    assert.deepEqual(states, ["connecting", "open"]);
    mock.timers.tick(10_000);
    assert.equal(ws.sent[1], "PING");
    sock.dispose();
  });

  it("mirrors Gamma's prices for the second outcome", async () => {
    const { f, sock } = await startFeed(slug(), "No");
    assert.deepEqual([f.quote.outcome, +f.quote.bid!.toFixed(4), +f.quote.ask!.toFixed(4), +f.quote.last!.toFixed(4)], ["No", 0.58, 0.6, 0.59]);
    mock.timers.tick(300);
    lastWS().open();
    assert.deepEqual(JSON.parse(lastWS().sent[0]).assets_ids, ["tok-no"]);
    sock.dispose();
  });

  it("applies every kind of stream event to the right feed", async () => {
    const { f, sock } = await startFeed(slug());
    mock.timers.tick(300);
    const ws = lastWS();
    ws.open();
    ws.msg({ event_type: "book", asset_id: "tok-yes", bids: [{ price: "0.30", size: "1" }, { price: "0.35", size: "1" }], asks: [{ price: "0.50", size: "1" }, { price: "0.45", size: "1" }] });
    assert.deepEqual([f.quote.bid, f.quote.ask, f.quote.status], [0.35, 0.45, "live"]);
    ws.msg({ event_type: "book", asset_id: "tok-yes", bids: [], asks: [] });
    assert.deepEqual([f.quote.bid, f.quote.ask], [0.35, 0.45]); // an empty book side doesn't erase the last price
    ws.msg([{ event_type: "price_change", price_changes: [{ asset_id: "tok-yes", best_bid: "0.36", best_ask: "0.44" }, { asset_id: "other", best_bid: "0.9" }] }]);
    assert.deepEqual([f.quote.bid, f.quote.ask], [0.36, 0.44]);
    ws.msg({ event_type: "last_trade_price", asset_id: "tok-yes", price: "0.43" });
    assert.equal(f.quote.last, 0.43);
    ws.msg({ event_type: "best_bid_ask", asset_id: "tok-yes", best_bid: "0.37", best_ask: "" });
    assert.deepEqual([f.quote.bid, f.quote.ask], [0.37, 0.44]);
    const before = f.quote.updates;
    for (const junk of ["PONG", "not json", "null", "[null, 3]", JSON.stringify({ event_type: "tick_size_change", asset_id: "tok-yes" }),
      JSON.stringify({ event_type: "book", asset_id: "other" }), JSON.stringify({ event_type: "last_trade_price" }), JSON.stringify({ event_type: "price_change" })]) ws.msg(junk);
    assert.equal(f.quote.updates, before);
    assert.equal(sock.messages, 13);
    sock.dispose();
  });

  it("ignores events with missing fields", async () => {
    const { f, sock } = await startFeed(slug());
    mock.timers.tick(300);
    const ws = lastWS();
    ws.open();
    const before = f.quote.updates;
    ws.msg({ event_type: "book" });
    ws.msg({ event_type: "price_change", price_changes: [{ best_bid: "0.9" }] });
    ws.msg({ event_type: "best_bid_ask", best_bid: "0.9" });
    assert.equal(f.quote.updates, before);
    ws.msg({ event_type: "book", asset_id: "tok-yes" }); // a book with no levels on either side
    assert.deepEqual([f.quote.updates, f.quote.bid, f.quote.ask], [before + 1, 0.4, 0.42]);
    ws.onerror?.(); // errors are handled by the close that follows
    assert.equal(sock.state, "open");
    sock.dispose();
  });

  it("falls back to defaults when Gamma leaves fields out", async () => {
    const s = slug();
    routes({ [`/markets/slug/${s}`]: ok({ slug: s, clobTokenIds: '["t0","t1"]', outcomes: '["Yes"]' }) });
    const sock = new PolymarketSocket();
    const f = new PolymarketFeed(s, undefined, sock);
    f.start();
    await flush();
    assert.deepEqual([f.quote.title, f.quote.outcome, f.quote.url, f.quote.bid], [s, "Yes", undefined, undefined]);
    const s2 = slug();
    routes({ [`/markets/slug/${s2}`]: ok({ slug: s2, clobTokenIds: '["t0","t1"]', outcomes: '["A","B"]' }) });
    const g = new PolymarketFeed(s2, "B", sock);
    g.start();
    await flush();
    assert.deepEqual([g.quote.outcome, g.quote.bid, g.quote.ask, g.quote.last], ["B", undefined, undefined, undefined]);
    const s3 = slug(); // token ids but no outcome names: the first token, called Yes
    routes({ [`/markets/slug/${s3}`]: ok({ slug: s3, clobTokenIds: '["t0","t1"]' }) });
    const h = new PolymarketFeed(s3, undefined, sock);
    h.start();
    await flush();
    assert.deepEqual([h.quote.outcome, h.quote.status], ["Yes", "connecting"]);
    sock.dispose();
  });

  it("a resubscribe cancels a pending reconnect, and a failing close is ignored", async () => {
    const s1 = slug(), s2 = slug();
    const { sock } = await startFeed(s1);
    mock.timers.tick(300);
    lastWS().open();
    lastWS().drop(); // reconnect scheduled in 2 s
    routes({ [`/markets/slug/${s2}`]: ok(gamma({ slug: s2, clobTokenIds: '["tok-b","x"]' })) });
    new PolymarketFeed(s2, undefined, sock).start();
    await flush();
    mock.timers.tick(300); // resubscribe: connects now, cancels the pending reconnect
    assert.equal(FakeWS.all.length, 2);
    const ws = lastWS();
    ws.close = () => { throw new Error("already closing"); };
    ws.open();
    mock.timers.tick(10_000);
    assert.equal(FakeWS.all.length, 2);
    assert.doesNotThrow(() => sock.dispose());
    assert.equal(sock.state, "idle");
  });

  it("reconnects with backoff after the socket drops, marking feeds stale meanwhile", async () => {
    const { f, sock } = await startFeed(slug());
    mock.timers.tick(300);
    lastWS().open();
    lastWS().drop();
    assert.deepEqual([sock.state, f.quote.status, f.quote.error], ["closed", "stale", "Stream disconnected, reconnecting…"]);
    mock.timers.tick(1_999);
    assert.equal(FakeWS.all.length, 1);
    mock.timers.tick(1);
    assert.equal(FakeWS.all.length, 2);
    lastWS().drop(); // failed again before opening: wait longer
    mock.timers.tick(3_999);
    assert.equal(FakeWS.all.length, 2);
    mock.timers.tick(1);
    assert.equal(FakeWS.all.length, 3);
    lastWS().open(); // success resets the backoff
    lastWS().drop();
    mock.timers.tick(2_000);
    assert.equal(FakeWS.all.length, 4);
    sock.dispose();
  });

  it("ignores events from a socket that was replaced", async () => {
    const s1 = slug(), s2 = slug();
    const { f, sock } = await startFeed(s1);
    mock.timers.tick(300);
    const old = lastWS();
    old.open();
    routes({ [`/markets/slug/${s2}`]: ok(gamma({ slug: s2, clobTokenIds: '["tok-2","tok-2n"]' })) });
    const g = new PolymarketFeed(s2, undefined, sock);
    g.start();
    await flush();
    mock.timers.tick(300);
    assert.ok(old.closed);
    const fresh = lastWS();
    assert.notEqual(fresh, old);
    fresh.open();
    assert.deepEqual(JSON.parse(fresh.sent[0]).assets_ids.sort(), ["tok-2", "tok-yes"]);
    const before = f.quote.updates;
    old.open();
    old.msg({ event_type: "last_trade_price", asset_id: "tok-yes", price: "0.9" });
    old.drop();
    assert.equal(f.quote.updates, before);
    assert.equal(sock.state, "open");
    sock.dispose();
  });

  it("closes the socket when the last feed stops, and pauses the feed", async () => {
    const { f, sock, states } = await startFeed(slug());
    mock.timers.tick(300);
    lastWS().open();
    f.stop();
    assert.equal(f.quote.status, "paused");
    mock.timers.tick(300);
    assert.ok(lastWS().closed);
    assert.equal(sock.state, "idle");
    assert.equal(FakeWS.all.length, 1);
    assert.deepEqual(states.slice(-1), ["idle"]);
    mock.timers.tick(60_000);
    assert.equal(FakeWS.all.length, 1); // no reconnect for an idle socket
  });

  it("restarts from cache without fetching the market again", async () => {
    const s = slug();
    const { f, sock } = await startFeed(s);
    f.stop();
    const n0 = __requests.length;
    f.start();
    await flush();
    assert.equal(__requests.length, n0);
    assert.equal(f.quote.status, "connecting");
    sock.dispose();
  });

  it("stopping before the lookup finishes doesn't subscribe", async () => {
    const s = slug();
    routes({ [`/markets/slug/${s}`]: ok(gamma({ slug: s })) });
    const sock = new PolymarketSocket();
    const f = new PolymarketFeed(s, undefined, sock);
    f.start();
    f.stop();
    await flush();
    mock.timers.tick(300);
    assert.equal(FakeWS.all.length, 0);
    sock.dispose();
  });

  const failures: [string, Record<string, unknown> | number, string | undefined, RegExp][] = [
    ["an unknown market", 404, undefined, /Polymarket market or event ".*" not found/],
    ["a server error", 502, undefined, /Polymarket lookup HTTP 502/],
    ["a response without a slug", { slug: undefined }, undefined, /not found/],
    ["an unknown outcome", {}, "Maybe", /Outcome "Maybe" not in \[Yes, No\]/],
    ["a market with no order book", { clobTokenIds: "[]" }, undefined, /no order book token/],
  ];
  for (const [name, res, outcome, msg] of failures) {
    it(`reports ${name} and stops`, async () => {
      const s = slug();
      routes({ [`/markets/slug/${s}`]: typeof res === "number" ? { status: res } : ok(gamma({ slug: s, ...res })) });
      const sock = new PolymarketSocket();
      const f = new PolymarketFeed(s, outcome, sock);
      f.start();
      await flush();
      assert.equal(f.quote.status, "error");
      assert.match(f.quote.error!, msg);
      assert.equal(f.running, false);
      f.stop();
      assert.equal(f.quote.status, "error");
      // A failed lookup isn't cached: the next start asks again.
      const n0 = __requests.length;
      f.start();
      await flush();
      assert.equal(__requests.length, n0 + 1);
      sock.dispose();
    });
  }

  it("dispose is safe on an idle socket", () => {
    const sock = new PolymarketSocket();
    sock.dispose();
    sock.unregister("nothing");
    assert.equal(sock.state, "idle");
  });
});
