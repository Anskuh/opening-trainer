// Spaced repetition with FSRS-5 (the scheduler Anki uses), default weights.
// A card is one move you have to find:
//   { s, d, state, due, ivl, reps, lapses, created, last }
//   s = stability in days (the interval at which you would still recall it with 90 % probability)
//   d = difficulty 1..10, ivl = scheduled interval in days (0 while learning)
//   state: 'learning' | 'review' | 'relearning'. Unseen positions have no card ("new").

export const AGAIN = 0;
export const HARD = 1;
export const GOOD = 2;
export const EASY = 3;
export const GRADE_NAMES = ['Again', 'Hard', 'Good', 'Easy'];

const MIN = 60 * 1000;
export const DAY = 24 * 60 * MIN;

export const DEFAULT_SRS = {
  retention: 0.88, // target recall: lower means fewer reviews
  maxInterval: 365, // days
  dayStartsAtHour: 4,
};

// FSRS-5 default parameters
const W = [0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192, 1.01925,
  1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621];
const DECAY = -0.5;
const FACTOR = 19 / 81; // so that retrievability(s, s) = 0.9
const RELEARN_MINUTES = 10; // a missed move comes back in the same session

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** Probability of recalling a card with stability s after t days. */
export function retrievability(t, s) {
  return (1 + FACTOR * Math.max(0, t) / s) ** DECAY;
}

function intervalFor(s, retention) {
  return (s / FACTOR) * (retention ** (1 / DECAY) - 1);
}

const initStability = g => W[g];
const initDifficulty = g => clamp(W[4] - Math.exp(W[5] * g) + 1, 1, 10);

function nextDifficulty(d, g) {
  const rating = g + 1; // FSRS ratings are 1..4
  const delta = -W[6] * (rating - 3);
  const damped = d + delta * (10 - d) / 9;
  return clamp(W[7] * initDifficulty(EASY) + (1 - W[7]) * damped, 1, 10);
}

function recallStability(d, s, r, g) {
  const hard = g === HARD ? W[15] : 1;
  const easy = g === EASY ? W[16] : 1;
  return s * (Math.exp(W[8]) * (11 - d) * s ** -W[9] * (Math.exp(W[10] * (1 - r)) - 1) * hard * easy + 1);
}

function forgetStability(d, s, r) {
  return Math.min(s, W[11] * d ** -W[12] * ((s + 1) ** W[13] - 1) * Math.exp(W[14] * (1 - r)));
}

const shortTermStability = (s, g) => s * Math.exp(W[17] * (g + 1 - 3 + W[18]));

function fuzz(days) {
  if (days < 3) return days;
  const f = Math.max(1, Math.round(days * 0.05));
  return days + Math.round((Math.random() * 2 - 1) * f);
}

/** Timestamp of the start of the "study day" containing t (days roll over at dayStartsAtHour). */
export function dayStart(t, cfg = DEFAULT_SRS) {
  const hour = cfg.dayStartsAtHour ?? DEFAULT_SRS.dayStartsAtHour;
  const d = new Date(t - hour * 3600 * 1000);
  d.setHours(0, 0, 0, 0);
  return d.getTime() + hour * 3600 * 1000;
}

export function dayKey(t, cfg = DEFAULT_SRS) {
  const d = new Date(dayStart(t, cfg));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Review cards are due for the whole study day; learning cards are due at their exact time. */
export function isDue(card, now, cfg = DEFAULT_SRS) {
  if (!card) return false;
  if (card.state === 'review') return card.due < dayStart(now, cfg) + DAY;
  return card.due <= now + 20 * MIN; // allow learning ahead a little
}

/**
 * Cards written by the old SM-2 scheduler ({ ivl, ease, step }) get FSRS values. Safe to call on
 * any card, any number of times: a card from a device that still runs the old version is simply
 * converted again. The due date is kept, so nothing jumps around.
 */
export function toFsrs(card) {
  if (!card || card.s != null) return card;
  card.s = card.state === 'review' ? Math.max(1, card.ivl || 1) : 0.5;
  card.d = clamp(5 + (2.5 - (card.ease ?? 2.5)) * (4 / 1.2), 1, 10);
  delete card.ease;
  delete card.step;
  return card;
}

function schedule(c, now, cfg) {
  const retention = cfg.retention ?? DEFAULT_SRS.retention;
  const max = cfg.maxInterval ?? DEFAULT_SRS.maxInterval;
  const days = intervalFor(c.s, retention);
  if (days < 0.5 && c.state !== 'review') {
    // still shaky: again later today
    c.ivl = 0;
    c.due = now + Math.max(RELEARN_MINUTES, Math.round(days * 24 * 60)) * MIN;
    return;
  }
  c.state = 'review';
  c.ivl = Math.min(max, Math.max(1, fuzz(Math.round(days))));
  c.due = dayStart(now, cfg) + c.ivl * DAY;
}

/** Apply a grade to a card (mutates and returns it; creates one for a new move). */
export function grade(card, g, now, cfg = DEFAULT_SRS) {
  if (!card) {
    const c = { s: initStability(g), d: initDifficulty(g), state: 'learning', due: now, ivl: 0, reps: 1, lapses: 0, created: now, last: now };
    if (g === AGAIN) c.due = now + RELEARN_MINUTES * MIN;
    else schedule(c, now, cfg);
    return c;
  }
  const c = toFsrs(card);
  const elapsed = c.last ? (now - c.last) / DAY : 0;
  const r = retrievability(elapsed, c.s);
  c.d = nextDifficulty(c.d, g);
  if (elapsed < 1 && c.last) c.s = shortTermStability(c.s, g);
  else c.s = g === AGAIN ? forgetStability(c.d, c.s, r) : recallStability(c.d, c.s, r, g);
  c.s = Math.max(0.1, c.s);
  c.reps += 1;
  c.last = now;
  if (g === AGAIN) {
    if (c.state === 'review') c.lapses += 1;
    c.state = c.state === 'review' ? 'relearning' : c.state;
    c.ivl = 0;
    c.due = now + RELEARN_MINUTES * MIN;
  } else {
    schedule(c, now, cfg);
  }
  return c;
}

/**
 * Does playing this move now count as a review? Due moves and mistakes always count. A move that is
 * not due counts once a day has passed since you last saw it: FSRS credits it by how likely you were
 * to remember it, so moves you meet often in other lines stop coming due on their own. Seeing the
 * same move several times in one day does not inflate its interval.
 */
export function countsAsReview(card, g, now, cfg = DEFAULT_SRS) {
  if (!card) return true;
  if (g === AGAIN || isDue(card, now, cfg)) return true;
  return !card.last || now - card.last >= DAY;
}

/** new | learning | young | mature (Anki's categories; mature = interval >= 21 days). */
export function cardCategory(card) {
  if (!card) return 'new';
  if (card.state !== 'review') return 'learning';
  return card.ivl >= 21 ? 'mature' : 'young';
}

export function describeInterval(card, now) {
  if (!card) return 'new';
  const ms = card.due - now;
  if (ms <= 0) return 'due';
  if (ms < 60 * MIN) return `${Math.round(ms / MIN)}m`;
  if (ms < DAY) return `${Math.round(ms / (60 * MIN))}h`;
  const d = Math.round(ms / DAY);
  if (d < 31) return `${d}d`;
  if (d < 365) return `${(d / 30).toFixed(1)}mo`;
  return `${(d / 365).toFixed(1)}y`;
}
