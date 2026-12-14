# Ten-paper trial, round 4 — findings

December 2026. Ten more published experiments — none from rounds 1–3 and none built in —
written as definitions from the papers with only what the system offers, run through the real
system (autofix, validate with the dry run and the dashboard check, the robot run-through,
phone screenshots of every screen and the dashboard with mock data, targeted browser checks),
and judged by the same strict rule: anything a lecturer or student would notice is an issue.

Papers: Fan, McCandliss, Sommer, Raz & Posner 2002 (Attention Network Test) · Navon 1977
(global/local letters) · Peterson & Peterson 1959 (short-term forgetting) · digit span forward
and backward · Kirby, Petry & Bickel 1999 (delay discounting, 27 items) · Kahneman & Tversky
1979 (prospect theory problems) · Allan & Gibbon 1991 (temporal bisection) · Jewell & McCourt
2000 (line bisection) · Zajonc 1968 (mere exposure) · Anderson, Bjork & Bjork 1994
(retrieval-induced forgetting).

## Result

| | Round 1 | Round 2 | Round 3 | Round 4 |
|---|---|---|---|---|
| Works | 3 | 3 | 6 | 5 |
| Works, with issues | 2 | 7 | 4 | 5 |
| Broken | 5 | 0 | 0 | 0 |

All ten validated with no errors or warnings on the first try and ran start to finish under the
robot with no errors on any screen. Every saved row checked was right: "kbf" typed for KBF
scored correct with 3 of 3 letters; "3 8 1" and "1,8,3" scored right forward and backward; a
tap at the middle of a shifted line scored correct; the counting phase lasted its 3 s; the
800 ms circle was up for 800 ms; the ANT's spatial cue sat exactly where the arrows came.

Works: Navon · Peterson & Peterson · digit span · delay discounting · prospect theory.
Issues: line bisection · mere exposure · retrieval-induced forgetting · ANT · temporal bisection.

None of the round-1–3 failure kinds came back. The four issues found are new kinds.

## Important

1. **The progress bar jumps on trials that ask nothing** (mere exposure's watching phase,
   retrieval-induced forgetting's study list — and every built-in study list). Between two
   such trials the screen is empty for a moment, and the bar came back sliding in from full
   width: 70% along on trial 2 of 48. Measured at up to 97%.
2. **A rating scale ignores the demo's numbers.** Mere exposure's liking-by-exposure chart was
   flat noise: a rating's demo answer was a random button, never `mock.numbers` or an effect's
   `deltas` — so the finding could not be shown.
3. **A tapped place cannot be charted.** A `location` answer is stored as "0.599,0.500";
   line bisection's finding is WHICH WAY people miss the middle (slightly left), and no chart
   can read that. The tap area's frame is also a ruler for the middle.
4. **Chart labels are still dropped.** "congruent" vanished beside "incongruent" (ANT), and
   "635" between 504 and 800 (temporal bisection) — round 2's tilt rule started too late.

## Minor

5. A stat card rounded a small value to 0 ("average miss: 0" for −0.007).
6. Bars of all-negative values hung from the top of the chart instead of standing on zero; the
   last label of a line chart was cut ("80" for 800, "1(" for 10).
7. The thank-you screen showed "529 mean RT (ms)" after six gambles — a number about speed for a
   study that is not about speed.

## Mistakes in the definitions themselves

- Temporal bisection: the feedback "לא — זה היה {anchor}" shows the English value "long" on a
  Hebrew run; it should name a factor that holds the Hebrew word.
- Digit span: the classic stop rule (two failures at one length) is not written; every length
  is given.

## What was changed in the system

1. The progress bar starts where it is when the screen comes back (never slides from full).
2. A rating's demo answers follow `mock.numbers.response` and `deltas`, on the scale's whole
   numbers; any number answer is centred on the true value only where the rule names one.
3. A `location` answer also stores `location_x`/`location_y` and, against a `near` target,
   `location_dx`/`location_dy` (signed) and `location_error`; the validator knows them, the
   demo taps around the target with the bias `mock.numbers` gives, and the axis reads "Miss
   sideways (− left, + right)". `frame: false` hides the tap area's edge.
4. No group label is ever skipped, and labels tilt as soon as they would touch.
5. Card values below 1 keep two significant figures; bars stand on zero; line charts have room
   for their last label; the thank-you screen shows a reaction time only when the study charts
   one.

Tests: `prompt-tests/paper-trial-4.test.mjs`, and three more checks in
`tests/run-paper-trial.spec.ts` (the progress-bar check fails without its fix: 97%).
