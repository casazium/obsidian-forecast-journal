import { FakeApp } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CHART_NOT_FORECAST, CHART_NOT_FOUND, CHART_READING, chartContent, chartTarget } from "../../src/journal/forecast-chart";
import { TFile } from "obsidian";

describe("forecast-chart block target", () => {
  const app = new FakeApp();
  app.add("Forecasts/Will X.md", { type: "forecast", forecast: 0.3 });
  app.add("Daily/today.md", null, "");
  const host = { app, observed: () => ({}) } as never;

  it("charts the note the block is in by default", () => {
    assert.equal(chartTarget(host, "", "Forecasts/Will X.md")?.path, "Forecasts/Will X.md");
    assert.equal(chartTarget(host, "  \n", "Daily/today.md")?.path, "Daily/today.md");
  });
  it("charts a linked forecast instead, ignoring alias and heading", () => {
    assert.equal(chartTarget(host, "[[Forecasts/Will X]]", "Daily/today.md")?.path, "Forecasts/Will X.md");
    assert.equal(chartTarget(host, "[[Will X|the bill]]", "Daily/today.md")?.path, "Forecasts/Will X.md");
    assert.equal(chartTarget(host, "see [[ Will X#Log ]]", "Daily/today.md")?.path, "Forecasts/Will X.md");
  });
  it("finds nothing for a missing link or a missing note", () => {
    assert.equal(chartTarget(host, "[[Nope]]", "Daily/today.md"), null);
    assert.equal(chartTarget(host, "", "gone.md"), null);
  });
});

describe("forecast-chart block content", () => {
  const app = new FakeApp();
  app.add("F/yes.md", { type: "forecast", question: "Will X?", forecast: 0.3, created: "2026-12-01", updated: "2026-12-01 10:00" });
  app.add("F/multi.md", { type: "forecast", options: ["A", "B"], forecast: [0.6, 0.4], created: "2026-12-01" });
  app.add("F/num.md", { type: "forecast", kind: "number", question: "How many?", value_step: 1, quantiles: [1, 2, 3], created: "2026-12-01", status: "open" });
  app.add("F/plain.md", null, "just a note");
  app.add("F/other.md", { type: "recipe" });
  app.add("F/broken.md", { type: "forecast", forecast: "lots" });

  it("charts a yes/no or multiple-choice forecast", () => {
    const y = chartContent(app as never, new TFile("F/yes.md"));
    assert.ok("forecast" in y && y.forecast.question === "Will X?");
    const m = chartContent(app as never, new TFile("F/multi.md"));
    assert.ok("forecast" in m && m.forecast.options?.length === 2);
  });
  it("charts a number forecast", () => {
    const n = chartContent(app as never, new TFile("F/num.md"));
    assert.ok("numeric" in n && n.numeric.question === "How many?", JSON.stringify(n));
  });
  it("says a note isn't a forecast once Obsidian has read it", () => {
    for (const p of ["F/plain.md", "F/other.md", "F/broken.md"]) assert.deepEqual(chartContent(app as never, new TFile(p)), { message: CHART_NOT_FORECAST }, p);
  });
  it("says a linked note wasn't found", () => {
    assert.deepEqual(chartContent(app as never, null), { message: CHART_NOT_FOUND });
  });
  it("waits for a note Obsidian hasn't read yet (a forecast just made) instead of calling it not a forecast", () => {
    const fresh = new FakeApp();
    fresh.add("F/new.md", { type: "forecast", forecast: 0.4, created: "2026-12-08" });
    let indexed = false;
    const real = fresh.metadataCache.getFileCache;
    fresh.metadataCache.getFileCache = (f) => (indexed ? real(f) : null);
    const file = new TFile("F/new.md");
    assert.deepEqual(chartContent(fresh as never, file), { message: CHART_READING });
    indexed = true;
    assert.ok("forecast" in chartContent(fresh as never, file));
  });
  it("doesn't wait on a file Obsidian never reads (not Markdown)", () => {
    const pdf = new TFile("F/scan.pdf");
    pdf.extension = "pdf";
    assert.deepEqual(chartContent(app as never, pdf), { message: CHART_NOT_FORECAST });
  });
});
