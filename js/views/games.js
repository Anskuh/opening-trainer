// Games: your Lichess games compared with your repertoire.
import { h, clear, fmtDate, toast } from '../util.js';
import { data, save } from '../store.js';
import { repertoire } from '../training.js';
import { storedGames, fetchGames, analyse, lineText, moveLabel } from '../games.js';
import { loadingBox, sideDot } from '../components.js';

const REFRESH_AFTER = 30 * 60 * 1000;
const SPEEDS = [['all', 'All'], ['bullet', 'Bullet'], ['blitz', 'Blitz'], ['rapid', 'Rapid'], ['classical', 'Classical']];
const RANGES = [[100, 'Last 100'], [300, 'Last 300'], [0, 'All stored']];
let speed = 'all';
let range = 300;

const pctText = x => `${Math.round(x * 100)}%`;
const sideName = c => (c === 'w' ? 'White' : 'Black');
const ext = (href, text, title) => h('a.btn.small.ghost', { href, target: '_blank', rel: 'noopener', title }, text);
const gameUrl = (g, ply) => `https://lichess.org/${g.id}/${g.color === 'w' ? 'white' : 'black'}${ply != null ? `#${ply + 1}` : ''}`;
const analysisUrl = (fen, color) => `https://lichess.org/analysis/standard/${fen.replace(/ /g, '_')}?color=${color === 'w' ? 'white' : 'black'}`;

function seg(options, value, onPick) {
  return h('div.seg', options.map(([v, label]) => h(`button${v === value ? '.on' : ''}`, { onclick: () => onPick(v) }, label)));
}

function kpi(label, value, detail) {
  return h('div.kpi', h('div.l', label), h('div.v', value), detail ? h('div.d', detail) : null);
}

/** One line like "after 1.e4 c6 2.d4 d5 → 3.f3", with the key move bold. */
function lineWithMove(sans) {
  const before = sans.slice(0, -1);
  return h('span.game-line', before.length ? h('span.muted', `${lineText(before)} `) : null, h('b', moveLabel(sans)));
}

function verdict(r) {
  switch (r.kind) {
    case 'inbook': return h('span.good-text', 'In your repertoire the whole game');
    case 'end': return h('span.good-text', `Followed your prep to its end (${r.depth} move${r.depth === 1 ? '' : 's'})`);
    case 'gap': return h('span.warn-text', `Opponent left your repertoire: ${moveLabel(r.sans)} – no prep`);
    case 'deviated': return h('span.bad-text', `You played ${moveLabel(r.sans)} – repertoire: ${r.book.map(b => moveLabel([...r.sans.slice(0, -1), b.san])).join(' / ')}`);
    default: return h('span.muted', 'No repertoire for this side');
  }
}

function sideCard(color, s) {
  const bar = (n, cls) => (n ? h(`i.${cls}`, { style: { flex: n }, title: String(n) }) : null);
  return h('div.panel',
    h('h2', sideDot(color), ` As ${sideName(color)}`),
    s.games === 0 ? h('p.muted', 'No games in this selection.')
      : !s.hasRepertoire ? h('p', h('b.bad-text', 'No repertoire for this side yet. '), `${s.games} games · score ${pctText(s.score)}`)
        : [
          h('div.games-bar', bar(s.followed, 'ok'), bar(s.gaps, 'gap'), bar(s.deviated, 'dev'), bar(s.norep, 'none')),
          h('table.stat-table', h('tbody',
            h('tr', h('td', h('i.dot.ok'), 'Followed your prep to its end'), h('td.r.num', s.followed)),
            h('tr', h('td', h('i.dot.gap'), 'Opponent played a move you have no prep for'), h('td.r.num', s.gaps)),
            h('tr', h('td', h('i.dot.dev'), 'You left your repertoire'), h('td.r.num', s.deviated)),
            h('tr', h('td', 'Games · score'), h('td.r.num', `${s.games} · ${pctText(s.score)}`)),
            h('tr', h('td', 'Average moves in your repertoire'), h('td.r.num', s.depth.toFixed(1))))),
        ]);
}

function report(box, record, set) {
  let games = record.games;
  if (speed !== 'all') games = games.filter(g => g.speed === speed);
  if (range) games = games.slice(0, range);
  const a = analyse(games, set);
  const withRep = a.results.filter(x => x.r.kind !== 'norep');
  const stayed = withRep.filter(x => x.r.kind !== 'deviated').length;
  const bigGap = n => n >= Math.max(3, Math.round(games.length * 0.03));

  const studyHref = key => {
    const p = set.positions.get(key);
    return p ? `#/study/${encodeURIComponent(p.gid)}?node=${p.node.id}` : null;
  };
  const drillHref = key => {
    const p = set.positions.get(key);
    return p ? `#/train/practice?game=${encodeURIComponent(p.gid)}&from=${p.node.parent?.id || 0}` : null;
  };

  const top = a.gaps[0];
  const summary = !games.length ? 'No games in this selection.'
    : `In ${pctText(withRep.length ? stayed / withRep.length : 0)} of your games you stayed in your repertoire until the opponent left it or your prep ended.`
      + (top ? ` Biggest gap: as ${sideName(top.color)}${top.sans.length > 1 ? ` after ${lineText(top.sans.slice(0, -1))}` : ''}, the opponent’s ${moveLabel(top.sans)} (${top.count} game${top.count === 1 ? '' : 's'}).` : '');

  clear(box,
    h('p.games-summary', summary),
    h('div.kpis',
      kpi('Games', games.length, `${record.games.length} stored`),
      kpi('Stayed in repertoire', withRep.length ? pctText(stayed / withRep.length) : '–', 'games without a move of your own outside it'),
      kpi('Opponent surprises', a.white.gaps + a.black.gaps, `${a.gaps.length} different moves`),
      kpi('Your deviations', a.white.deviated + a.black.deviated, `${a.deviations.length} different spots`)),
    h('div.cards-2', sideCard('w', a.white), sideCard('b', a.black)),

    h('div.panel',
      h('h2', 'Gaps in your repertoire'),
      h('p.muted.small', 'Opponent moves your repertoire has no answer to – most frequent first. Prepare these (e.g. in a Lichess study, then add it in the Library).'),
      a.gaps.length ? h('table.stat-table.games-table',
        h('thead', h('tr', h('th', ''), h('th', 'Position and the opponent’s move'), h('th.r', 'Games'), h('th.r', 'Your score'), h('th', ''))),
        h('tbody', a.gaps.slice(0, 15).map(e => h('tr',
          h('td', sideDot(e.color)),
          h('td', lineWithMove(e.sans), bigGap(e.count) ? h('span.tag.big-gap', 'big gap') : null),
          h('td.r.num', e.count),
          h('td.r.num', pctText(e.score)),
          h('td.r.nowrap', ext(analysisUrl(e.fen, e.color), 'Analyse ↗', 'Open this position on the Lichess analysis board'),
            ext(gameUrl(e.games[0], e.ply), 'Game ↗', 'Your most recent game with this move'))))))
        : h('p', 'No gaps found – every opponent move in these games was covered until your prep ended. 🎉')),

    h('div.panel',
      h('h2', 'Where you leave your repertoire'),
      h('p.muted.small', 'Positions where your repertoire has a move but you played something else.'),
      a.deviations.length ? h('table.stat-table.games-table',
        h('thead', h('tr', h('th', ''), h('th', 'You played'), h('th', 'Your repertoire'), h('th.r', 'Games'), h('th.r', 'Score'), h('th', ''))),
        h('tbody', a.deviations.slice(0, 15).map(e => {
          const key = e.book[0].key;
          return h('tr',
            h('td', sideDot(e.color)),
            h('td', lineWithMove(e.sans)),
            h('td', h('b.good-text', e.book.map(b => moveLabel([...e.sans.slice(0, -1), b.san])).join(' / '))),
            h('td.r.num', e.count),
            h('td.r.num', pctText(e.score)),
            h('td.r.nowrap',
              studyHref(key) ? h('a.btn.small', { href: studyHref(key), title: 'Open your repertoire at this position' }, 'Study') : null,
              drillHref(key) ? h('a.btn.small', { href: drillHref(key), title: 'Practice your lines from this position' }, 'Drill') : null,
              ext(gameUrl(e.games[0], e.ply), 'Game ↗')));
        })))
        : h('p', 'You never left your repertoire in these games. 🎉')),

    h('div.panel',
      h('h2', 'What you play'),
      h('table.stat-table.games-table',
        h('thead', h('tr', h('th', ''), h('th', 'Opening (Lichess)'), h('th.r', 'Games'), h('th.r', 'Score'), h('th.r', 'Moves in book'), h('th.r', 'Stayed in book'))),
        h('tbody', a.openings.slice(0, 20).map(o => {
          const rep = o.games - (o.kinds.norep || 0);
          return h('tr',
            h('td', sideDot(o.color)),
            h('td', o.name),
            h('td.r.num', o.games),
            h('td.r.num', pctText(o.score)),
            h('td.r.num', rep ? o.depth.toFixed(1) : '–'),
            h('td.r.num', rep ? pctText((rep - (o.kinds.deviated || 0)) / rep) : 'no repertoire'));
        })))),

    h('div.panel',
      h('h2', 'Recent games'),
      h('div.games-list', a.results.slice(0, 30).map(({ game: g, r }) => h('div.game-row',
        h('span.muted.small.num', fmtDate(g.at)),
        sideDot(g.color),
        h(`span.result.${g.score === 1 ? 'win' : g.score === 0 ? 'loss' : 'draw'}`, g.score === 1 ? 'W' : g.score === 0 ? 'L' : '½'),
        h('span.game-opp', `${g.opp}${g.oppRating ? ` (${g.oppRating})` : ''}`, h('span.muted.small', ` · ${g.speed} · ${g.opening?.name || ''}`)),
        h('span.game-verdict', verdict(r)),
        ext(gameUrl(g, r.ply), '↗', 'Open the game on Lichess'))))));
}

export async function render(root) {
  const user = data.settings.lichessUser;
  if (!user) return renderConnect(root);

  const updated = h('span.muted.small');
  const refreshBtn = h('button.btn', { title: 'Download new games from Lichess' }, '⟳ Update');
  root.append(h('div.row', { style: { marginBottom: '12px', flexWrap: 'wrap', gap: '8px' } },
    h('h1', { style: { margin: 0 } }, 'Lichess games'),
    h('span.muted', `@${user}`),
    h('div.spacer'),
    updated, refreshBtn,
    h('button.btn.ghost', { onclick: () => { data.settings.lichessUser = ''; save('settings'); clear(root); render(root); } }, 'Change account')));
  const filters = h('div.row', { style: { gap: '8px', flexWrap: 'wrap', marginBottom: '14px' } });
  const box = h('div');
  root.append(filters, box);

  const loading = loadingBox('Reading your repertoire…');
  box.append(loading.el);
  const set = await repertoire();
  let record = await storedGames(user);

  const draw = () => {
    clear(filters,
      seg(SPEEDS, speed, v => { speed = v; draw(); }),
      seg(RANGES, range, v => { range = v; draw(); }));
    updated.textContent = record ? `updated ${fmtDate(record.fetchedAt)} ${new Date(record.fetchedAt).toTimeString().slice(0, 5)}` : '';
    if (record) report(box, record, set);
  };

  const update = async () => {
    refreshBtn.disabled = true;
    if (!record) loading.set('Downloading your games from Lichess…');
    try {
      record = await fetchGames(user, { onProgress: n => { if (!record?.games.length) loading.set(`Downloading your games from Lichess… ${n}`); } });
      draw();
    } catch (e) {
      if (record) toast(e.message, 'error');
      else clear(box, h('div.panel.error', h('h2', 'Could not load your games'), h('p', e.message),
        h('div.row', h('button.btn.primary', { onclick: update }, 'Try again'),
          h('button.btn', { onclick: () => { data.settings.lichessUser = ''; save('settings'); clear(root); render(root); } }, 'Change account'))));
    } finally {
      refreshBtn.disabled = false;
    }
  };
  refreshBtn.onclick = update;

  if (record) draw();
  if (!record || Date.now() - record.fetchedAt > REFRESH_AFTER) await update();
}

function renderConnect(root) {
  const input = h('input', { type: 'text', placeholder: 'Lichess username', autocomplete: 'off', autocapitalize: 'off', spellcheck: false, style: { flex: 1, minWidth: '180px' } });
  const go = () => {
    const name = input.value.trim().replace(/^https?:\/\/lichess\.org\/@\//, '').replace(/\/.*$/, '');
    if (!/^[A-Za-z0-9_-]{2,30}$/.test(name)) return toast('That doesn’t look like a Lichess username', 'error');
    data.settings.lichessUser = name;
    save('settings');
    clear(root);
    render(root);
  };
  input.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  root.append(h('h1', 'Lichess games'),
    h('div.panel', { style: { maxWidth: '640px' } },
      h('h2', 'Compare your games with your repertoire'),
      h('p', 'Enter your Lichess username. The app downloads your recent games from Lichess and shows what you play, where you leave your repertoire, and which opponent moves you have no preparation for.'),
      h('div.row', { style: { gap: '8px' } }, input, h('button.btn.primary', { onclick: go }, 'Analyse my games')),
      h('p.muted.small', 'Your games are public on Lichess, so no login is needed. They are kept on this device; the username is synced to your other device.')));
  input.focus();
}
