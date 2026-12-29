import { h, pct, fmtDuration } from '../util.js';
import { lib, sourceTitle, selectedGameIds } from '../store.js';
import { repertoire, dueKeys, stageProgress, findConflicts } from '../training.js';
import { conflictBanner } from '../conflicts.js';
import { categoryCounts, stackBar, legend, loadingBox, stageBox } from '../components.js';
import { streak, retention, todayCounts, studyTime } from '../analytics.js';
import { trainPanel } from '../train-panel.js';
import { dayStart } from '../srs.js';

function greeting() {
  const hr = new Date().getHours();
  if (hr < 5) return 'Late-night study';
  if (hr < 12) return 'Good morning';
  if (hr < 18) return 'Good afternoon';
  return 'Good evening';
}

export async function render(root) {
  const selected = selectedGameIds();
  root.append(h('div.hero',
    h('div', h('h1', greeting()), h('div.muted', new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })))));

  if (!selected.length) {
    root.append(h('div.panel.onboard',
      h('h2', 'Welcome! Let’s build your repertoire'),
      h('ol',
        h('li', 'Open the ', h('a', { href: '#/library' }, 'Library'), '. Add a Lichess study by pasting its link, or use the courses in your "openings" folder.'),
        h('li', 'Open an opening, choose the side you play and press “Train”.'),
        h('li', 'Come back here and press ', h('b', 'Start'), '. One button does everything: reviews first, then new lines.'),
        h('li', 'Everything else stays in the library for reference – you can study it any time.')),
      h('a.btn.primary.big', { href: '#/library' }, 'Go to the Library')));
    return;
  }

  const loading = loadingBox('Preparing your repertoire…');
  root.append(loading.el);
  const set = await repertoire((i, n) => loading.set(`Reading games ${i}/${n} (first time only)…`));
  loading.el.remove();

  const now = Date.now();
  const dueSet = new Set(dueKeys(set, now));
  const stages = stageProgress(set);
  const st = streak(now);
  const ret = retention(30, now);
  const today = todayCounts(now);

  root.append(conflictBanner(findConflicts(set), () => window.dispatchEvent(new HashChangeEvent('hashchange'))) || '');
  root.append(h('div.grid.home-grid',
    trainPanel(set),
    h('div.panel.action-card.streak',
      h('div.label', 'Streak'),
      h('div.big-num', `${st} day${st === 1 ? '' : 's'}`),
      h('div.muted', `Today: ${today.n} moves${today.n ? ` (${pct(today.ok, today.n)}% correct)` : ''}`),
      h('div.muted', `30-day recall: ${ret.rate === null ? '–' : `${Math.round(ret.rate * 100)}%`}`),
      h('div.muted', `Study time this week: ${fmtDuration(studyTime(dayStart(now) - 6 * 864e5))}`),
      stages.stages.length > 1 && stages.current >= 0
        ? h('div.small.muted', { style: { marginTop: '6px' } }, `Foundation first: stage ${stages.current + 1} (${stages.stages[stages.current].label})`)
        : null,
      stageBox(stages),
      h('a.btn', { href: '#/stats' }, 'All statistics'))));

  // repertoire overview per opening
  const bySource = new Map();
  for (const [key, pos] of set.positions) {
    const src = lib.games.get(pos.gid)?.chapter.source;
    if (!src) continue;
    if (!bySource.has(src)) bySource.set(src, { keys: [], games: new Set(), colors: new Set() });
    const e = bySource.get(src);
    e.keys.push(key);
    e.games.add(pos.gid);
    e.colors.add(pos.color);
  }
  const rows = [...bySource.entries()].map(([src, e]) => {
    const counts = categoryCounts(e.keys);
    const dueHere = e.keys.filter(k => dueSet.has(k)).length;
    const q = `source=${encodeURIComponent(src.id)}`;
    return h('tr',
      h('td', h('a', { href: `#/library/${encodeURIComponent(src.id)}` }, sourceTitle(src)),
        h('div.small.faint', [...e.colors].map(c => (c === 'w' ? 'as White' : 'as Black')).join(' & '))),
      h('td.num', e.games.size),
      h('td.num', counts.total),
      h('td', { style: { width: '32%' } }, stackBar(counts)),
      h('td.num', `${pct(counts.total - counts.new, counts.total)}%`),
      h('td.num', dueHere ? h('span', { style: { color: 'var(--bad)' } }, dueHere) : '–'),
      h('td.nowrap', { style: { textAlign: 'right' } },
        h('a.btn.small.primary', { href: `#/train/session?${q}`, title: 'A session with only this opening', class: dueHere || counts.new ? '' : 'disabled' }, 'Train'), ' ',
        h('a.btn.small', { href: `#/train/practice?${q}` }, 'Practice')));
  });
  root.append(h('div.panel', { style: { marginTop: '16px' } },
    h('div.row', h('h2', 'Your repertoire'), h('div.spacer'), legend()),
    h('table.rep-table',
      h('thead', h('tr', h('th', 'Opening'), h('th', 'Entries'), h('th', 'Moves'), h('th', 'Progress'), h('th', 'Seen'), h('th', 'Due'), h('th', ''))),
      h('tbody', rows))));
}
