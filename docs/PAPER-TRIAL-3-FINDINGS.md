# Ten-paper trial, round 3 — findings

December 2026. Ten more published experiments — none from rounds 1–2 and none built in —
written as definitions from the papers with only what the system offers, run through the real
system (autofix, validate with the dry run and the new dashboard check, the robot run-through,
phone screenshots of every screen and the dashboard with mock data, targeted browser checks),
and judged by the same strict rule as round 2: anything a lecturer or student would notice is
an issue. Nothing was fixed before this report.

Papers: Posner & Mitchell 1967 (letter matching) · Clark & Chase 1972 (sentence–picture
verification) · Collins & Quillian 1969 (semantic verification) · Wason 1968 with Griggs & Cox
1982 (selection task) · Frederick 2005 (Cognitive Reflection Test) · Güth, Schmittberger &
Schwarze 1982 (ultimatum game) · Hick 1952 (choice RT, 1/2/4/8 lights) · Theeuwes 1992
(additional singleton) · Reber 1967 (artificial grammar learning) · pitch threshold by a
2-down-1-up staircase (Levitt 1971).

## Result

| | Round 1 | Round 2 | Round 3 |
|---|---|---|---|
| Works | 3 | 3 | **6** |
| Works, with issues | 2 | 7 | 4 |
| Broken | 5 | 0 | 0 |

All ten validated with no errors and ran start to finish under the robot. Every screen a
student sees was right in nine of ten; every saved row checked was right (Wason's chosen set
"E,7" scored correct, the ultimatum's earnings and running total, the search arrays' exact
counts, the two tones 693 ms apart, the staircase moving the right way).

Works: letter matching · sentence–picture · semantic verification · selection task ·
additional singleton · artificial grammar. Issues: Hick · ultimatum · pitch threshold · CRT.

## Important

1. **A light and its button are in two different places** (Hick). A `positioned` display and a
   `positioned` choice are drawn as two separate 400 px boxes, one above the other — the light
   at the top of the screen, the eight buttons below it. The schema promises "a button sits
   exactly where the stimulus it answers for appeared"; that only holds when the stimulus is
   drawn on the button. Fix: when a phase shows a `positioned` display and asks with a
   `positioned` choice, draw the display inside the buttons' box.
2. **The demo does not run staircases.** The pitch staircase chart is a flat line at 1060 Hz and
   the "threshold" card says 1060 — the very thing the experiment shows is missing from the
   demo (it was round 1's "still open" item). Fix: run each staircase in the demo, stepping by
   the demo participant's right and wrong answers.
3. **A preference with no right answer cannot have a demo effect.** The ultimatum's acceptance
   rate is noise around 50% at every offer; effects only move RT and accuracy, and there is no
   accuracy without a right answer. Fix: let an effect say how often a given answer is chosen
   at a level (`{ "factor": "offer", "level": 1, "chooses": { "accept": 0.2 } }`).
4. **CRT's demo cannot give the intuitive wrong answer.** The new dashboard check flagged the
   "intuitive answer" chart as empty — correctly — but its advice ("check that some button's
   value is exactly that") is wrong for a typed number, and the schema has no clean way to say
   what wrong answers look like. Fix: the same `chooses` (with typed values), and advice that
   fits typed answers.

## Minor

5. **"Only 3 trials — too few"** still said of the CRT: the questionnaire rule only knew
   questions whose options come from the item, not typed-answer questionnaires. Fix: a block
   of different questions (a factor from a pool, no RT measure charted) is a questionnaire.
6. A multi-select's cards are full-width rows (fine on a phone, but they read as a list rather
   than four cards on a table).

## Mistakes in the definitions themselves

- Pitch: the threshold card is labelled "Hz above 1000" but averages the comparison frequency
  itself (1060, not 60).
- Hick: the natural way to write it (a light display plus positioned buttons) is what exposed
  item 1; the built-in serial-RT port avoids it by drawing the dot on the button.

## What was changed in the system

All six are fixed in the system, not in the ten definitions:

1. **A light is drawn on its button.** A `positioned` display shown with `positioned` buttons
   (or before them, in the same trial) is drawn on the buttons' own box, so a light `at`
   "top-left" lights up the button `at` "top-left", and it does not move when the buttons
   come. The light never catches the tap.
2. **The demo runs staircases.** Each staircase starts at `start` in every block and steps
   with the demo participant's answers, who is right about three times in four at their
   threshold. `mock.thresholds` says where that is; by default, halfway between `start` and
   the hard end of the range. The pitch chart now comes down from 1060 Hz and levels off.
3. **A demo effect can say how often an answer is given** — `"chooses": { "accept": 0.2 }`.
   For a choice with no right answer the rest goes to the other buttons; for a typed answer
   the rest is answered as usual. Scored like a real answer, and what follows from the
   answer (the ultimatum's earnings) follows the same answer.
4. **Typed answers in the demo.** The CRT's intuitive answers come from `chooses`; a typed
   number scored as exactly right is exactly that number (estimates still vary). An empty
   "chose X" chart over typed answers now advises `chooses`, not buttons; rates that are not
   proportions, and a threshold naming no staircase, are reported.
5. **A typed-answer questionnaire is not "too few trials"** — questions from a pool, typed or
   rated, with no reaction time charted.
6. **Short multi-select options are cards side by side** (up to four in a row); long ones
   stay rows.

Tests: `prompt-tests/paper-trial-3.test.mjs`, and two more checks in
`tests/run-paper-trial.spec.ts`. With the fixes, all ten definitions validate with no
warnings at all.
