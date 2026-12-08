// Worked examples of the paradigms the sequence factors, sound, Gabor patches and the new
// answer kinds opened up — each a complete definition that validates, dry-runs and runs.
//
// They are references, not experiments on the homepage: the test suite builds every one,
// the browser suite takes several through the automatic run-through, and anyone writing a
// definition for one of these paradigms can start from the matching example. Not registered
// as built-ins, so nothing here appears to students.

import type { ExperimentDefinition } from './schema';

const LR = [
  { value: 'left', label: 'Left', labelHe: 'שמאל', key: 'arrowleft' },
  { value: 'right', label: 'Right', labelHe: 'ימין', key: 'arrowright' },
];

/** Task switching (Rogers & Monsell): the cue says which judgement; switches are slower. */
export const TASK_SWITCHING: ExperimentDefinition = {
  version: 1,
  slug: 'exampleTaskSwitching',
  title: 'Task Switching',
  titleHe: 'החלפת משימות',
  category: 'EXECUTIVE CONTROL',
  instructions: {
    en: 'A word tells you the task. ODD/EVEN: left for odd, right for even. SMALL/BIG: left for under 5, right for over 5.',
    he: 'מילה תגיד לכם מה המשימה. זוגי/אי-זוגי: שמאל לאי-זוגי, ימין לזוגי. קטן/גדול: שמאל לפחות מ-5, ימין ליותר מ-5.',
  },
  factors: [
    { name: 'task', levels: ['parity', 'magnitude'] },
    { name: 'digit', levels: [1, 2, 3, 4, 6, 7, 8, 9] },
    { name: 'transition', previous: { factor: 'task', same: 'repeat', different: 'switch' } },
    { name: 'cue', derivedFrom: ['task'], mapping: { parity: 'ODD / EVEN', magnitude: 'SMALL / BIG' } },
    {
      name: 'answer', derivedFrom: ['task', 'digit'],
      mapping: {
        'parity|1': 'left', 'parity|2': 'right', 'parity|3': 'left', 'parity|4': 'right',
        'parity|6': 'right', 'parity|7': 'left', 'parity|8': 'right', 'parity|9': 'left',
        'magnitude|1': 'left', 'magnitude|2': 'left', 'magnitude|3': 'left', 'magnitude|4': 'left',
        'magnitude|6': 'right', 'magnitude|7': 'right', 'magnitude|8': 'right', 'magnitude|9': 'right',
      },
    },
  ],
  repetitions: 3,
  practice: { count: 6, feedback: true, record: false },
  trial: {
    phases: [
      { name: 'cue', display: { kind: 'text', text: '{cue}', size: 28, color: '#a78bfa' }, durationMs: 400 },
      {
        name: 'target', awaitsResponse: true, startsClock: true,
        display: { kind: 'stack', items: [{ kind: 'text', text: '{cue}', size: 20, color: '#a78bfa' }, { kind: 'text', text: '{digit}', size: 64 }] },
      },
    ],
    response: { kind: 'choice', options: LR },
    correct: { kind: 'matchesFactor', factor: 'answer' },
    itiMs: 400,
  },
  store: ['task', 'digit', 'transition'],
  dashboard: {
    charts: [
      { kind: 'bar', title: 'Reaction time: switch vs repeat', groupBy: 'transition', measure: 'meanRt' },
      { kind: 'bar', title: 'Accuracy: switch vs repeat', groupBy: 'transition', measure: 'accuracy' },
    ],
  },
};

/** 2-back: is this letter the same as the one two before? About a third are targets. */
export const N_BACK: ExperimentDefinition = {
  version: 1,
  slug: 'exampleNBack',
  title: '2-Back Working Memory',
  titleHe: 'זיכרון עבודה 2-אחורה',
  category: 'MEMORY',
  instructions: {
    en: 'Letters appear one at a time. Press MATCH when the letter is the same as the one TWO letters before; otherwise press NO.',
    he: 'אותיות יופיעו אחת אחרי השנייה. הקישו "זהה" כשהאות זהה לאות שהופיעה שתיים לפניה; אחרת הקישו "לא".',
  },
  factors: [
    { name: 'isTarget', levels: ['yes', 'no'], weights: [1, 2] },
    { name: 'letter', nBack: { n: 2, target: 'isTarget', when: 'yes', levels: ['B', 'C', 'D', 'F', 'G', 'H', 'K', 'L'] } },
  ],
  repetitions: 36,
  practice: { count: 8, feedback: true, record: false },
  trial: {
    phases: [
      { name: 'letter', display: { kind: 'text', text: '{letter}', size: 72 }, awaitsResponse: true, startsClock: true },
    ],
    response: {
      kind: 'choice',
      options: [
        { value: 'yes', label: 'Match', labelHe: 'זהה', key: 'j' },
        { value: 'no', label: 'No', labelHe: 'לא', key: 'f' },
      ],
    },
    correct: { kind: 'matchesFactor', factor: 'isTarget' },
    itiMs: 500,
  },
  store: ['isTarget', 'letter'],
  dashboard: { charts: [{ kind: 'bar', title: 'Accuracy on targets and non-targets', groupBy: 'isTarget', measure: 'accuracy' }] },
};

/** Probabilistic reversal learning: A pays 80% of the time, then — unannounced — B does. */
export const REVERSAL_LEARNING: ExperimentDefinition = {
  version: 1,
  slug: 'exampleReversal',
  title: 'Probabilistic Reversal Learning',
  titleHe: 'למידת היפוך הסתברותית',
  category: 'LEARNING',
  instructions: {
    en: 'Choose a card. One of them wins more often — find it. Things may change.',
    he: 'בחרו קלף. אחד מהם מנצח לעתים קרובות יותר — מצאו אותו. הדברים עשויים להשתנות.',
  },
  factors: [
    { name: 'rewarded', schedule: [{ count: 30, value: 'A' }, { value: 'B' }] },
    { name: 'lucky', levels: [true, false], weights: [80, 20] },
    { name: 'winA', derivedFrom: ['rewarded', 'lucky'], mapping: { 'A|true': 'WIN', 'A|false': 'LOSE', 'B|true': 'LOSE', 'B|false': 'WIN' } },
    { name: 'winB', derivedFrom: ['rewarded', 'lucky'], mapping: { 'A|true': 'LOSE', 'A|false': 'WIN', 'B|true': 'WIN', 'B|false': 'LOSE' } },
  ],
  repetitions: 60,
  trial: {
    phases: [
      { name: 'choose', display: { kind: 'text', text: 'A or B?', textHe: 'A או B?', size: 28 }, awaitsResponse: true, startsClock: true },
      { name: 'result', display: { kind: 'text', text: '{result}', size: 40 }, durationMs: 700 },
    ],
    response: { kind: 'choice', options: [{ value: 'A', label: 'A' }, { value: 'B', label: 'B' }] },
    correct: { kind: 'matchesFactor', factor: 'rewarded' },
    outcomes: [{ name: 'result', by: 'answer.choose', cases: { A: '{winA}', B: '{winB}' } }],
    itiMs: 300,
  },
  store: ['rewarded', 'lucky', 'result'],
  dashboard: { charts: [{ kind: 'bar', title: 'Choosing the better card, before and after the reversal', groupBy: 'rewarded', measure: 'accuracy' }] },
};

/** The Iowa gambling task: two decks pay big and lose bigger; two pay little and win overall. */
export const IOWA_GAMBLING: ExperimentDefinition = {
  version: 1,
  slug: 'exampleIowa',
  title: 'Iowa Gambling Task',
  titleHe: 'משימת ההימורים של איווה',
  category: 'DECISION MAKING',
  instructions: {
    en: 'You start with 2000 points. Pick a card from any deck; each pays points and sometimes takes some away. Win as many as you can.',
    he: 'אתם מתחילים עם 2000 נקודות. בחרו קלף מאיזו חפיסה שתרצו; כל קלף נותן נקודות ולפעמים לוקח. נסו לצבור כמה שיותר.',
  },
  factors: [
    { name: 'lossA', levels: [0, -250], weights: [50, 50] },
    { name: 'lossB', levels: [0, -1250], weights: [90, 10] },
    { name: 'lossC', levels: [0, -50], weights: [50, 50] },
    { name: 'lossD', levels: [0, -250], weights: [90, 10] },
    { name: 'netA', derivedFrom: ['lossA'], mapping: { '0': 100, '-250': -150 } },
    { name: 'netB', derivedFrom: ['lossB'], mapping: { '0': 100, '-1250': -1150 } },
    { name: 'netC', derivedFrom: ['lossC'], mapping: { '0': 50, '-50': 0 } },
    { name: 'netD', derivedFrom: ['lossD'], mapping: { '0': 50, '-250': -200 } },
  ],
  repetitions: 60,
  trial: {
    phases: [
      { name: 'pick', display: { kind: 'text', text: 'Points: {points}', textHe: 'נקודות: {points}', size: 26 }, awaitsResponse: true, startsClock: true },
      { name: 'paid', display: { kind: 'text', text: '{payoff}  →  {points}', size: 30 }, durationMs: 900 },
    ],
    response: { kind: 'choice', options: ['A', 'B', 'C', 'D'].map(d => ({ value: d, label: d })) },
    correct: { kind: 'none' },
    outcomes: [{ name: 'payoff', by: 'answer.pick', cases: { A: '{netA}', B: '{netB}', C: '{netC}', D: '{netD}' } }],
    tally: { name: 'points', add: '{payoff}', start: 2000 },
    itiMs: 300,
  },
  store: ['payoff', 'points'],
  dashboard: { charts: [{ title: 'Deck choices', groupBy: 'response', measure: 'count', kind: 'pie' }] },
};

/** Motion-coherence threshold by a 2-down-1-up staircase on the built-in dot field. */
export const MOTION_THRESHOLD: ExperimentDefinition = {
  version: 1,
  slug: 'exampleMotionThreshold',
  title: 'Motion Coherence Threshold',
  titleHe: 'סף קוהרנטיות תנועה',
  category: 'PERCEPTION',
  instructions: {
    en: 'Dots move; some drift left or right together. Say which way. It gets harder as you get it right.',
    he: 'נקודות נעות; חלקן נעות יחד שמאלה או ימינה. אמרו לאן. זה נעשה קשה יותר ככל שתצליחו.',
  },
  factors: [
    { name: 'direction', levels: [0, 180] },
    { name: 'coherence', staircase: { start: 60, step: 6, min: 0, max: 100 } },
    { name: 'answer', derivedFrom: ['direction'], mapping: { '0': 'right', '180': 'left' } },
  ],
  repetitions: 20,
  practice: { count: 4, feedback: true, record: false },
  trial: {
    phases: [
      { name: 'fix', display: { kind: 'fixation' }, durationMs: 400 },
      { name: 'dots', display: { kind: 'dots', coherence: '{coherence}', direction: '{direction}', count: 150 }, durationMs: 800 },
      { name: 'answer', display: { kind: 'text', text: 'Which way?', textHe: 'לאן?', size: 22 }, awaitsResponse: true, startsClock: true },
    ],
    response: { kind: 'choice', options: LR },
    correct: { kind: 'matchesFactor', factor: 'answer' },
    itiMs: 400,
  },
  store: ['direction', 'coherence'],
  dashboard: { charts: [{ kind: 'bar', title: 'Accuracy at each coherence visited', groupBy: 'coherence', measure: 'accuracy' }] },
};

/** Corsi block tapping on a 3×3 board: watch the blocks light up, then tap them in order. */
export const CORSI: ExperimentDefinition = {
  version: 1,
  slug: 'exampleCorsi',
  title: 'Corsi Block Tapping',
  titleHe: 'משימת קורסי',
  category: 'MEMORY',
  instructions: {
    en: 'Squares light up one after another. Then tap them in the same order.',
    he: 'ריבועים יידלקו אחד אחרי השני. אחר כך הקישו עליהם באותו סדר.',
  },
  pools: {
    sequences: [
      { len: 3, ms: 3000, answer: 'top-left,center,bottom-right', steps: [{ at: 'top-left' }, { at: 'center' }, { at: 'bottom-right' }] },
      { len: 3, ms: 3000, answer: 'right,top,bottom-left', steps: [{ at: 'right' }, { at: 'top' }, { at: 'bottom-left' }] },
      { len: 4, ms: 4000, answer: 'left,top-right,bottom,center', steps: [{ at: 'left' }, { at: 'top-right' }, { at: 'bottom' }, { at: 'center' }] },
      { len: 4, ms: 4000, answer: 'bottom-right,top-left,right,top', steps: [{ at: 'bottom-right' }, { at: 'top-left' }, { at: 'right' }, { at: 'top' }] },
      { len: 5, ms: 5000, answer: 'center,bottom-left,top,right,left', steps: [{ at: 'center' }, { at: 'bottom-left' }, { at: 'top' }, { at: 'right' }, { at: 'left' }] },
      { len: 5, ms: 5000, answer: 'top-right,bottom,left,center,top-left', steps: [{ at: 'top-right' }, { at: 'bottom' }, { at: 'left' }, { at: 'center' }, { at: 'top-left' }] },
    ],
  },
  factors: [{ name: 'seq', from: 'sequences' }],
  repetitions: 2,
  order: 'fixed',
  trial: {
    phases: [
      { name: 'ready', display: { kind: 'fixation' }, durationMs: 600 },
      {
        name: 'show', durationMs: '{seq.ms}',
        display: {
          kind: 'sequence', from: '{seq.steps}', as: 'step', itemMs: 700, gapMs: 300,
          item: { kind: 'positioned', at: '{step.at}', content: { kind: 'shape', shape: 'square', size: 70, color: '#a78bfa' } },
        },
      },
      { name: 'recall', display: { kind: 'blank' }, awaitsResponse: true, startsClock: true },
    ],
    response: {
      kind: 'ordered', length: '{seq.len}', layout: 'positioned',
      options: ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right']
        .map(at => ({ value: at, label: ' ', at: at as 'center' })),
    },
    correct: { kind: 'matchesFactor', factor: 'seq.answer' },
    itiMs: 600,
  },
  store: ['seq.len'],
  dashboard: { charts: [{ kind: 'bar', title: 'Accuracy by sequence length', groupBy: 'seq.len', measure: 'accuracy' }] },
};

/** Pitch discrimination with rare high tones to one ear or the other (an auditory oddball). */
export const AUDITORY_ODDBALL: ExperimentDefinition = {
  version: 1,
  slug: 'exampleOddball',
  title: 'Auditory Oddball',
  titleHe: 'צליל חריג',
  category: 'ATTENTION',
  instructions: {
    en: 'Use headphones. You will hear tones. Press HIGH for the high tone and LOW for the usual one.',
    he: 'השתמשו באוזניות. תשמעו צלילים. הקישו "גבוה" לצליל הגבוה ו"נמוך" לצליל הרגיל.',
  },
  factors: [
    { name: 'pitch', levels: [1000, 1500], weights: [80, 20] },
    { name: 'ear', levels: ['left', 'right'] },
    { name: 'answer', derivedFrom: ['pitch'], mapping: { '1000': 'low', '1500': 'high' } },
  ],
  repetitions: 20,
  trial: {
    phases: [
      { name: 'fix', display: { kind: 'fixation' }, durationMs: 500 },
      { name: 'tone', display: { kind: 'tone', frequency: '{pitch}', durationMs: 200, ear: '{ear}' }, awaitsResponse: true, startsClock: true },
    ],
    response: {
      kind: 'choice',
      options: [{ value: 'low', label: 'Low', labelHe: 'נמוך', key: 'f' }, { value: 'high', label: 'High', labelHe: 'גבוה', key: 'j' }],
    },
    correct: { kind: 'matchesFactor', factor: 'answer' },
    itiMs: 500,
  },
  store: ['pitch', 'ear'],
  dashboard: { charts: [{ kind: 'bar', title: 'Reaction time: usual vs rare tone', groupBy: 'pitch', measure: 'meanRt' }] },
};

/** Orientation discrimination with Gabor patches: tilted left or right of vertical? */
export const GABOR_ORIENTATION: ExperimentDefinition = {
  version: 1,
  slug: 'exampleGabor',
  title: 'Orientation Discrimination',
  titleHe: 'הבחנת כיוון',
  category: 'PERCEPTION',
  instructions: {
    en: 'A striped patch flashes. Are the stripes tilted to the left or to the right?',
    he: 'כתם מפוספס יהבהב. האם הפסים נוטים שמאלה או ימינה?',
  },
  factors: [
    { name: 'tilt', levels: [-8, -4, -2, 2, 4, 8] },
    { name: 'answer', derivedFrom: ['tilt'], mapping: { '-8': 'left', '-4': 'left', '-2': 'left', '2': 'right', '4': 'right', '8': 'right' } },
  ],
  repetitions: 6,
  practice: { count: 4, feedback: true, record: false },
  trial: {
    phases: [
      { name: 'fix', display: { kind: 'fixation' }, durationMs: 400 },
      { name: 'patch', display: { kind: 'gabor', orientation: '{tilt}', contrast: 40, cycles: 6 }, durationMs: 200 },
      { name: 'answer', display: { kind: 'text', text: 'Left or right?', textHe: 'שמאלה או ימינה?', size: 22 }, awaitsResponse: true, startsClock: true },
    ],
    response: { kind: 'choice', options: LR },
    correct: { kind: 'matchesFactor', factor: 'answer' },
    itiMs: 400,
  },
  store: ['tilt'],
  dashboard: { charts: [{ kind: 'bar', title: 'Accuracy by tilt', groupBy: 'tilt', measure: 'accuracy' }] },
};

/** Where was it? A dot in one of nine places, a pause, then tap where it was. */
export const SPATIAL_MEMORY: ExperimentDefinition = {
  version: 1,
  slug: 'exampleSpatialMemory',
  title: 'Spatial Memory',
  titleHe: 'זיכרון מרחבי',
  category: 'MEMORY',
  instructions: {
    en: 'A dot appears in the square, then disappears. Tap where it was.',
    he: 'נקודה תופיע בריבוע ותיעלם. הקישו היכן הייתה.',
  },
  pools: {
    spots: [
      { x: 0.2, y: 0.2 }, { x: 0.5, y: 0.2 }, { x: 0.8, y: 0.2 },
      { x: 0.2, y: 0.5 }, { x: 0.5, y: 0.5 }, { x: 0.8, y: 0.5 },
      { x: 0.2, y: 0.8 }, { x: 0.5, y: 0.8 }, { x: 0.8, y: 0.8 },
    ],
  },
  factors: [{ name: 'spot', from: 'spots' }],
  repetitions: 2,
  trial: {
    phases: [
      { name: 'fix', display: { kind: 'fixation' }, durationMs: 400 },
      // Shown in a square the same size as the answer square, so the place seen and the
      // place tapped are measured on one and the same square.
      { name: 'show', display: { kind: 'spot', x: '{spot.x}', y: '{spot.y}' }, durationMs: 800 },
      { name: 'hold', display: { kind: 'blank' }, durationMs: 1000 },
      { name: 'where', display: { kind: 'text', text: 'Where was it?', textHe: 'היכן הייתה?', size: 20 }, awaitsResponse: true, startsClock: true },
    ],
    response: { kind: 'location', size: 320 },
    correct: { kind: 'near', factor: 'spot', within: 0.15 },
    itiMs: 400,
  },
  store: ['spot.x', 'spot.y'],
  dashboard: { charts: [{ kind: 'bar', title: 'Accuracy by row', groupBy: 'spot.y', measure: 'accuracy' }] },
};

/** Every example, for the tests. */
/**
 * The stop-signal task (Logan & Cowan; Verbruggen's consensus guide): press the arrow's
 * direction as fast as possible — but on a quarter of trials the arrow turns red after a
 * delay, and then press nothing. The delay is a staircase that moves on stop trials only, so
 * each participant ends up stopping about half the time; the delay they settle at, with
 * their go reaction time, gives the stop-signal reaction time.
 *
 * The answer stays open across the delay: the response phase shows a held sequence (the
 * arrow, then the red arrow) on stop trials, so a press before or after the arrow turns red is
 * one press in one phase. Withholding is "none", the answer a phase that runs out gives.
 */
export const STOP_SIGNAL: ExperimentDefinition = {
  version: 1,
  slug: 'exampleStopSignal',
  title: 'Stop-Signal Task',
  titleHe: 'משימת אות עצירה',
  category: 'ATTENTION',
  instructions: {
    en: 'Press the direction the arrow points, as fast as you can. If the arrow turns RED, try not to press at all. Do not wait for it — it only happens sometimes.',
    he: 'לחצו על הכיוון שאליו מצביע החץ, מהר ככל האפשר. אם החץ הופך לאדום, נסו לא ללחוץ בכלל. אל תחכו לזה — זה קורה רק לפעמים.',
  },
  factors: [
    { name: 'type', levels: ['go', 'go', 'go', 'stop'] },
    { name: 'direction', levels: ['left', 'right'] },
    { name: 'arrow', derivedFrom: ['direction'], mapping: { left: '←', right: '→' } },
    { name: 'answer', derivedFrom: ['type', 'direction'], mapping: { 'go|left': 'left', 'go|right': 'right', 'stop|left': 'none', 'stop|right': 'none' } },
    { name: 'ssd', staircase: { start: 250, step: 50, min: 50, max: 900, down: 1, up: 1, harder: 'higher', when: { factor: 'type', is: 'stop' } } },
  ],
  repetitions: 6,
  practice: { count: 8, feedback: true, record: false },
  trial: {
    phases: [
      { name: 'fix', display: { kind: 'fixation' }, durationMs: 500 },
      {
        name: 'go',
        display: {
          kind: 'switch', by: 'type',
          cases: {
            go: { kind: 'text', text: '{arrow}', size: 96 },
            stop: {
              kind: 'sequence', itemMs: '{ssd}', hold: true,
              items: [{ kind: 'text', text: '{arrow}', size: 96 }, { kind: 'text', text: '{arrow}', size: 96, color: '#ef4444' }],
            },
          },
        },
        awaitsResponse: true,
        startsClock: true,
        timeoutMs: 1000,
      },
    ],
    response: { kind: 'choice', options: LR },
    correct: { kind: 'matchesFactor', factor: 'answer' },
    itiMs: 500,
  },
  store: ['type', 'direction', 'ssd'],
  dashboard: {
    charts: [
      { kind: 'bar', title: 'Stopped on stop trials, pressed right on go trials', groupBy: 'type', measure: 'accuracy' },
      { kind: 'bar', title: 'Reaction time: go trials vs failed stops', groupBy: 'type', measure: 'meanRt' },
    ],
  },
};

/**
 * Inattentional blindness (Simons & Chabris): count the passes made by one team, then say
 * whether anything unusual happened. The clip plays to its end — the phase has no duration,
 * so it ends when the video does — and then come the count and the question.
 *
 * Not among the run-through examples: it needs a clip, and the clip is the lecturer's to
 * upload (the original is copyrighted). `assets` here names the file the definition expects;
 * a real one is written by the upload.
 */
export const INATTENTIONAL_BLINDNESS: ExperimentDefinition = {
  version: 1,
  slug: 'exampleInattentionalBlindness',
  title: 'Inattentional Blindness',
  titleHe: 'עיוורון קשב',
  category: 'ATTENTION',
  instructions: {
    en: 'Watch the video and count how many times the players in WHITE pass the ball. Count silently and carefully.',
    he: 'צפו בסרטון וספרו כמה פעמים השחקנים בלבן מוסרים את הכדור. ספרו בשקט ובקפידה.',
  },
  assets: { base: 'https://example.invalid/experiment-assets/exampleInattentionalBlindness/', files: ['passes.mp4'] },
  factors: [{ name: 'clip', levels: ['passes.mp4'] }],
  repetitions: 1,
  trial: {
    phases: [
      { name: 'ready', display: { kind: 'fixation' }, durationMs: 1000 },
      { name: 'watch', display: { kind: 'video', src: '{clip}' } },
      { name: 'count', display: { kind: 'text', text: 'How many passes did the WHITE team make?', textHe: 'כמה מסירות ביצעה הקבוצה הלבנה?', size: 22 }, awaitsResponse: true, startsClock: true },
      { name: 'noticed', display: { kind: 'text', text: 'Did you notice anything unusual in the video?', textHe: 'האם שמתם לב למשהו חריג בסרטון?', size: 22 }, awaitsResponse: true },
    ],
    response: [
      { phase: 'count', kind: 'number', min: 0, max: 100 },
      { phase: 'noticed', kind: 'choice', options: [{ value: 'yes', label: 'Yes', labelHe: 'כן' }, { value: 'no', label: 'No', labelHe: 'לא' }] },
    ],
    correct: { kind: 'none' },
  },
  store: ['clip'],
  dashboard: { charts: [{ kind: 'bar', title: 'Noticed something unusual', groupBy: 'noticed', measure: 'count' }] },
};

/**
 * Mouse tracking (Dale, Kehoe & Spivey 2007): is it a mammal or a fish? Press Start at the
 * bottom, then move to the answer in the top corner. On an atypical animal — a whale, a bat —
 * the hand curves toward the wrong category on its way to the right one, and the path's
 * maximum deviation says how strongly. Use a mouse: a finger has no path between touches.
 */
export const MOUSE_TRACKING: ExperimentDefinition = {
  version: 1,
  slug: 'exampleMouseTracking',
  title: 'Mouse Tracking: Category Typicality',
  titleHe: 'מעקב עכבר: טיפוסיות קטגוריה',
  category: 'LANGUAGE',
  instructions: {
    en: 'Use a mouse. Press Start, then move to MAMMAL or FISH as fast as you can. Start moving right away.',
    he: 'השתמשו בעכבר. לחצו התחלה, ואז הזיזו אל יונק או דג מהר ככל האפשר. התחילו לזוז מיד.',
  },
  pools: {
    animals: [
      { word: 'dog', wordHe: 'כלב', category: 'mammal', typicality: 'typical' },
      { word: 'horse', wordHe: 'סוס', category: 'mammal', typicality: 'typical' },
      { word: 'whale', wordHe: 'לווייתן', category: 'mammal', typicality: 'atypical' },
      { word: 'bat', wordHe: 'עטלף', category: 'mammal', typicality: 'atypical' },
      { word: 'salmon', wordHe: 'סלמון', category: 'fish', typicality: 'typical' },
      { word: 'trout', wordHe: 'פורל', category: 'fish', typicality: 'typical' },
      { word: 'eel', wordHe: 'צלופח', category: 'fish', typicality: 'atypical' },
      { word: 'seahorse', wordHe: 'סוסון ים', category: 'fish', typicality: 'atypical' },
    ],
  },
  factors: [{ name: 'animal', from: 'animals' }],
  repetitions: 2,
  practice: { count: 2, feedback: true, record: false },
  trial: {
    phases: [
      {
        name: 'choose',
        display: { kind: 'text', text: '{animal.word}', textHe: '{animal.wordHe}', size: 40 },
        awaitsResponse: true,
        startsClock: true,
      },
    ],
    response: {
      kind: 'choice',
      layout: 'positioned',
      track: true,
      options: [
        { value: 'mammal', label: 'MAMMAL', labelHe: 'יונק', at: 'top-left' },
        { value: 'fish', label: 'FISH', labelHe: 'דג', at: 'top-right' },
      ],
    },
    correct: { kind: 'matchesFactor', factor: 'animal.category' },
    itiMs: 300,
  },
  store: ['animal.word', 'animal.category', 'animal.typicality'],
  dashboard: {
    charts: [
      { kind: 'bar', title: 'Pull toward the other category (max deviation)', groupBy: 'animal.typicality', measure: 'mean', of: 'track_max_deviation', correctOnly: true },
      { kind: 'bar', title: 'Reaction time', groupBy: 'animal.typicality', measure: 'meanRt', correctOnly: true },
    ],
  },
};

/**
 * Tower of Hanoi: move the whole tower to the right-hand peg, one disk at a time, never a
 * larger disk on a smaller one. Three disks take at least 7 moves, four at least 15; the
 * excess over that, and the time before the first move, are the measures.
 */
export const TOWER_OF_HANOI: ExperimentDefinition = {
  version: 1,
  slug: 'exampleTowerOfHanoi',
  title: 'Tower of Hanoi',
  titleHe: 'מגדלי האנוי',
  category: 'REASONING',
  instructions: {
    en: 'Move the whole tower to match the goal. Tap a peg to lift its top disk, then tap where to put it. Never put a larger disk on a smaller one. Plan first — use as few moves as you can.',
    he: 'העבירו את כל המגדל כך שיתאים למטרה. הקישו על מוט כדי להרים את הדיסקית העליונה, ואז הקישו היכן להניח אותה. לעולם אל תניחו דיסקית גדולה על קטנה. תכננו קודם — השתמשו בכמה שפחות מהלכים.',
  },
  pools: {
    problems: [
      { disks: 3, start: [[3, 2, 1], [], []], goal: [[], [], [3, 2, 1]] },
      { disks: 4, start: [[4, 3, 2, 1], [], []], goal: [[], [], [4, 3, 2, 1]] },
    ],
  },
  factors: [{ name: 'problem', from: 'problems' }],
  repetitions: 1,
  order: 'fixed',
  trial: {
    phases: [{ name: 'solve', display: { kind: 'blank' }, awaitsResponse: true, startsClock: true }],
    response: { kind: 'towers', rule: 'hanoi', start: '{problem.start}', goal: '{problem.goal}' },
    correct: { kind: 'reported' },
    itiMs: 800,
  },
  store: ['problem.disks'],
  dashboard: {
    charts: [
      { kind: 'bar', title: 'Moves beyond the minimum', groupBy: 'problem.disks', measure: 'mean', of: 'towers_excess' },
      { kind: 'bar', title: 'Planning time before the first move (ms)', groupBy: 'problem.disks', measure: 'mean', of: 'towers_first_move_ms' },
    ],
  },
};

/**
 * Tower of London (Shallice 1982): rearrange three coloured balls on pegs that hold three,
 * two and one to match the goal, in as few moves as possible. Problems need 2 to 5 moves;
 * planning time and excess moves grow with them, which is the executive-function result.
 */
export const TOWER_OF_LONDON: ExperimentDefinition = {
  version: 1,
  slug: 'exampleTowerOfLondon',
  title: 'Tower of London',
  titleHe: 'מגדל לונדון',
  category: 'REASONING',
  instructions: {
    en: 'Rearrange the balls to match the goal. Tap a peg to lift its top ball, then tap where to put it. The pegs hold three, two and one ball. Plan before you move — use as few moves as you can.',
    he: 'סדרו את הכדורים כך שיתאימו למטרה. הקישו על מוט כדי להרים את הכדור העליון, ואז הקישו היכן להניח אותו. המוטות מחזיקים שלושה, שניים וכדור אחד. תכננו לפני שתזיזו — השתמשו בכמה שפחות מהלכים.',
  },
  pools: {
    problems: [
      { moves: 2, start: [[1, 2], [3], []], goal: [[], [3, 1], [2]] },
      { moves: 2, start: [[1, 2], [3], []], goal: [[1], [2], [3]] },
      { moves: 3, start: [[1, 2], [3], []], goal: [[2], [3, 1], []] },
      { moves: 3, start: [[1, 2], [3], []], goal: [[1, 3], [2], []] },
      { moves: 4, start: [[1, 2], [3], []], goal: [[3], [2, 1], []] },
      { moves: 4, start: [[1, 2], [3], []], goal: [[2, 3], [], [1]] },
      { moves: 5, start: [[1, 2], [3], []], goal: [[3, 1], [2], []] },
      { moves: 5, start: [[1, 2], [3], []], goal: [[2, 1, 3], [], []] },
    ],
  },
  factors: [{ name: 'problem', from: 'problems' }],
  repetitions: 1,
  order: 'fixed',
  trial: {
    phases: [{ name: 'solve', display: { kind: 'blank' }, awaitsResponse: true, startsClock: true }],
    response: { kind: 'towers', rule: 'any', capacity: [3, 2, 1], start: '{problem.start}', goal: '{problem.goal}', maxMoves: 20 },
    correct: { kind: 'reported' },
    itiMs: 800,
  },
  store: ['problem.moves'],
  dashboard: {
    charts: [
      { kind: 'line', title: 'Planning time by problem length (ms)', groupBy: 'problem.moves', measure: 'mean', of: 'towers_first_move_ms' },
      { kind: 'bar', title: 'Solved in the minimum', groupBy: 'problem.moves', measure: 'accuracy' },
    ],
  },
};

/**
 * Self-paced reading of garden-path sentences (Ferreira & Clifton; MacDonald et al.): "The
 * horse raced past the barn fell" is read slowly at "fell", where the first reading collapses;
 * with "that was" spelled out, it is not. Each segment's time is stored, the critical one on
 * its own; a yes/no question after each sentence checks it was read. The sentences are English
 * on either language run — a translation would not keep the ambiguity.
 */
export const SELF_PACED_READING: ExperimentDefinition = {
  version: 1,
  slug: 'exampleSelfPacedReading',
  title: 'Self-Paced Reading: Garden Paths',
  titleHe: 'קריאה בקצב עצמי: משפטי שביל הגן',
  category: 'LANGUAGE',
  instructions: {
    en: 'Read each sentence one part at a time: press the space bar (or tap Next) to see the next part. Read naturally, then answer the question.',
    he: 'קראו כל משפט חלק אחר חלק: לחצו על מקש הרווח (או הקישו "הבא") כדי לראות את החלק הבא. קראו באופן טבעי, ואז ענו על השאלה. המשפטים באנגלית.',
  },
  pools: {
    sentences: [
      { condition: 'garden path', text: 'The horse / raced / past the barn / fell / to the ground.', critical: 3, question: 'Did the horse fall?', questionHe: 'האם הסוס נפל?', answer: 'yes' },
      { condition: 'garden path', text: 'The boat / floated / down the river / sank / last night.', critical: 3, question: 'Did the boat sink?', questionHe: 'האם הסירה טבעה?', answer: 'yes' },
      { condition: 'garden path', text: 'The man / pushed / through the door / smiled / at us.', critical: 3, question: 'Did the man frown?', questionHe: 'האם האיש הזעיף פנים?', answer: 'no' },
      { condition: 'garden path', text: 'The cake / baked / in the oven / burned / quickly.', critical: 3, question: 'Was the cake perfect?', questionHe: 'האם העוגה הייתה מושלמת?', answer: 'no' },
      { condition: 'unambiguous', text: 'The horse / that was raced / past the barn / fell / to the ground.', critical: 3, question: 'Did the horse fall?', questionHe: 'האם הסוס נפל?', answer: 'yes' },
      { condition: 'unambiguous', text: 'The boat / that was floated / down the river / sank / last night.', critical: 3, question: 'Did the boat sink?', questionHe: 'האם הסירה טבעה?', answer: 'yes' },
      { condition: 'unambiguous', text: 'The man / who was pushed / through the door / smiled / at us.', critical: 3, question: 'Did the man frown?', questionHe: 'האם האיש הזעיף פנים?', answer: 'no' },
      { condition: 'unambiguous', text: 'The cake / that was baked / in the oven / burned / quickly.', critical: 3, question: 'Was the cake perfect?', questionHe: 'האם העוגה הייתה מושלמת?', answer: 'no' },
    ],
  },
  factors: [{ name: 'item', from: 'sentences' }],
  repetitions: 1,
  trial: {
    phases: [
      { name: 'read', display: { kind: 'blank' }, awaitsResponse: true },
      { name: 'question', display: { kind: 'text', text: '{item.question}', textHe: '{item.questionHe}', size: 24 }, awaitsResponse: true, startsClock: true },
    ],
    // The question first: the first step is the scored answer; the reading times are stored with it.
    response: [
      { phase: 'question', kind: 'choice', options: [{ value: 'yes', label: 'Yes', labelHe: 'כן', key: 'f' }, { value: 'no', label: 'No', labelHe: 'לא', key: 'j' }] },
      { phase: 'read', kind: 'reading', text: '{item.text}', critical: '{item.critical}' },
    ],
    correct: { kind: 'matchesFactor', factor: 'item.answer' },
    itiMs: 600,
  },
  store: ['item.condition'],
  dashboard: {
    charts: [
      { kind: 'bar', title: 'Reading time at the critical word (ms)', groupBy: 'item.condition', measure: 'mean', of: 'reading_critical_ms' },
      { kind: 'bar', title: 'Comprehension', groupBy: 'item.condition', measure: 'accuracy' },
    ],
  },
};

/**
 * The Wisconsin Card Sorting Test, in Nelson's modified form: sort each card onto one of four
 * key cards — by colour, shape or number, the rule never said. "Right"/"Wrong" is the only
 * clue, and after six right in a row the rule silently changes. Every card matches a
 * different key card on each dimension, so each sort shows which rule was followed, and a
 * wrong sort that follows the OLD rule is a perseverative error — the measure. (Six in a row
 * rather than the clinical ten, to fit a class.)
 */
export const CARD_SORTING: ExperimentDefinition = {
  version: 1,
  slug: 'exampleCardSorting',
  title: 'Wisconsin Card Sorting',
  titleHe: 'מיון קלפים של ויסקונסין',
  category: 'REASONING',
  instructions: {
    en: 'Match each card to one of the four cards below. You will not be told the rule — only whether each match is right or wrong. The rule may change; when it does, find the new one.',
    he: 'התאימו כל קלף לאחד מארבעת הקלפים למטה. לא נגיד לכם מה הכלל — רק אם כל התאמה נכונה או לא. הכלל עשוי להשתנות; כשזה קורה, מצאו את הכלל החדש.',
  },
  pools: {
    cards: [
      { color: 'red', shape: 'star', number: 3, icons: '★★★', hex: '#ef4444', byColor: 'k1', byShape: 'k2', byNumber: 'k3' },
      { color: 'red', shape: 'star', number: 4, icons: '★★★★', hex: '#ef4444', byColor: 'k1', byShape: 'k2', byNumber: 'k4' },
      { color: 'red', shape: 'cross', number: 2, icons: '✚✚', hex: '#ef4444', byColor: 'k1', byShape: 'k3', byNumber: 'k2' },
      { color: 'red', shape: 'cross', number: 4, icons: '✚✚✚✚', hex: '#ef4444', byColor: 'k1', byShape: 'k3', byNumber: 'k4' },
      { color: 'red', shape: 'circle', number: 2, icons: '●●', hex: '#ef4444', byColor: 'k1', byShape: 'k4', byNumber: 'k2' },
      { color: 'red', shape: 'circle', number: 3, icons: '●●●', hex: '#ef4444', byColor: 'k1', byShape: 'k4', byNumber: 'k3' },
      { color: 'green', shape: 'triangle', number: 3, icons: '▲▲▲', hex: '#22c55e', byColor: 'k2', byShape: 'k1', byNumber: 'k3' },
      { color: 'green', shape: 'triangle', number: 4, icons: '▲▲▲▲', hex: '#22c55e', byColor: 'k2', byShape: 'k1', byNumber: 'k4' },
      { color: 'green', shape: 'cross', number: 1, icons: '✚', hex: '#22c55e', byColor: 'k2', byShape: 'k3', byNumber: 'k1' },
      { color: 'green', shape: 'cross', number: 4, icons: '✚✚✚✚', hex: '#22c55e', byColor: 'k2', byShape: 'k3', byNumber: 'k4' },
      { color: 'green', shape: 'circle', number: 1, icons: '●', hex: '#22c55e', byColor: 'k2', byShape: 'k4', byNumber: 'k1' },
      { color: 'green', shape: 'circle', number: 3, icons: '●●●', hex: '#22c55e', byColor: 'k2', byShape: 'k4', byNumber: 'k3' },
      { color: 'yellow', shape: 'triangle', number: 2, icons: '▲▲', hex: '#eab308', byColor: 'k3', byShape: 'k1', byNumber: 'k2' },
      { color: 'yellow', shape: 'triangle', number: 4, icons: '▲▲▲▲', hex: '#eab308', byColor: 'k3', byShape: 'k1', byNumber: 'k4' },
      { color: 'yellow', shape: 'star', number: 1, icons: '★', hex: '#eab308', byColor: 'k3', byShape: 'k2', byNumber: 'k1' },
      { color: 'yellow', shape: 'star', number: 4, icons: '★★★★', hex: '#eab308', byColor: 'k3', byShape: 'k2', byNumber: 'k4' },
      { color: 'yellow', shape: 'circle', number: 1, icons: '●', hex: '#eab308', byColor: 'k3', byShape: 'k4', byNumber: 'k1' },
      { color: 'yellow', shape: 'circle', number: 2, icons: '●●', hex: '#eab308', byColor: 'k3', byShape: 'k4', byNumber: 'k2' },
      { color: 'blue', shape: 'triangle', number: 2, icons: '▲▲', hex: '#3b82f6', byColor: 'k4', byShape: 'k1', byNumber: 'k2' },
      { color: 'blue', shape: 'triangle', number: 3, icons: '▲▲▲', hex: '#3b82f6', byColor: 'k4', byShape: 'k1', byNumber: 'k3' },
      { color: 'blue', shape: 'star', number: 1, icons: '★', hex: '#3b82f6', byColor: 'k4', byShape: 'k2', byNumber: 'k1' },
      { color: 'blue', shape: 'star', number: 3, icons: '★★★', hex: '#3b82f6', byColor: 'k4', byShape: 'k2', byNumber: 'k3' },
      { color: 'blue', shape: 'cross', number: 1, icons: '✚', hex: '#3b82f6', byColor: 'k4', byShape: 'k3', byNumber: 'k1' },
      { color: 'blue', shape: 'cross', number: 2, icons: '✚✚', hex: '#3b82f6', byColor: 'k4', byShape: 'k3', byNumber: 'k2' },
    ],
  },
  factors: [
    { name: 'card', from: 'cards' },
    { name: 'rule', levels: ['color', 'shape', 'number'], switchAfter: 6 },
  ],
  repetitions: 2,
  trial: {
    phases: [
      {
        name: 'sort',
        display: { kind: 'frame', color: '#9ca3af', content: { kind: 'text', text: '{card.icons}', color: '{card.hex}', size: 44 } },
        awaitsResponse: true,
        startsClock: true,
      },
    ],
    response: {
      kind: 'choice',
      options: [
        { value: 'k1', label: '1', display: { kind: 'text', text: '▲', color: '#ef4444', size: 28 } },
        { value: 'k2', label: '2', display: { kind: 'text', text: '★★', color: '#22c55e', size: 28 } },
        { value: 'k3', label: '3', display: { kind: 'text', text: '✚✚✚', color: '#eab308', size: 28 } },
        { value: 'k4', label: '4', display: { kind: 'text', text: '●●●●', color: '#3b82f6', size: 28 } },
      ],
    },
    correct: {
      by: 'rule',
      sets: {
        color: { kind: 'matchesFactor', factor: 'card.byColor' },
        shape: { kind: 'matchesFactor', factor: 'card.byShape' },
        number: { kind: 'matchesFactor', factor: 'card.byNumber' },
      },
    },
    feedback: {
      durationMs: 700,
      inMain: true,
      correct: { en: 'Right', he: 'נכון' },
      incorrect: { en: 'Wrong', he: 'לא נכון' },
    },
    itiMs: 400,
  },
  store: ['rule', 'card.color', 'card.shape', 'card.number'],
  dashboard: {
    charts: [
      { kind: 'bar', title: 'Accuracy under each rule', groupBy: 'rule', measure: 'accuracy' },
      { kind: 'bar', title: 'Errors that followed the old rule (perseverative)', groupBy: 'perseverative', measure: 'count', filter: { is_correct: false } },
    ],
  },
};

export const PARADIGM_EXAMPLES: ExperimentDefinition[] = [
  TASK_SWITCHING, N_BACK, REVERSAL_LEARNING, IOWA_GAMBLING, MOTION_THRESHOLD,
  CORSI, AUDITORY_ODDBALL, GABOR_ORIENTATION, SPATIAL_MEMORY, STOP_SIGNAL, MOUSE_TRACKING,
  TOWER_OF_HANOI, TOWER_OF_LONDON, SELF_PACED_READING, CARD_SORTING,
];
