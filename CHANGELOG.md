# Changelog

## Unreleased

### Fixed
- **Fatebook multiple choice.** Changing a question's options one after another, seconds apart, no longer
  splits it into yes/no forecasts or adds an Other it never had: changes within a minute are one update.

## 0.17.0

### New
- **Fatebook multiple choice.** Importing a Fatebook export now brings in its multiple-choice questions,
  which were left out before. A question where only one answer can win becomes a multiple-choice forecast
  over the options you forecast, plus Other, with every change you made in its history. A question where
  several can win becomes a yes/no forecast for each option. Each resolves the way Fatebook resolved it.

## 0.16.1

### Fixed
- A forecast you just made no longer flashes "Not a forecast note" in its chart for a moment while Obsidian
  reads the new note; it says "Reading the forecast…" until the chart draws.

## 0.16.0

### New
- **Manifold multiple choice.** A Manifold multiple choice question whose answers add up to 100% can back a
  multiple-choice forecast, as a Kalshi or Polymarket event can: paste its link in **New forecast** (Kind:
  Multiple choice) or link one later, and pick the answers you want as options. Updates re-read its
  probabilities, and it resolves automatically: the answer it resolves to wins (Other if you didn't pick it);
  cancelled, split between answers or resolved to probabilities, it's void. A ```` ```market ```` block of one
  shows its answers live, like an event card.

### Changed
- Pasting a Manifold multiple choice question into a yes/no forecast now says to set Kind to Multiple choice.

## 0.15.0

### New
- **Practice trend.** Is practice making you better? Once you have more than 20 answers of a kind, the
  dashboard's Practice section adds a **Trend** table: your latest 20 (and, past 50, latest 50) answers against
  all of them, for your yes/no Brier, you against the market on the same questions, and how often your 80%
  ranges held the answer. The practice windows show it in a line under the running score.

### Changed
- In the CSV export, values read off the market for number questions (the median in `… numbers history.csv`,
  the median and 80% range in `… practice ranges.csv`) are rounded to a tenth of the step, as the dashboard
  shows them: 2.72 rather than 2.71666666667.

## 0.14.0

### New
- **Practice by topic.** Both practice windows let you choose a topic: Politics, World affairs, Economy and
  finance, Technology and AI, Crypto, Science, Sports or Culture, or any topic. The number and date window also
  lets you choose numbers only or dates only. Your choices are remembered. Each answer records its question's
  topics, the dashboard's Practice section adds a **By topic** table, and both practice CSV files gain a
  `topics` column.

## 0.13.0

### New
- **Practice history.** The dashboard ends with a Practice section once you've practiced: your yes/no
  Brier score against the market's, how often your 80% ranges held the answer in number and date
  practice, your record against the market, and your latest 20 answers of each kind, with links to the
  questions. It stays apart from your real stats. **Export forecasts to CSV** writes all your practice
  answers too, to `… practice.csv` and `… practice ranges.csv`. An open dashboard updates after each answer.

## 0.12.0

### New
- **Inline number and date forecasts.** Write `` `fc 3.1 / 3.4 / 3.8 What will CPI be? | kalshi:… | unit % | step 0.1` ``
  or `` `fc 2027-03-01 / 2027-06-01 / 2027-12-01 When will X? | polymarket:…` `` in any note: your 10%,
  median and 90% points (or five), then the question, with an optional market, resolve date, `#topic` and,
  for numbers, unit, step and lowest and highest values. Save it like a yes/no one: it becomes a number or
  date forecast note (with the market's reading, if linked) and a chip showing your range, with an Update
  button. **Save inline forecasts in this note** saves these too.

## 0.11.0

### Changed
- **Fairer scores against the market for numbers and dates.** The score only looked at the market's own
  edges, so a forecast far past one end counted as right at nearly all of them: a gas-price range of 3.0 to
  3.4 "beat" a market whose range started at 4.1 when the answer was 4.106. When your range or the answer
  is past the market's ends, the edges now carry on at the market's usual spacing out to them, with the
  market keeping the chance it gave at its end edge. A forecast far off now scores worse the further off it
  is. Scores against the market for resolved number and date forecasts, and for range practice, are worked
  out again with this, so some will change.

## 0.10.0

### New
- **Practice with numbers and dates**: *Practice: forecast a settled number or date*. A settled Kalshi number
  event (inflation, jobs, unemployment, GDP, gas prices, the Fed rate) or a closed Polymarket number event
  or date ladder. Give your 10% point, median and 90% point as of a week before the answer could be known,
  then see the answer, whether your 80% and 50% ranges held it, and how you did against the market's
  reading that day, rebuilt from its daily prices. It keeps count of how often your 80% ranges held the
  answer and, after five answers, shows where answers fell within your ranges. Like yes/no practice, it
  never counts in your real stats.

### Fixed
- Kalshi markets and events that settled a while ago (Kalshi moves them to its archive after about two
  months) are found again, so a forecast on one can still be looked up and resolved.

## 0.9.0

### New
- **"When will X end?" date forecasts can use Polymarket "…continues through …?" events** ("Israel x Iran
  ceasefire continues through…?"). They're read the other way round: the chance it's still going through
  a day becomes the chance it has ended by then. *Look up* fills in "When will … end?", and the forecast
  resolves to the window between the last day it was still going and the first deadline it had ended by.
  These events were refused before.

## 0.8.0

### New
- **Link a number or date forecast to a market after you've made it**, as yes/no and multiple-choice
  forecasts already could: *Link this forecast to a market*, or the new *Link* button in the dashboard's
  *Number and date forecasts* section. Look up a range event (numbers) or a "…by …?" / "When will…?"
  ladder (dates); the window shows your chances and the market's side by side, and you tick that the event
  asks your question. Your points don't change: the market's reading is recorded next to them, and from
  then on you're compared with it.
- Warnings before you link: the market's unit isn't yours; your median is outside the market's 80% range
  (often the wrong event); a date market's last deadline is before your 90% date; the forecast resolves
  soon.
- Refused: settled events, a date ladder whose every deadline settled NO, a market already all but sure of
  the answer, and a date forecast whose 10% date has passed (update it first).
- Scoring against the market counts from the link; how often your ranges held the answer still covers the
  whole forecast. Resolved ones are marked "market since" the link, and "linked late" when it came close
  to resolution. The link isn't counted as one of your forecasts or as an update. The number CSV gains a
  `linked_at` column.

## 0.7.0

### New
- **Date forecasts** ("When will X happen?"). Set *Kind* to *Date* in New forecast, press *New date
  forecast* on the dashboard, or run *New date forecast*. Pick your 10% date, median and 90% date
  (optionally 25% and 75% too). Your chance starts on the day you make or update the forecast, so none
  goes on days already gone.
- Link a Polymarket "…by December 31?" event or a Kalshi "When will…?" event with "Before …" markets:
  - Look up fills in the question.
  - Updates record the market's chance at each deadline next to your dates.
  - The table beside your dates shows the market's chance up to its last deadline, and its median as
    "after Dec 31, 2027" when it lies beyond that.
  - Stale markets (past their deadline and never settled) are left out.
- Date forecasts resolve themselves once a deadline settles YES and every earlier one has settled, to the
  window between the last NO and the first YES (or the day itself). When every deadline settles NO,
  *Needs attention* says the market ended, and Resolve offers "not by …" in one click. Resolve by hand
  with a date, a month, a window or "not by 2027-12-31".
- Scored with number forecasts, in the dashboard's *Number and date forecasts* section (*Date forecasts*
  if you have no number forecasts): your 80% and 50% ranges, where answers fell, and the ranked probability score against the market at its deadlines.
  Answers known only as "not by …" can't say which side of your range they fell on: the tile counts them
  apart.
- The forecast chart puts dates up the side, with a line for today and the market's band up to its last
  deadline.
- CSV export: the number tables gain a `kind` column, and date forecasts' dates are written as `YYYY-MM-DD`.
- **Recreate forecasts base** now shows date forecasts' dates and answers. Existing bases list them as
  "multiple choice" until recreated.

### Changed
- Update, Resolve, Change resolve date, Exclude/Include and Insert forecast chart work in date forecast
  notes too.

## 0.6.0

### New
- **Number forecasts.** For questions whose answer is a number (an inflation rate, a temperature, a price):
  set *Kind* to *Number* in New forecast, or press *New number forecast* on the dashboard. Give your 10%
  point, median and 90% point (optionally 25% and 75% too), with a unit, the step answers come in and
  optional bounds. A table shows your chance for each stretch between your points beside the market's.
- Link a Kalshi or Polymarket **range event** (ranges like "3.6% to 3.7%" or thresholds like "above 3.5%"):
  Look up fills in the question, unit, step and date, *Start from the market's numbers* gives you its points
  to adjust, updates record the market's distribution next to yours, and settled events resolve the
  forecast to their value or range. Resolve by hand with a number or a range ("66-67", "under 38000").
- Scored apart from your Brier score, in a new *Number forecasts* section of the dashboard: how often your
  80% and 50% ranges held the answer, where answers fell within your forecasts, and the ranked probability
  score against the market. Open and resolved number forecasts are listed there with Update and Resolve.
- The forecast chart draws a number forecast as your median inside your 50% and 80% ranges, with the
  market's median and range dashed and the answer once known.
- Reminders cover number forecasts: due dates, staleness, and the market moving (its chance that the
  answer lands in your 80% range).
- CSV export adds `numbers.csv` and `numbers history.csv` when you have number forecasts.
- **Recreate forecasts base** writes a fresh `Forecasts.base` (keeping yours as a copy), whose columns now
  show number forecasts' ranges and answers. Existing bases aren't changed by the update.

### Changed
- Update, Resolve, Change resolve date, Exclude/Include and Insert forecast chart work in number forecast
  notes; Link doesn't (number forecasts are linked when made).

## 0.5.0

### New
- **Link a forecast to a market later.** *Link this forecast to a market* (or *Link* in the dashboard's open
  list) links a yes/no forecast to a market, or a multiple-choice one to an event, after you've made it.
  Your forecast stays as it is; the market's price is recorded next to it now, and you're compared with the
  market from then on. Multiple-choice options are matched to the event's answers by name, with a dropdown
  each to change it or make it Other. Settled and closed markets, events that have settled and markets
  without a price are refused; you confirm a yes/no market asks your question (not its opposite), and are
  warned about a big gap, about an option that would stand for every other answer, and about a forecast
  that would be voided by an answer without an option.
- Forecasts linked later are compared with the market only over the time since the link: in the edge,
  wins and losses, topics, the Resolved list (marked "market since"), the review on resolution and the CSV
  export (new columns `linked_at`, `your_brier_vs_market`, `your_log_score_vs_market`). Links made within the
  late-forecast cutoff of resolving are marked "linked late".

## 0.4.0

### New
- **Live event cards.** A ```` ```market ```` block given a Kalshi or Polymarket event (one market per answer)
  shows all its answers live: most likely first (ranges in their own order), each with a bar, its price and
  how far it has moved since the card started, plus what the answers add up to. Settled answers drop out;
  once all have, the card says who won. Kalshi events are polled in one request; Polymarket answers stream,
  up to 40 per card.
- ```` ```market ```` blocks take page links and bare Kalshi tickers, as New forecast does.

### Changed
- A market that has never traded and has a wide spread now shows the mid of its bid and ask, not 0% (or its
  bid). Live cards and journal entries now use the same price rule.
- Cards that share a Polymarket answer all stay live: an event card and a card for one of its answers, or
  two cards for one market written differently (with and without `outcome: Yes`), which used to stop each
  other updating.
- "Not found" in a market card now says "market or event".

## 0.3.1

- Multiple-choice forecasts linked to a Polymarket event no longer list Polymarket's placeholder answers
  ("Person P", "Other" and the like: listed but not trading, with no price). Picking one made the forecast
  fail to save, and the count of answers trading was too high (128 instead of 47 for the French presidential
  election). Placeholders also no longer keep a settled event from resolving.

## 0.3.0

### New
- **Multiple-choice forecasts can link a Kalshi or Polymarket event** (one market per answer, like "Who will
  be the next Pope?"). Look the event up in New forecast and tick the answers you want as options, up to 7;
  the rest count as **Other**. The market's probability for each option is saved next to yours.
- Update re-reads the event's prices; resolution is automatic when the event settles (the answer that settles
  YES wins; an answer you didn't pick, or none of them, means Other).
- The market is scored on multiple-choice questions too, so they count in **You vs the market**, and the
  "market moved" reminder covers them.
- The forecast chart draws the market as a dashed line per option; the dashboard shows the market for your
  most likely option; the CSV export has the market's probabilities per option.
- Blind mode covers events too: answers in alphabetical order, prices hidden until you save.

### Changed
- Looking up an event that has several markets with Yes / no selected now suggests Multiple choice.

## 0.2.2

Better on phones:
- The dashboard's open and resolved lists, and the parts of your Brier score, show as cards instead of
  a squeezed table you had to scroll sideways.
- A forecast's chart uses a narrower layout on phones, so its labels stay readable, and tapping it shows
  the values at that point (dragging sideways scrubs through them).
- Tapping a dot in the calibration chart shows its details.
- Bigger buttons in the Needs attention list, the dashboard lists and inline forecasts, and a full-width
  Reasoning box in New forecast.

## 0.2.1

- Fixes a promise-handling warning from the community directory's review (in the multiple-choice Resolve
  dialog; no change in behavior).
- The README now says which notes the plugin reads and edits.

## 0.2.0

### New
- **Manifold** as a third market, next to Kalshi and Polymarket: `manifold:slug` or a manifold.markets link.
- **kalshi.com page links** work in the market field. An event with one market uses that market; an event with
  several lists their tickers so you can pick one.
- **Odds** wherever a probability goes: `3:1`, `1:3`, `3:1 against`, `1 in 4`, `+150`, `-200`. The field shows
  the percentage it reads.
- **Multiple-choice questions**: one answer out of several, on the same Brier scale as yes/no questions.
- **Blind mode**: hide the market's price until you've given your own.
- **Practice mode**: forecast popular yes/no questions that already resolved on Manifold, then see the answer,
  your Brier score and the market's a week before close. Kept apart from your real stats.
- **Bases view**: *Open forecasts base* creates `Forecasts.base` with Open, Due, Resolved and By topic
  tables. Needs Obsidian 1.10.3 or later; the command is hidden before that.
- **Per-forecast chart** of your probability and the market's over time.
- **Calibration error bars**: the 95% plausible range for each bin, given how few forecasts are in it.
- **Scoring**: what's in your Brier score (calibration error, discrimination, difficulty), skill scores
  against the market and against always saying 50%, an optional log score, and a breakdown by time to
  resolution.
- **Exclude a forecast from stats** without deleting it, and include it again later.
- **CSV export**, and **import** from Fatebook and PredictionBook.
- **Change a forecast's resolve date** without making a new forecast.

### Changed
- **Late forecasts**, first made less than a week before the question resolved, are left out of your Brier,
  log score and calibration (they still count against the market). The cutoff is a setting.
- Polymarket markets that settle 50-50 resolve as void instead of staying open.
- A new automatic-check interval applies right away, without restarting Obsidian.

## Earlier versions
See the [GitHub releases](https://github.com/casazium/obsidian-forecast-journal/releases).
