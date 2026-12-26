# Forecast Journal for Obsidian

Write down probability forecasts, benchmark each one against the live Kalshi, Polymarket or Manifold price at the
moment you made it, let the market resolve it for you, and track your calibration over time.
Read-only: no accounts, no API keys, no trading.

> Not financial advice. This plugin only reads public market prices; it cannot place trades.

![Dashboard: you vs the market, your Brier score, and the forecasts that need a look](docs/dashboard.png)
<sub>Screenshots use made-up example forecasts.</sub>

## Install
- **Community plugins**: search for "Forecast Journal" in *Settings → Community plugins → Browse*, then
  install and enable it. Or open its [directory listing](https://community.obsidian.md/plugins/forecast-journal)
  and choose *Add to Obsidian*.
- **Beta versions, with BRAT**: install the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin,
  choose *Add beta plugin* → `casazium/obsidian-forecast-journal`, then enable *Forecast Journal* in
  *Community plugins*.
- **Manually**: download `main.js`, `manifest.json` and `styles.css` from the
  [latest release](https://github.com/casazium/obsidian-forecast-journal/releases/latest) into
  `<vault>/.obsidian/plugins/forecast-journal/`, then enable *Forecast Journal* in *Community plugins*.

Requires Obsidian 1.8.7 or later. Desktop and mobile.

## Use

![New forecast: look up a market and give your probability, as a percentage or odds, next to its price](docs/new-forecast.png)
- **New forecast** (command palette or the target ribbon icon): paste `kalshi:TICKER`, `polymarket:slug`, `manifold:slug`, or a
  kalshi.com, polymarket.com or manifold.markets link (optional), press Enter to look it up (fills question, end date, outcome), enter your probability.
  The market's price at that moment is saved next to yours.
- **Odds** work wherever you type a probability (New forecast, Update, inline): `3:1` or
  `3 to 1` (75%), `1:3` or `3:1 against` (25%), `1 in 4` (25%), or a moneyline `+150` (40%) / `-200` (67%). The
  percentage it works out to shows next to the box. Notes always store a plain probability.
- **Manifold** questions work like the other markets: yes/no questions, and multiple choice ones for
  multiple-choice forecasts (see below); numeric ones are refused. Manifold trades play money, so its prices are a looser benchmark than Kalshi's or
  Polymarket's, but it covers far more questions. A question its creator cancels, or resolves to a
  percentage rather than YES or NO, resolves your forecast as void.
- **Blind mode** (setting, off by default): New forecast doesn't show the market price until you've saved
  your own number, so it can't anchor you; the message after saving tells you where the market was. As on
  Metaculus, it only covers your first forecast: after that the price shows in the note, the dashboard
  and on updates. Forecasts made this way get `blind: true`, so you can compare them with the rest (it's
  a column in the CSV export too).
- **Update this forecast**: new probability + what changed; re-reads the market so the pair stays simultaneous.
  Appends to the note's `## Log`. It also has a *Resolves on* field, so you can move the date when you update.
- **Link this forecast to a market**: for a forecast you made without one (or the *Link* button in the
  dashboard's open list). See [Linking a forecast later](#linking-a-forecast-later).
- **Change this forecast's resolve date**: move or clear the date without a new forecast, e.g. when the
  question slips. Logged as "resolve date moved from … to …". You can also edit `resolves:` by hand.
- **Resolve this forecast**: uses the market's result if it has settled; otherwise Yes / No / Void manually.
- **Exclude this forecast from stats** / **Include this forecast in stats again**: for a question you
  later find was ambiguous, a test entry, or one you'd rather not count. Sets `exclude_from_stats: true`
  and logs it. Excluded forecasts still show in the open list (marked "not scored") so they get resolved,
  but count in no score, calibration bucket or breakdown; the dashboard says how many are left out.
- Resolutions are also checked automatically ~10s after startup and every 6h (configurable; a change
  applies right away).
  A Polymarket market that settles 50-50 (each side pays half, e.g. for an abandoned match) resolves your
  forecast as void, as a voided Kalshi market or cancelled Manifold question does.
  On resolution the note gets a `## Review` section with both Brier scores.
- **Open forecast dashboard** (or the target ribbon icon): you-vs-market edge, your Brier, calibration chart
  (+ table), per-topic and time-to-resolution breakdowns, open forecasts with live market price, resolved list.
  Any note can embed it with a ```` ```forecasts ```` block. Live prices: ```` ```market ```` blocks (below).

### Multiple-choice questions

For questions with one answer out of several ("Who wins the primary?"), set **Kind** to *Multiple
choice* in **New forecast**: name 2 to 8 options and give each a probability (they must add up to 100%;
*Split evenly* is a start). **Update** asks for every option's new probability, **Resolve** for the
option that happened (or Void). They aren't available as inline `fc` forecasts.

**Linking a market event.** A Kalshi event or Polymarket event with one market per answer ("Who will be the
next Pope?"), or a Manifold multiple choice question, can back a multiple-choice forecast: paste its ticker, slug or page link in the market field
and press *Look up*. You get a checklist of the answers still trading, the most likely ticked (up to 7);
the answers you pick become options, and **Other** is added for everything you left out (and "none of
them"). In blind mode the checklist is alphabetical, nothing is ticked and prices are hidden until you save.
- The market's probability for each option is its answer's price, scaled down when the event's prices add
  up to more than 100% (they carry a margin); Other gets what's left.
- **Update** re-reads every price, so the pairs stay simultaneous, and the "market moved" reminder fires when
  any option's price moves by your threshold.
- **Resolution** is automatic: the option whose answer settles YES wins; an answer you didn't pick, or every
  answer settling NO, means Other. Every answer voided (or a winner you have no option for, when there's no
  Other) resolves void. While any answer still trades, or if more than one settles YES, it stays open for you.
- The market gets its own multiple-choice Brier and log score, so these count in *You vs the market*. The
  chart draws the market as a dashed line per option; the dashboard's open list shows the market for your
  most likely option.
- **Manifold** multiple choice questions qualify when their answers add up to 100% (only one can win). Each
  answer's probability is the market's; `option_markets` holds the answers' ids. The question resolving to an
  answer settles it as above; cancelled, split between several answers or resolved to probabilities, it's void.
- Refused: events where more than one answer can win (and Manifold questions whose answers don't add up to
  100%), and events with fewer than two answers trading. A multiple-choice forecast made without an event can be linked to one later (see
  [Linking a forecast later](#linking-a-forecast-later)). To watch the whole event live, put it in a
  ```` ```market ```` block.

In the note, `options` lists the answers and `forecast` one probability per option in the same order;
`result` is the winning option's name:
```yaml
options: [Alice, Bob, Carol]
forecast: [0.5, 0.3, 0.2]
history:
  - "2026-12-06 11:04 · me 50% / 30% / 20%"
result: Bob
```
A linked forecast also has `market` (the event), `option_markets` (each option's market, `""` for Other)
and `market_p` / `market_p_initial` as lists, and its history lines carry the market's numbers:
```yaml
market: kalshi:KXNEXTPOPE-35
options: [Pietro Parolin, Luis Tagle, Other]
option_markets: [KXNEXTPOPE-35-PPAR, KXNEXTPOPE-35-LTAG, ""]
forecast: [0.3, 0.2, 0.5]
market_p: [0.25, 0.18, 0.57]
history:
  - "2026-12-06 11:04 · me 30% / 20% / 50% · mkt 25% / 18% / 57%"
```
Hand-edited probabilities may be off 100% by up to 2 points (they're rescaled); a note whose
probabilities don't fit its options is ignored until fixed.

Scoring: Brier is `½ · Σ (p − outcome)²` over the options, which is the same 0–1 scale as yes/no Brier
(with two options it's identical), so both kinds average together. Spreading evenly over n options
scores `½(1 − 1/n)`. The log score is `−ln(probability you gave the winner)`. In the calibration chart and
the Brier breakdown each option counts as its own yes/no forecast (you said 30% for Bob; did Bob win?).
The chart draws one line per option.

### Number forecasts

For questions whose answer is a number ("CPI inflation for November?", "High in New York on Friday?"), set
**Kind** to *Number* in **New forecast** (or press *New number forecast* on the dashboard). Instead of one
probability you give a range: your **10% point** (a 1 in 10 chance the answer is below it), your **median**
(as likely above as below) and your **90% point**, so 8 times in 10 the answer should land between the two
outer points. Turn on *Add 25% and 75% points* for a lopsided forecast. Also set:
- **Unit**, shown with the numbers (`%`, `°F`, `$`, `jobs`).
- **Step**: what answers are reported to (0.1 for one decimal, 1 for whole numbers, 0 if any value is
  possible). Your points may be equal only with a step ("exactly 2 cuts").
- **Lowest / highest possible** (optional), e.g. 0 for a count.

As you type, a table shows your chance for each stretch between your points, and the market's beside it.

**Linking a range event.** A Kalshi or Polymarket event that splits the answer into ranges ("3.6% to
3.7%", "66–67°") or thresholds ("above 3.5%") can back a number forecast. *Look up* fills the question,
unit, step, floor and resolve date from it, and *Start from the market's numbers* puts the market's 10%,
median and 90% in your fields to adjust. Blind mode hides the market's numbers until you save.
- The market's distribution is read from its prices: ranges are scaled to add up to 100% (an event whose
  prices add up to less than 80% or more than 120% is refused), and threshold ladders are smoothed so a
  higher threshold never has a higher chance. Each history point stores the market's chance of being at or
  below each of its edges.
- **Update** re-reads the market, and the "market moved" reminder fires when the market's chance that the
  answer lands in your 80% range moves by your threshold.
- **Resolution** is automatic: a Kalshi event's settled value, or the one range that settled YES (or, for
  thresholds, the range the settled ones pin it to). By hand, **Resolve** takes a number or a range
  (`66-67`, `under 38000`, `4.4 or more`).
- Refused: Manifold, Polymarket events that aren't ranges of one number, and Kalshi events where more than one
  range can win.

In the note:
```yaml
type: forecast
kind: number
question: CPI YoY for November 2026?
market: kalshi:KXCPIYOY-26NOV            # optional
value_unit: "%"
value_step: 0.1
value_min: 0                             # optional, as is value_max
quantiles: [3.4, 3.75, 4.1]              # your 10% / 50% / 90% points (or five: 10/25/50/75/90)
quantiles_initial: [3.3, 3.7, 4.2]
status: open                             # open | resolved | void
result_value: 3.7                        # once known, or result_range: [66, 67] (either end may be empty)
history:
  - "2026-12-07 17:39 · q 3.4 / 3.75 / 4.1 · mkt 3.55:12% 3.65:38% 3.75:70% 3.85:91%"
```
Number notes have no `forecast` or `result` field, so older versions of the plugin (and anything reading
`forecast`) skip them.

**Scoring.** Number forecasts are scored on their own, in the dashboard's *Number forecasts* section, and
don't change your Brier score, calibration, topics or horizons. Between your points the forecast is read
as straight lines; beyond the outer points the chance tails off smoothly (stopping at the lowest and highest
possible values).
- **Your ranges**: how often your 80% and 50% ranges held the answer, with a 95% plausible range. Well-sized
  ranges hold it about 80% and 50% of the time; much less means they're too narrow. A chart shows where
  answers fell within your forecasts, in fifths: tall outer bars mean too narrow, a tall middle too wide.
  Late forecasts are left out, as for yes/no.
- **You vs the market**: the ranked probability score (RPS), the mean of `(F(e) − [answer ≤ e])²` over the
  market's own range edges where it was between 1% and 99%, for you and for the market. Lower is better;
  time-weighted like Brier. When your 10% or 90% point or the answer is past the market's ends, the edges
  carry on at the market's usual spacing out to them (at most 100 more on a side), with the market keeping
  the chance it gave at its end edge. So a forecast far from the answer is scored for how far off it is,
  even where the market's edges don't reach.
- The `## Review` on resolution says where the answer fell in your forecast and both scores.

The chart draws your median with your 50% and 80% ranges shaded, the market's median and 80% range dashed,
and the answer once known. Number and date forecasts can also be written inline (see
[Inline forecasts](#inline-forecasts)). One made without a
market can be linked to a range event later (see [Linking a forecast later](#linking-a-forecast-later)).

### Date forecasts

For "when will it happen?" questions ("When will GPT-6 be released?", "When will Arnault step down?"), set
**Kind** to *Date* in **New forecast**, press *New date forecast* on the dashboard, or run *New date
forecast*. Pick three dates: your **10% date** (a 1 in 10 chance it happens before then), your **median**
and your **90% date**, so 8 times in 10 it should happen between the outer two. *Add 25% and 75% dates*
gives five. Your 10% date can't be in the past.

Your chance starts on the day you make (or update) the forecast: nothing goes on days already gone. From
there it rises in a straight line to your 10% date, then follows your dates, then tails off after your 90%
date. As you pick, a table shows your chance before, between and after your dates, beside the market's.

**Linking a date ladder.** Three kinds of event can back a date forecast:
- Polymarket "…by …?" events, one market per deadline ("by December 31, 2026?"). Each counts up to the end
  of that day.
- Polymarket "…continues through …?" events ("Israel x Iran ceasefire continues through…?"), for "When will
  X end?". They're read the other way round: a market's chance it's still going through a day becomes the
  chance it has ended by then (70% still going through Dec 15 is 30% ended by Dec 15). *Look up* fills in
  "When will Israel x Iran ceasefire end?", and the lookup line says it's read as when it ends.
- Kalshi "When will…?" events whose markets are "Before Jan 1, 2029", "Before 2028" or "By 2030". "Before"
  means by the day before.

*Look up* fills in the question. Blind mode hides the market until you save.
- A market only says something up to its last deadline. When it puts less than half its chance before
  then, its median reads "after Dec 31, 2027", and the table shows no market chance for stretches that run
  past the last deadline. That's common: plenty of these events price "not by the last deadline" at 50% or
  more. So there's no "start from the market's dates".
- Deadlines that have passed aren't read as a forecast. A market still unsettled a week after its deadline
  is left out as stale; the lookup line says how many.
- **Resolution** is automatic once some deadline has settled YES and every earlier one has settled. The
  result is the window between the day after the last NO and the first YES deadline, or the exact day when
  those meet. If a NO settled before its own deadline, or the settlements disagree, it's left to you. For a
  "continues through" event, that's the window between the day after the last day it was still going and
  the first deadline it had ended by.
- **When every deadline settles NO**, the forecast stays open: it hasn't happened yet, but it still might.
  *Needs attention* says the market ended. **Resolve** offers *not by …* in one click, or enter the date
  once it happens.
- **Resolve** by hand takes a date (pick it or type it), a month (`April 2027`), a window (`Apr 1 – Apr 30,
  2027`), `before May 2027`, or `not by 2027-12-31`. On Polymarket, Resolve also shows roughly when the
  YES markets closed (for a "continues through" event, the ones it had ended by): usually about when it
  was confirmed.
- Refused:
  - events where only one market can win;
  - markets that aren't days: meeting names, seasons, weeks, times of day;
  - two markets with the same deadline;
  - other Polymarket events that ask whether something is still going ("Will Maduro still be in power by
    …?"); only "…continues through …?" ladders are read.

In the note, dates are written as `YYYY-MM-DD`:
```yaml
type: forecast
kind: date
question: When will GPT-6 be released?
market: polymarket:gpt-6-released-by        # optional
quantiles: [2027-02-15, 2027-05-01, 2027-10-01]
quantiles_initial: [2027-02-15, 2027-05-01, 2027-10-01]
status: open                                # open | resolved | void
result_date: 2027-04-12                     # once known, or result_range: [2027-04-01, 2027-04-30] ("not by 2027-12-31": [2028-01-01, ])
history:
  - "2026-12-07 17:39 · q 2027-02-15 / 2027-05-01 / 2027-10-01 · mkt 2026-12-31:8% 2027-03-31:31% 2027-06-30:55%"
```
Each market part gives each deadline's chance that it has happened by then. Date notes have no `forecast`
or `result` field, so older versions of the plugin skip them.

**Scoring.** Date forecasts are scored like number forecasts, and share the dashboard's section with them:
your 80% and 50% ranges, where answers fell, and the RPS against the market at its deadlines. An answer
known only as "not by …" can't say which side of your range it fell on when your 90% date is later. It's
left out of the ranges and the chart of where answers fell (the tile says how many). It still counts
against the market.

The chart puts dates up the side, with a dotted line for today. The market's band stops at its last
deadline.

### Linking a forecast later

A forecast made without a market can be linked to one afterwards with **Link this forecast to a market**
(or *Link* in the dashboard's open list). Your forecast doesn't change: the market's price is recorded next to
it now, and from then on you're compared with the market, as if you'd made it with the market linked.

- **Yes/no**: look up the market as in New forecast (pick the outcome on Polymarket). The window shows the
  market's question next to yours, and you tick that your probability is for its YES (or the outcome picked).
  Kalshi and Manifold only have YES to link, so a question that's the opposite of the market can't be linked
  there. A gap of more than 40 points between you and the market gets a warning, since it often means the
  opposite question.
- **Multiple choice**: look up an event. Each option is matched to an answer by name (ignoring case, accents
  and punctuation), and each has a dropdown to change it, or to make it **Other**: every answer not matched to
  an option, and none of them winning. An option named Other (or Any other, Anything else…) is Other. If you
  make another option Other, the window warns that it now stands for all of those, and offers to rename it.
  With no Other option, a win by any answer without an option (or by one added to the event later, or none
  of them winning) voids the forecast, and the window says so.
- **Number and date forecasts**: look up a range event (numbers) or a date ladder (dates), the same kinds New
  forecast takes. The window shows the event next to your question, with your chances and the market's,
  stretch by stretch, and you tick that it asks your question. It warns when the market's unit isn't yours,
  when your median is outside the market's 80% range (often the wrong event), and when a date market's last
  deadline is before your 90% date (you're compared with it only up to its deadlines). Also refused:
  events that have settled, a date ladder whose every deadline settled NO, one the market is already
  all but sure of, and a date forecast whose 10% date has passed (update it first: your chances are read
  from the day of the link, so dates before it can't hold any). What's written: `market`, `linked_at`, and a history point with your unchanged
  points and the market's reading at that moment (no ```` ```market ```` block).
- **Refused**: forecasts that are resolved, void or already linked; markets that have settled or closed
  (their price no longer moves) or have no price; events that have settled, or where several answers can win;
  notes with no dates (when you made the forecast is unknown); and notes with a `market` field that can't be
  read, so it's never silently replaced.
- **What's written**: `market` (with `outcome`, or `option_markets`), `market_p`, `linked_at` (the time of
  the link), a history point with your unchanged forecast and the market's price at that moment, a ```` ```market ````
  block and a "linked to …" line in the Log. Any `market_p_initial` or `blind` left in the note is removed.
- **Scoring**: the time before the link isn't compared with the market. *You vs the market* (the edge, wins
  and losses, topics, the Resolved list, the review on resolution and the CSV's `your_brier_vs_market`) uses
  your score over the same time as the market's, from the link to resolution. Your own Brier still covers
  the forecast's whole life. The Resolved list marks such forecasts "market since" the date, and the link
  isn't counted as one of your forecasts (nor as an update for the *Not updated* reminder). Number and date
  forecasts work the same way: their ranked probability score against the market counts from the link, while
  how often your ranges held the answer still covers the whole forecast. Their CSV has a `linked_at` column.
- **Linked late**: a link made less than the late-forecast cutoff (a week by default) before the question
  resolves gets a warning, and is marked "linked late" in the Resolved list, since by then the answer is
  usually clear. Linking only the forecasts you expect to beat the market would flatter you, so it's worth
  linking as a habit rather than a choice.

Relinking, unlinking and changing the outcome or the options' answers aren't commands: edit the
frontmatter by hand.

### Live prices (```` ```market ```` blocks)

A ```` ```market ```` block shows a live price card. Its first line is a market or an event, written as in
New forecast: `kalshi:TICKER`, `polymarket:slug`, `manifold:slug`, a bare Kalshi ticker, or a kalshi.com,
polymarket.com or manifold.markets link. For Polymarket, an `outcome: No` line tracks the other side.
````
```market
https://polymarket.com/event/next-french-presidential-election
```
````
- **A market** shows its price, bid / ask / last, and a sparkline of this session's moves.
- **An event** with several markets (Kalshi event, Polymarket event), or a Manifold multiple choice question,
  shows its answers, most likely first,
  each with a bar, its price and ▲/▼ for how far it has moved since the card started. Ranges ("1.1% to
  1.5%", "20–39 tweets") keep their own order. The top 8 show (16 for ranges), with *Show all*. A line under
  the title says what the listed answers add up to (over 100% is the market's margin), or that several can
  win. Answers stop being listed once they settle; when all have, the card says who won.
- The price shown is the mid of bid and ask when the spread is 10 points or less, else the last trade, else
  the mid of a wide spread (a market that never traded doesn't read 0%). Journal entries use the same rule.
- Kalshi events and Manifold questions are polled with one request for all answers, on the poll setting. Polymarket answers
  stream live, up to 40 per card; the rest are dimmed and update from Polymarket's copy of the event every
  5 minutes, which is also when answers that settled drop out (allow up to 10 minutes: Polymarket caches it).
- An event with a single market shows as that market. A block is looked up once it's first on screen, and
  only then; cards of the same market or answer share one feed.

### Forecast chart
Each forecast note shows a chart of your probability and the market's over time, drawn from its `history`:
step lines, because each value counts until your next update (exactly how it's scored), with the
resolution marked and, while open, the market price seen by the latest background check. Hover or use the
arrow keys for exact values; *Table* lists them all. New notes include it as a ```` ```forecast-chart ````
block; add one to an older note with **Insert forecast chart**, or chart a forecast from any other note by
linking it inside the block:
````
```forecast-chart
[[Forecasts/Will the bill pass by June]]
```
````

### Bases view
**Open forecasts base** creates `Forecasts.base` in your forecast folder (once; it never overwrites your
edits) and opens it: an [Obsidian Bases](https://help.obsidian.md/bases) table of every forecast note,
with views for **Open** (by resolve date), **Due** (open and past their date), **Resolved** (with your and
the market's Brier and their averages) and **By topic**. Bases can't read the history, so its Brier columns
score your last forecast only; the dashboard has the time-weighted scores. Multiple-choice, number and date
forecasts are listed but not scored there. Needs Obsidian 1.10.3 or later (the command doesn't appear
before that).

Updates to the plugin never change a base you already have. **Recreate forecasts base** writes the current
one (with number and date forecasts' points and answers in its columns) and keeps yours as `Forecasts
(old).base`.

### Practice
**Practice: forecast a resolved question** shows a popular yes/no question that has already resolved on
Manifold (at least 20 traders, open more than a week), with when it was asked and when trading closed.
Give your probability as of a week before close; you then see the answer, your Brier score and the
market's at that point (the price after the last trade before then). *Skip* drops a question for good,
e.g. if you already know how it went. The description is behind a fold, since it sometimes gives the
answer away. The window keeps a running score against the market and, after five answers, a calibration
table. Practice answers are kept in the plugin's `data.json`, not as notes, so they never count in your
real stats.

![Practice: the answer, your Brier score and the market's a week before close](docs/practice.png)

**Practice: forecast a settled number or date** does the same for questions whose answer is a number or a
date, to train your ranges. It picks a settled Kalshi number event (inflation, jobs, unemployment, GDP,
gas prices, the Fed rate, jobless claims) or a closed Polymarket number event or date ladder ("…by …?",
"…continues through …?"). You give your 10% point, median and 90% point (or dates) as of a week before
the answer could be known; for a date ladder, that's a week before the earliest it can have happened.
Then you see:
- the answer, and whether your 80% and 50% ranges held it;
- the market's median and 80% range that day, rebuilt from each market's daily prices;
- your score against it (RPS at the market's edges, carried on past them as for real forecasts; lower is
  better).

The line at the top counts how often your 80% ranges held the answer (aim for 8 in 10) and your record
against the market. After five answers, a table shows where answers fell within your ranges: many at the
ends means your ranges are too narrow, many in the middle too wide. A ladder whose every deadline settled
NO counts too ("not by the last deadline"), so practice isn't tilted toward things that happened. Finding
a question reads some days of prices, which can take a few seconds; the next one is found while you
answer.

**Choosing a topic.** Both practice windows have a **Topic** choice at the top: any topic (the default),
Politics, World affairs, Economy and finance, Technology and AI, Crypto, Science, Sports or Culture. The
number and date window also has a **Kind** choice: numbers and dates, numbers only, or dates only. Your
choices are remembered. On a topic, yes/no questions come from Manifold's topic of that name. Number and date
questions come from Polymarket's tag of that name, plus, for Economy and finance, Kalshi's economic data. Some
topics have few usable number and date questions (Crypto and Sports especially), so finding one can take longer
or fail; *Try again* goes on from where it left off. Each answer records the topics its question belongs to,
whatever you chose, so answers on any topic count by topic too.

**Looking back.** Once you've practiced, the dashboard ends with a **Practice** section, kept apart from
your real stats: your yes/no Brier score against the market's, how often your 80% ranges held the answer,
your record against the market on numbers and dates, a **By topic** table (answers, your yes/no Brier,
80% ranges held and your record against the market on each topic), and the latest 20 answers of each kind (the
question links to its market). The By topic table appears once some answer has a topic. An answer on two
topics counts in both, and answers from before topics were kept show as *Other*. **Export forecasts to CSV** writes them all.

**Getting better?** Once you have more than 20 answers of a kind, a **Trend** table compares your latest 20
(and, past 50, your latest 50) with all of them: your yes/no Brier, you against the market on the same
questions, and how often your 80% ranges held the answer. Each kind is counted by its own latest answers. The
practice windows say the same in a line under the running score, e.g. "Your latest 20: Brier 0.150, better
than your 0.180 over all 64".

### Inline forecasts

![Inline forecasts rendered as live chips in a note](docs/inline.png)
Write a forecast anywhere, in any note, as inline code:
```
`fc 30% Will the bill pass by June? | polymarket:some-slug | 2027-06-30 | #Politics`
```
Only the probability and question are required; market, date and `#topic` are optional, in any order
(`30%`, `30` and `0.3` all mean 30%). Odds work too, as `fc 3:1 …`, `fc 3:1 against …` or `fc +150 …`
(not `1 in 4` or `3 to 1`, since `fc 30 in 2027 …` means 30%). In Live Preview and Reading view it shows as a chip with a
**Save forecast** button (or run **Save inline forecasts in this note**). Saving creates the forecast note,
snapshots the market price, links back to where you wrote it (`origin`), and rewrites the text to
`` `fc [[Forecasts/Will the bill pass by June]]` ``, which renders as a live chip: your number, the market
now, the resolve date and an Update button. **Insert inline forecast** puts `` `fc 50% ` `` at the cursor.

Number and date forecasts work the same way: start with your 10%, median and 90% points (or five, with the
25% and 75% points) separated by `/`, then the question:
```
`fc 3.1 / 3.4 / 3.8 What will CPI be in December? | kalshi:KXCPIYOY-26DEC | #Econ`
`fc 100 / 150 / 220 How many jobs in December? | unit k | step 1 | min 0 | 2027-01-10`
`fc 2027-03-01 / 2027-06-01 / 2027-12-01 When will GPT-6 come out? | polymarket:some-slug`
```
Points can be written as in the number form (`1,200`, `$90`, `150k`, `3%`). Dates are YYYY-MM-DD, and
the 10% date can't be in the past. A number forecast can also take `unit …`, `step …` (what answers are
reported to; 0, the default, for any value), `min …` and `max …` (the lowest and highest possible values).
With a market, its unit, step and lowest value apply unless you give your own, and its prices are read when
you save. The saved chip shows your range, the resolve date (or the answer once resolved) and an Update
button.

### Reminders
The dashboard's **Needs attention** list (and a ```` ```forecasts-attention ```` block, made for a daily-note
template) flags open forecasts that are:
- **Overdue**: past their resolve date.
- **Market moved**: a background check saw the market ≥ 10 points from where it was at your last forecast.
- **Due soon**: resolving within 7 days.
- **Stale**: not updated in 30 days.

Each has Update / Resolve / Snooze 7 days (snooze silences everything except overdue). Once a day after
startup a notice summarises the list; click it to open the dashboard. All thresholds are in settings.

### Export and import

- **Export forecasts to CSV** writes two files to your forecast folder (re-running on the same day
  overwrites them):
  - `Forecast export YYYY-MM-DD.csv`: one row per forecast with question, topic, market, status, result,
    dates, your latest and first probability, the market's, number of updates, your and the market's
    Brier and log scores (per the scoring mode; blank until resolved) and whether it's excluded.
  - `Forecast export YYYY-MM-DD history.csv`: one row per committed forecast (time, you, market).
  - With number or date forecasts, two more: `… numbers.csv` (kind, unit, step, bounds, your points, the
    answer, whether it was in your 80% and 50% ranges, where it fell, your and the market's RPS) and
    `… numbers history.csv` (each committed set of points, with the market's median then). Points are
    separated by `; `. A date forecast's dates are `YYYY-MM-DD`, and a market median past a date market's last
    deadline is `after YYYY-MM-DD`. Values read off the market (its median and 80% range) are rounded to a tenth
    of the step, as the dashboard shows them.
  - With practice answers, `… practice.csv` (yes/no: the question's topics, your probability and the market's a week before close,
    the outcome, both Brier scores and who did better) and `… practice ranges.csv` (numbers and dates: the topics, your
    points, the answer, the market's median and 80% range as of the day you forecast from, whether your
    ranges held it, where it fell, both RPS and who did better).

  Probabilities are fractions (0.35). Text that a spreadsheet would run as a formula (starting with
  `=`, `+`, `-` or `@`) gets a leading `'`.
- **Import forecasts from Fatebook or PredictionBook** turns each question in an export file into
  a forecast note (no market, so it counts in your Brier and calibration but not in "you vs the market"):
  - **Fatebook**: the CSV from *Export all your predictions* in Fatebook's menu. It holds everyone's
    forecasts on questions you can see, so pick which forecaster you are. Every forecast you made
    becomes a history entry; AMBIGUOUS becomes void; the first tag becomes the topic and the question's
    notes its reasoning. Times are read as UTC.
    Multiple-choice questions come in too. The export doesn't say whether only one answer can win, so it's
    read from your forecasts: if they add up to 100% or less and no more than one option resolved YES,
    the question becomes one multiple-choice forecast over the options you forecast, plus Other for
    whatever they leave (Fatebook adds an Other answer to these). Options you changed within a minute of
    each other count as one update, read once they're all in. Otherwise each option becomes its own
    yes/no forecast ("Question: Option"). Fatebook exports "Other won" and "ambiguous" the same way, with
    every option NO. Such a question counts as Other winning if it has a Brier score in the export, and
    as void if it doesn't. A question with more than 8 options, Other included, is left out.
  - **PredictionBook** (retired in 2024; if you moved to Fatebook, use Fatebook's export instead): JSON
    saved from its API (`/api/my_predictions`), with every confidence you gave, or `mine.csv`, which only
    has each prediction's average confidence, so it comes in as a single forecast. Withdrawn predictions
    become void.

  Imported notes carry `imported_from` and `import_id`; importing the same file again skips them.

## Forecast note format
Plain frontmatter, so Bases/Dataview can query it too:
```yaml
type: forecast
question: "Will X happen by Y?"
market: polymarket:some-slug   # optional; or kalshi:TICKER, manifold:slug
outcome: No                    # optional, Polymarket only
forecast: 0.30                 # your latest probability
market_p: 0.41                 # market price when you made that forecast
forecast_initial: 0.33
market_p_initial: 0.41
created: 2026-12-06
updated: 2026-12-06 11:04
resolves: 2027-04-19
topic: Politics
status: open                   # open | resolved | void
result: yes                    # once resolved
resolved: 2027-04-20
resolution_source: polymarket  # kalshi | polymarket | manifold | manual
resolved_at: 2027-04-20 09:15
origin: "[[Daily/2026-12-06]]"   # inline forecasts: the note it was written in
exclude_from_stats: true       # optional: leave out of every score
imported_from: Fatebook        # imported notes only, with import_id
blind: true                    # made in blind mode, without seeing the market price
linked_at: 2026-12-08 14:20    # linked to its market later: compared with it only from then on
history:                       # every forecast you committed, with the market price at that moment
  - "2026-12-06 11:04 · me 33% · mkt 41.05%"
  - "2026-12-09 08:30 · me 30% · mkt 44%"
```
Notes created before `history` existed get it added once at startup, rebuilt from their `## Log`.

## Scoring

![Calibration chart with error bars, and the Brier breakdown](docs/calibration.png)
Brier score `(p − outcome)²` per resolved forecast (0 perfect, 0.25 = always 50%).

By default scoring is **time-weighted**: each entry in `history` counts for as long as it stood (until
your next update, the last one until resolution), so swinging to the right answer the day before it resolves
can't erase months of being wrong. The market is scored over exactly the same intervals using the prices
recorded alongside yours, so "You vs the market" stays a fair head-to-head. For a forecast linked to its
market later (`linked_at`), both of you are scored from the link on for that comparison. Settings can switch to
**latest forecast only**. Calibration uses your time-weighted average probability (or the latest, in that
mode) in 10% buckets against how often they happened. Each bucket has an error bar: the 95% Wilson interval
for its true hit rate, so with a handful of forecasts you can see how much is still noise (a bar that crosses
the diagonal is consistent with good calibration). Buckets with fewer than 5 forecasts are faded. The `## Review` section written on resolution shows
both numbers.

**Skill scores.** "You vs the market" shows a skill score, `1 − your Brier / market Brier` over the
questions where both were scored: ▲ 17% means your Brier is 17% lower than the market's. The Brier tile
says the same against always saying 50% (Brier 0.25).

**Late forecasts.** A forecast first made less than a week before its question resolved is marked *late*
and left out of your Brier, log score, calibration chart, breakdown and topic table: when the answer is
nearly known anyone scores well, so a habit of logging easy last-minute calls would flatter you. Late
forecasts still count in "You vs the market" (the market was just as close to the answer, so the comparison
is fair) and in the time-to-resolution table. The dashboard says how many there are and what they scored,
and marks each one in the Resolved list. Change the cutoff with *Late forecasts (days)* in settings; 0
counts every forecast. Only forecasts with a resolve time (`resolved_at`, or `resolved`) can be late.

**What's in your Brier score.** The dashboard splits your Brier into the Murphy decomposition:
*calibration error* (lower is better: do your 70%s happen 70% of the time?), *discrimination* (higher is
better: how well your forecasts separate what happens from what doesn't) and *difficulty* (the base rate's
own Brier, not under your control), with `Brier = calibration error − discrimination + difficulty`, plus a
small term for forecasts that differ within a 10% bucket.

**By time to resolution.** A table splits your Brier and the market's by how far from resolution each
forecast stood: under a week, 1–4 weeks, 1–3 months, 3–12 months, over a year (counted back from when it
actually resolved). In time-weighted mode each forecast's life is cut at those edges, so one made four
months out and updated weekly counts in four rows, each scored on what you said at that distance. In
latest mode only your last forecast counts, in the row for when you made it. Far-out questions are
usually harder, so compare yourself with the market within a row rather than across rows. Forecasts
with no dates aren't in this table.

**Log score (optional).** Turn on *Show log score* in settings for `−ln(probability you gave the outcome)`,
with probabilities clamped to 1–99% (0 perfect, 0.693 = always 50%). It punishes confident misses far
harder than Brier, and is shown against the market's when both were scored.

## Network use (disclosure)
- **Kalshi**: `GET {base}/markets/{ticker}` (public REST). Live embeds poll every 30s (configurable). A
  kalshi.com page link ends in an event ticker: looking it up also reads `GET {base}/events/{ticker}`, which
  multiple-choice, number and date forecasts linked to an event also use for lookup, updates and resolution, and
  event cards poll for their answers' prices. Markets that settled a while ago are read from
  `{base}/historical/markets` when the others no longer have them.
- **Polymarket**: `gamma-api.polymarket.com` (market lookup; resolution via `?slug=…&closed=true`, which is
  not CDN-cached), `gamma-api.polymarket.com/events/slug/{slug}` (events behind multiple-choice, number and date forecasts,
  and event cards, every 5 minutes while on screen),
  `clob.polymarket.com/midpoint` (current price at forecast time), and the public WebSocket
  `wss://ws-subscriptions-clob.polymarket.com/ws/market` for live embeds.
- **Manifold**: `GET api.manifold.markets/v0/slug/{slug}` (public REST) for lookup, resolution and live
  embeds, which poll on the same interval as Kalshi; for a multiple choice question it also carries every
  answer's probability, so one read covers the whole question (and tells a block it's a question of answers). Practice mode, only when you use it:
  `search-markets` (popular resolved questions, with `topicSlug` when you choose a topic),
  `bets?contractId=…&beforeTime=…&limit=1` (the price a week before close) and `market/{id}` (the
  description and the question's topics).
- **Practice with numbers and dates**, only when you use it: settled Kalshi events
  (`{base}/events?status=settled&series_ticker=…`) and their daily prices
  (`{base}/series/{series}/events/{ticker}/candlesticks`, or each market's
  `{base}/historical/markets/{ticker}/candlesticks`); closed Polymarket events
  (`gamma-api.polymarket.com/events?closed=true…`, with `tag_slug` when you choose a topic) and each market's daily prices
  (`clob.polymarket.com/prices-history`).
- Live prices are fetched only for blocks and chips on screen while the window is visible. A block is
  first looked up (is it a market or an event?) when it's first on screen, once per session. Resolution checks
  run on startup, on the schedule, and on demand, only for open forecasts that link a market; for markets
  still open they record the current price (in the plugin's `data.json`) for the "market moved" reminder.
- Nothing else leaves your device: no telemetry, no analytics, and none of your notes or forecasts are sent
  anywhere. Requests carry only market tickers/slugs.
- **Vault access**: forecasts can live anywhere in the vault, so the plugin lists your Markdown notes and
  checks each one's frontmatter (from Obsidian's metadata cache) for `type: forecast`. It reads the text
  only of forecast notes and of a note where you save inline forecasts, and it edits only forecast notes,
  the `fc` chips you save, and the files it creates in your forecast folder (new forecasts, the base, CSV
  exports).

## Source map
- `src/journal/`: `schema.ts` (note format), `history.ts` (history field, migration from Log),
  `scoring.ts` (Brier, log score, skill, time-weighted, calibration, decomposition, topics, horizons, exclusions), `chart-model.ts` + `forecast-chart.ts`
  (per-forecast chart), `attention.ts` (reminder rules), `markets.ts`
  (lookup / snapshot / resolution), `events.ts` (market events behind multiple-choice forecasts: options,
  market probabilities, resolution), `link.ts` + `link-modal.ts` (linking a forecast to a market later:
  checks, matching options to answers, warnings), `numeric.ts` (number forecasts: parsing, formatting, the
  distribution, RPS, coverage), `numeric-markets.ts` (range events as a distribution, resolution),
  `dates.ts` (date forecasts' calendar dates as day numbers: reading, writing, axis ticks),
  `date-markets.ts` (date ladders: deadlines, stale markets, resolution), `scale.ts` (how a number or date
  forecast's values read, everywhere they're shown),
  `numeric-note.ts` + `numeric-store.ts` + `numeric-scoring.ts` (their notes and scores), `numeric-form.ts` +
  `numeric-modal.ts` (their windows), `store.ts` (create / update / link / resolve / import notes), `csv.ts` +
  `export.ts` (CSV export), `importers.ts` (Fatebook / PredictionBook parsers), `bases.ts` (the ready-made
  Bases file), `practice.ts` + `practice-modal.ts` (practice on resolved Manifold questions), `practice-ranges.ts` +
  `practice-ranges-modal.ts` (practice on settled number and date events, from past prices), `practice-history.ts`
  (practice answers as dashboard rows and CSV, and by topic), `practice-topics.ts` (practice topics and how they map
  to each site's), `inline-parse.ts` +
  `inline.ts` (inline chips: Reading view post-processor and Live Preview CodeMirror widget), `modals.ts`,
  `resolver.ts`, `dashboard.ts`.
- `src/`: live market layer: `hub.ts` (one feed per market or event, paused when off screen), `detect.ts`
  (is a block a market or an event?), `event-quote.ts` (event cards: answers, order, moves, totals),
  `event-feeds.ts` (Kalshi, Polymarket and Manifold event feeds), `manifold-multi.ts` (a Manifold multiple choice
  question's answers: states, probabilities), `polymarket.ts`,
  `kalshi.ts`, `manifold.ts`, `feed.ts`, `poll-feed.ts` (shared polling and backoff), `embed.ts`; `api.ts` (types for the market API responses).

## Development
```
npm install
npm run dev        # watch build to main.js
npm run lint       # eslint with eslint-plugin-obsidianmd (the community review rules)
npm test           # offline unit tests (Node's test runner; no network)
npm run test:coverage  # the same, with a coverage report; fails below 98% of branches or 100% of functions
npm run test:live  # also checks the real Kalshi, Polymarket and Manifold APIs
npm run build      # type-check + production build
```
Tests live in `tests/unit/`, one file per area, run against an in-memory vault (`tests/helpers.ts`), a
stand-in for the `obsidian` module (`tests/obsidian-shim.ts`) and faked HTTP, timers and WebSocket, so they
are fast and deterministic. Coverage counts the plugin's logic; the DOM views (dashboard, modals, embeds,
chips, settings) need a real Obsidian window and are checked by hand.

For a test vault, symlink or copy `main.js`, `manifest.json` and `styles.css` into
`<vault>/.obsidian/plugins/forecast-journal/`.

**Releasing:** add the version's section to `CHANGELOG.md`, run `npm version patch` (updates `manifest.json`
and `versions.json`), push the commit and the tag (no `v` prefix). The Release workflow builds and attaches
the three files, with that `CHANGELOG.md` section as the release notes.

See [CONTRIBUTING.md](CONTRIBUTING.md) for bug reports, ideas and pull requests.

## License
MIT
