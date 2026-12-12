# Ten-paper trial of the building system — findings to fix

December 2026. Ten published experiments were written as definitions (the building step done
by Claude instead of the metered API) and put through the real system: autofix, validate +
dry run, the robot run-through, phone screenshots (390×844) of every screen and of the
dashboard with mock data, and behaviour checks in a browser. Nothing was published.

Papers: Sperling 1960 (partial report) · Luck & Vogel 1997 (visual working memory) ·
Raymond, Shapiro & Arnell 1992 (attentional blink) · Rogers & Monsell 1995 (task switching) ·
Dehaene, Bossini & Giraux 1993 (SNARC) · Pearlmutter, Garnsey & Bock 1999 (agreement
attraction, self-paced reading) · Logan & Cowan 1984 (stop-signal, auditory) · McKinstry, Dale
& Spivey 2008 (mouse tracking) · Tversky & Kahneman 1981 (framing) · Müller-Lyer by the method
of adjustment.

All ten validated and ran start to finish under the robot with no problems reported. The
problems below are the ones only a person looking at the screens, or a targeted check, found.

## Critical — the experiment would be wrong or unusable

1. **Long text shrinks to unreadable on a phone.** A text display is fitted as if it were one
   line: the longer the sentence, the smaller the font, instead of wrapping. Questions,
   scenarios and intro screens become tiny (framing's scenario, McKinstry's longer questions,
   SNARC's intro). Fix: shrink only for the longest single word; let sentences wrap.
2. **Line drawings are invisible.** `svgPath` only fills; a line has no area, so Müller-Lyer
   (and Ponzo, line bisection, any line figure) shows nothing. It also draws a fixed square
   box of `size`, ignoring the viewBox's shape and the phone's width. Fix: `stroke` and
   `strokeWidth` (fill none), width/height from the viewBox ratio, max-width 100%.
3. **A tone inside a sequence plays when the sequence starts.** Every item of a sequence is
   mounted at once and toggled visible, so a `tone`/`sound` item plays at the phase start, not
   when its slot comes. The auditory stop signal sounded 5 ms after the letter instead of at
   the 250 ms stop-signal delay. Fix: play a sound item when it becomes the visible one.
4. **A block group's values are not filled into the block's own intro.** SNARC's swapped-key
   block said "EVEN numbers: press {map.even}" literally — students cannot know the keys.
   Fix: resolve a stage's title and instructions against the block's context.
5. **Self-paced reading runs right-to-left on a Hebrew run, even for an English sentence.**
   The moving window lays the segments out in reverse. Fix: take the direction from the text
   (Hebrew letters or not), not from the run's language.
6. **Arrays move between phases.** Positions are seeded per trial but scaled to the room left
   in the phase, and the answer buttons take room — Luck & Vogel's test array sat ~30 px
   higher than the sample. Change detection depends on the same places. Fix: lay arrays out
   in the same box in every phase of a trial (independent of what else is on screen).

## Important

7. **Mock data has no numbers for "mean" charts.** Reading times, path deviation, slider
   answers and tower moves come out empty, so the demo chart is blank. Fix: generate
   plausible values for the known measure fields and for numeric answers.
8. **Dry-run messages can say "e.g. ."** when a trial's values are pool items (objects), so
   the lecturer cannot tell which item is at fault. Fix: describe the item by its fields.
9. **A stage group written with `pool` instead of `forEach`** gets five unhelpful errors, and
   the trial planner throws. A model will make this slip. Fix: autofix `pool`→`forEach` on a
   stage group; name the right key in the error; the planner never throws.
10. **An experiment made only of a block group needs a dummy first block**, and an info
    screen with one Continue button is rejected. Fix: allow a one-button info block, or let
    the main block itself be the group.
11. **"Only 1 trials" warning on a design whose trials come from an assigned list**
    (`{group.items}`) — agreement attraction has 8. Fix: count through the assignment.
12a. **A typed answer can only be scored all-or-nothing.** Sperling's measure is the number
    of letters reported correctly (letters available), but `textMatch` marks a row right or
    wrong, so the chart is "whole row right" — a different, harsher measure. Fix: a scoring
    rule that counts matching characters/items in position, stored as a number to chart.
12. **Typed-answer hints are English on a Hebrew run** ("e.g. KLBT", "one letter"). Fix:
    `placeholderHe`.

## Minor

13. Chart axes show raw field names ("Mean track_max_deviation"). Fix: readable defaults.
14. Line charts are smoothed and swing past the real points (SNARC). Fix: straight segments.
15. The thank-you screen shows "accuracy —" for a study with no right answer. Fix: hide it.
16. No simple way to draw Rogers & Monsell's 2×2 grid around the positions. Fix: a grid option
    on `positioned`, or document an overlay of frames.

## Mistakes in the definitions themselves (mine, the way a model would make them)

- Luck & Vogel: set size 8 with 8 colours left no colour for the change — the dry run caught
  it correctly (only the message was unclear, item 8).
- SNARC: `pool` for `forEach` (item 9), and a one-button intro (item 10).

## What was changed in the system

Every item above is fixed in the building system and the runtime, not in the ten definitions,
so the next paper of the same kind gets it right. The model's instructions
(`lib/create-project/prompts.ts`) and the schema it reads as its contract name the new options.

1. Text is sized by its longest word (or line, for monospace), so sentences wrap.
2. `svgPath` takes `stroke`/`strokeWidth`; the box follows the viewBox's shape and never exceeds
   the screen. Autofix draws a literal path that is never closed as lines.
3. A sequence mounts an item holding a tone, sound or video only when its slot comes (again on
   each pass of a repeating stream).
4. A block's title and instructions are filled in from the block's own values.
5. Self-paced reading takes its direction from the sentence.
6. Arrays are measured against the trial stage, the same box in every phase, and the buttons of
   a later phase hold their place (invisible, inert) while they are not yet shown — a stimulus no
   longer moves when they arrive. This also keeps cues and targets aligned.
7. Mock data fills the numbers "mean" charts average (`mock.numbers`, `deltas` on effects, and
   typical values for the runtime's own measures), and slider/number answers are numbers.
8. Dry-run messages describe pool items by their fields.
9. Autofix reads `pool`/`over`/`each` as `forEach` (and `item` as `as`) on a group of blocks; a
   group without `forEach` gets one error that names it; the planner never throws.
10. A single button is accepted where nothing is scored (an information screen).
11. Trials drawn from an assigned item's list are counted through the assignment.
12a. `textMatch` takes `count: "characters" | "words"`; rows store `text_matched`/`text_total`.
12. Typed answers take `placeholderHe`.
13. "Mean" charts are labelled in words. 14. Line charts are straight segments.
15. The thank-you screen shows only accuracy or RT that was actually measured.
16. `positioned` takes `grid: true` for a 2×2 grid sized for a phone.

Tests: `prompt-tests/paper-trial.test.mjs` and `tests/run-paper-trial.spec.ts`.
