import { FakeApp } from "../helpers";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chartTarget } from "../../src/journal/forecast-chart";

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
