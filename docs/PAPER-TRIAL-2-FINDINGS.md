# Ten-paper trial, round 2 — findings

December 2026. Ten more published experiments, none from round 1 and none already built in,
were written as definitions from the papers, using only what the system offers, and put through
the real system: autofix, validate + dry run, the robot run-through, phone screenshots
(390×844) of every screen and of the dashboard with mock data, and targeted checks in a
browser. Nothing was published and nothing was fixed before this report.

Papers: Henik & Tzelgov 1982 (size congruity) · Jacowitz & Kahneman 1995 (anchoring) ·
Baddeley, Thomson & Buchanan 1975 (word-length effect) · Pashler 1994 (psychological refractory
period — a custom script, the one design the declarative displays cannot express) · Craik &
Tulving 1975 (levels of processing) · Greenwald, McGhee & Schwartz 1998 (IAT, 7 blocks) ·
Tversky & Kahneman 1983 (conjunction fallacy) · line-length discrimination by the method of
constant stimuli · Trick & Pylyshyn 1994 (subitizing) · Posner & Cohen 1984 (inhibition of
return).

## Result

| | Round 1 | Round 2 |
|---|---|---|
| Works | 3 | 3 |
| Works, with issues | 2 | 7 |
| Broken | 5 | **0** |

All ten validated with no errors and ran start to finish under the robot. Every participant
screen was right except one scoring rule (word length). The issues are almost all on the
lecturer's side — the dashboard's demo data and a stat card — and in validator advice.

Verdicts: size congruity **works** · levels of processing **works** · inhibition of return
**works** · anchoring, word length, PRP, IAT, conjunction, line length, subitizing **issues**.

## Important

1. **Partial scoring is defeated by punctuation.** "stoat, harm, worst, yield, twice" scored 1
   of 5 in place instead of 3: the comma stays on each word, so "stoat," ≠ "stoat". People type
   commas. Fix: compare words with surrounding punctuation stripped (and characters ignoring
   punctuation).
2. **Demo data ignores `optionsFrom`.** A mock participant answers from the fixed `options`,
   which are empty when options come from the item, so it "answers" a made-up value. The
   conjunction chart showed no class bars at all; the line-length psychometric curve was a step
   (0% below the standard). Fix: draw the mock answer from the item's own options.
3. **Demo effects cannot name a block.** The IAT's effect is the block (`stage`:
   incompatible), and an effect keyed on `stage` never applied — the demo IAT effect was −1 ms.
   Fix: let mock effects match `stage` (and `repetition`).
4. **A correlation card is rounded to a whole number.** "RT rises with number" showed **1**; any
   r shows as −1, 0 or 1. Fix: show correlations with two decimals.
5. **The validator calls a custom script's columns "not stored".** PRP's script saves `rt1`
   and `rt2` with `exp.done(…, { rt1, rt2 })`, and both charts were warned "would show
   nothing" — they work. A lecturer is told a working chart is broken. Fix: for a phase with a
   custom script, don't warn about fields the validator cannot see (or say "if your script
   saves it").

## Minor

6. **Demo numbers ignore the question's scale.** Anchoring's estimates came out around 50 for
   every question (Everest: 50 m). A number answer with no range and no `mock.numbers` gets a
   0–100 guess. Fix: without a range, mock numbers from what the definition shows (the anchor
   values in the item), or say in the chart that demo numbers are placeholders.
7. **"Only N trials — too few to show an effect"** for a questionnaire (conjunction, 3) and a
   between-subjects design (anchoring, 6), where the effect is read across people. Fix: don't
   give that advice when `assign` is used, or the block has no RT measure (correct none /
   proportion charts).
8. **The thank-you screen says "accuracy" for a judgement task** with `correctMeans` ("100%
   accuracy" after the Linda problem), and tells the student whether they fell for it before
   the class discusses it. Fix: use `correctMeans` as the label, or hide accuracy when it is
   set.
9. **`pair` caps its gap at 6vw** — on a phone the two digits of size congruity were ~20px
   apart for an asked 120px. Fix: shrink the gap only when the pair would not fit.
10. **A feedback message shifts the stimulus.** In inhibition of return the boxes moved ~13px
    when "Too early" replaced the button. Fix: give the message the buttons' space.
11. **Labels near the screen edge** (IAT's category labels at `top-left`/`top-right`) touch the
    edge in English and wrap unevenly in Hebrew. Fix: keep positioned content inside the screen
    (clamp to the edge, with a max width).
12. **Long x-axis labels disappear on a phone** (levels of processing, IAT): the chart drops
    labels that would overlap. Fix: wrap or angle long group labels.
13. **English typed answers sit in a right-to-left box on a Hebrew run** (word length). Fix:
    `dir="auto"` on typed inputs.

## Mistakes in the definitions themselves

- Line length: the equal comparison (150 vs 150) has answer "either", which no button gives,
  so that trial always scores wrong. It should have no correct answer (a `by`/`sets` rule with
  `none` for it). The system had no way to warn — a check that every expected answer is a value
  some button gives would have caught it.
- IAT: the first block has no instructions of its own (they're on the landing page only).
- Anchoring: one chart mixes metres, years and counts; a per-question chart or an anchoring
  index would read better.

## What was changed in the system

Every item above is fixed in the system, and one new safeguard closes the category most of them
fell into:

- **The dashboard check** (`lib/experiment-runtime/demo-check.ts`, run inside `validate()`):
  every definition's demo data is generated and every chart and stat card computed from it. A
  chart that would be empty, a "chose X" chart counting an answer no one gives, a listed group
  that never appears, a stat card with no value, a demo effect that never applies, and typed
  numbers with no known scale are reported to the lecturer before a class sees them. On its
  first run over the built-in experiments it found four real faults: the card-sorting
  perseveration chart and the inattentional-blindness "noticed" chart were blank in the demo,
  the two-step task's reward chart and card could never show anything (real data included),
  and the summary-statistics recognition chart was blank — a regression from round 1's demo
  numbers, which no test had caught.
- Typed answers ignore punctuation (`typedParts`); a count-scored answer is right when every
  part is in place.
- Demo data: answers from the item's own options, effects that name the block (`stage`), a
  mean from the item (`"{q.truth}"`), the trial's own response set, answers to later
  questions, and the card-sorting columns.
- `proportion` may count a stored field (`of`), not only the answer.
- Correlation cards show two decimals; other small values one.
- The validator: script-saved columns count as stored; no "too few trials" for a between-
  subjects design or a questionnaire; the dry run checks answers against the item's own
  options and says how to give a trial no right answer.
- Screens: no "accuracy" on the thank-you screen when `correctMeans` is set; a pair of words
  keeps its gap; a feedback message takes the buttons' height; positioned content stays on
  the screen; typed text runs in its own direction; long chart labels are tilted, not dropped.

Tests: `prompt-tests/paper-trial-2.test.mjs`, and four more checks in `tests/run-paper-trial.spec.ts`.
