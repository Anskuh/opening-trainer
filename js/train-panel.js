// The "Train" card on Home and the Train page: pick a length, see what today holds, start.
import { h, clear } from './util.js';
import { data, save } from './store.js';
import { planSession, dueKeys, reviewPlan, newLines } from './training.js';
import { reviewAdvice } from './components.js';

const LENGTHS = [5, 10, 20];
const SCOPE_KEY = 'trainScope';

export function rememberedScope() {
  try {
    return localStorage.getItem(SCOPE_KEY) || '';
  } catch (e) {
    return '';
  }
}

export function rememberScope(id) {
  try { localStorage.setItem(SCOPE_KEY, id); } catch (e) { /* private mode */ }
}

const minutesText = s => (s < 90 ? '1 min' : `${Math.round(s / 60)} min`);

/** Train card for a training set; scope = opening (source id) or '' for everything. */
export function trainPanel(set, scope = '') {
  const el = h('div.panel.action-card.train-panel');
  const draw = () => {
    const minutes = data.settings.sessionMinutes || 10;
    const plan = planSession(set, minutes);
    const due = dueKeys(set).length;
    const fresh = newLines(set, Math.max(1, Math.min(plan.newAllowed, 50))).length;
    const newCount = Math.min(plan.newAllowed, fresh);
    const src = scope ? `&source=${encodeURIComponent(scope)}` : '';

    let summary;
    if (plan.backlogSessions) {
      summary = [h('b', `Catching up: ${due} moves are due.`),
        ` That’s about ${plan.backlogSessions} sessions of ${minutes} minutes. New lines start again once you’re through – this way the pile shrinks instead of growing.`];
    } else if (due && newCount) {
      summary = [h('b', `${due} move${due === 1 ? '' : 's'} to review`), ` (about ${minutesText(plan.reviewSeconds)}), then up to ${newCount} new line${newCount === 1 ? '' : 's'}.`];
    } else if (due) {
      summary = [h('b', `${due} move${due === 1 ? '' : 's'} to review`), ` (about ${minutesText(plan.reviewSeconds)}).`];
    } else if (newCount) {
      summary = [h('b', 'Nothing due.'), ` Up to ${newCount} new line${newCount === 1 ? '' : 's'} – you find the moves yourself.`];
    } else {
      summary = [h('b', 'All done for today. '), reviewAdvice(reviewPlan(set))];
    }
    const canStart = due || newCount;
    clear(el,
      h('div.label', 'Train'),
      h('div.seg.length-seg', LENGTHS.map(m => h(`button${m === minutes ? '.on' : ''}`, {
        onclick: () => {
          data.settings.sessionMinutes = m;
          save('settings');
          draw();
        },
      }, `${m} min`))),
      h('p', summary),
      h('p.small.faint', 'Reviews first, most urgent first. Missed lines and new lines are played once more at the end.'),
      canStart
        ? h('a.btn.primary.big', { href: `#/train/session?minutes=${minutes}${src}` }, `▶ Start ${minutes}-minute session`)
        : h('div.row',
          newLines(set, 1).length ? h('a.btn.big', { href: `#/train/session?extra=1${src}` }, 'Learn more anyway') : null,
          h('a.btn.big', { href: `#/train/practice?${src.slice(1)}` }, 'Practice')));
  };
  draw();
  return el;
}
