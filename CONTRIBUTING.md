# Contributing

Thanks for helping with Forecast Journal.

## Bugs, ideas and questions
- **Bugs**: open an issue with the bug report form. Include your Obsidian version, the plugin version,
  desktop or mobile, and the market link if one is involved.
- **Ideas and how-to questions**: start a thread in
  [Discussions](https://github.com/casazium/obsidian-forecast-journal/discussions).

## Pull requests
For anything bigger than a small fix, open a discussion first so we can agree on the approach.

1. `npm install`, then work on a branch.
2. Add tests for what you change, including the cases that should fail (bad input, missing fields,
   network errors). Tests live in `tests/unit/`, one file per area, and use the in-memory vault and fakes in
   `tests/helpers.ts`; they never touch the network.
3. Before you push, all of these must pass (CI runs the same):
   ```
   npm run lint           # the Obsidian community review rules, plus promise checks
   npm run build          # type-check + production build
   npm run test:coverage  # fails below 98% of branches or 100% of functions
   ```
   `npm run test:live` also checks the real Kalshi, Polymarket and Manifold APIs, which is worth running
   if you touch `src/kalshi.ts`, `src/polymarket.ts`, `src/manifold.ts` or `src/journal/markets.ts`.
4. Views (dashboard, modals, embeds, chips, settings) aren't covered by unit tests, so try UI changes in a
   test vault: copy or symlink `main.js`, `manifest.json` and `styles.css` into
   `<vault>/.obsidian/plugins/forecast-journal/`.
5. Update the README if behavior, settings or network use change, and add a line for your change to
   `CHANGELOG.md` under the next version.

Keep the plugin read-only toward markets: no accounts, API keys, trading or telemetry, and no requests
beyond the public market data listed in the README's network section.

By contributing you agree that your work is released under the [MIT License](LICENSE).
