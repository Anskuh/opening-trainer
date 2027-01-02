// Your Lichess games compared with your repertoire: what you play, where you leave your
// preparation, and which opponent moves your repertoire has no answer to.
import { Chess } from '../vendor/chess.js';
import { kvGet, kvSet } from './idb.js';
import { normFen, uciOf, turnOf } from './pgn.js';

const MAX_STORED = 1000;
const FIRST_FETCH = 300;
const SKIP_STATUS = new Set(['aborted', 'noStart', 'unknownFinish', 'cheat']);
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -';

const cacheKey = user => `lichessGames:${user.toLowerCase()}`;

/** Stored games of a user: { games: [...newest first], fetchedAt } (or null). */
export const storedGames = user => kvGet(cacheKey(user));

function compact(g, user) {
  const me = user.toLowerCase();
  const color = g.players?.white?.user?.id === me ? 'w' : g.players?.black?.user?.id === me ? 'b' : null;
  if (!color) return null;
  const opp = g.players[color === 'w' ? 'black' : 'white'];
  const mine = g.players[color === 'w' ? 'white' : 'black'];
  const won = g.winner ? (g.winner === (color === 'w' ? 'white' : 'black') ? 1 : 0) : 0.5;
  return {
    id: g.id, at: g.createdAt, speed: g.speed, rated: !!g.rated, color, score: won, status: g.status,
    opp: opp.user?.name || (opp.aiLevel ? `Stockfish level ${opp.aiLevel}` : 'Anonymous'),
    oppRating: opp.rating || null, rating: mine.rating || null,
    opening: g.opening ? { eco: g.opening.eco, name: g.opening.name } : null,
    moves: g.moves || '',
  };
}

/**
 * Download the user's games from Lichess (only the new ones after the first time) and keep them on
 * this device. onProgress(n) while games arrive. Returns the stored record.
 */
export async function fetchGames(user, { onProgress } = {}) {
  const have = (await storedGames(user)) || { games: [], fetchedAt: 0 };
  const newest = have.games[0]?.at || 0;
  const params = new URLSearchParams({ moves: 'true', opening: 'true', max: String(FIRST_FETCH), perfType: 'ultraBullet,bullet,blitz,rapid,classical,correspondence' });
  if (newest) params.set('since', String(newest + 1));
  let res;
  try {
    res = await fetch(`https://lichess.org/api/games/user/${encodeURIComponent(user)}?${params}`, { headers: { Accept: 'application/x-ndjson' } });
  } catch (e) {
    throw new Error('Could not reach Lichess – are you online?');
  }
  if (res.status === 404) throw new Error(`There is no Lichess account called “${user}”.`);
  if (res.status === 429) throw new Error('Lichess asks to wait a moment (too many requests). Try again in a minute.');
  if (!res.ok) throw new Error(`Lichess answered ${res.status}.`);

  const fresh = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const take = line => {
    if (!line.trim()) return;
    const g = JSON.parse(line);
    if (g.variant !== 'standard' || SKIP_STATUS.has(g.status)) return;
    const c = compact(g, user);
    if (c && c.moves.split(' ').length >= 4) fresh.push(c);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    lines.forEach(take);
    onProgress?.(fresh.length);
  }
  take(buf);
  const ids = new Set(fresh.map(g => g.id));
  const record = { user, games: [...fresh, ...have.games.filter(g => !ids.has(g.id))].slice(0, MAX_STORED), fetchedAt: Date.now() };
  await kvSet(cacheKey(user), record);
  return record;
}

// ------------------------------------------------------------------ comparing with the repertoire

/** What your repertoire knows, per side: your moves and the opponent replies it covers. */
export function bookOf(set) {
  const book = { w: { mine: new Map(), theirs: new Map() }, b: { mine: new Map(), theirs: new Map() } };
  for (const line of set.lines) {
    const side = book[line.color];
    for (const node of line.nodes) {
      const fen = normFen(node.parent.fen);
      const uci = uciOf(node);
      if (turnOf(node.parent.fen) === line.color) {
        if (!side.mine.has(fen)) side.mine.set(fen, new Map());
        if (!side.mine.get(fen).has(uci)) side.mine.get(fen).set(uci, { san: node.san, key: `${fen}|${uci}` });
      } else {
        if (!side.theirs.has(fen)) side.theirs.set(fen, new Set());
        side.theirs.get(fen).add(uci);
      }
    }
  }
  return book;
}

/**
 * Follow one game through the repertoire. Returns
 * { kind: 'norep' | 'deviated' | 'gap' | 'end' | 'inbook', ply, depth, sans, fen, played, book }
 * - deviated: your repertoire has a move here and you played another
 * - gap: the opponent played a move your repertoire has no answer to
 * - end: your prepared line ran out
 * - inbook: the game ended while still in your repertoire
 * - norep: you have no repertoire for this side at all
 */
export function followGame(game, book) {
  const side = book[game.color];
  if (!side.mine.size && !side.theirs.size) return { kind: 'norep', ply: 0, depth: 0, sans: [] };
  const chess = new Chess();
  const sans = game.moves.split(' ');
  let depth = 0;
  for (let i = 0; i < sans.length; i++) {
    const fenFull = chess.fen();
    const fen = normFen(fenFull);
    let mv;
    try {
      mv = chess.move(sans[i]);
    } catch (e) {
      mv = null;
    }
    if (!mv) break;
    const uci = mv.from + mv.to + (mv.promotion || '');
    const path = sans.slice(0, i + 1);
    if (turnOf(fenFull) === game.color) {
      const moves = side.mine.get(fen);
      if (!moves) return { kind: i === 0 ? 'norep' : 'end', ply: i, depth, sans: path.slice(0, -1), fen: fenFull };
      if (moves.has(uci)) {
        depth++;
        continue;
      }
      return { kind: 'deviated', ply: i, depth, sans: path, fen: fenFull, played: mv.san, book: [...moves.values()] };
    }
    const replies = side.theirs.get(fen);
    if (!replies) {
      if (i === 0 && fen === START) return { kind: 'norep', ply: 0, depth: 0, sans: [] };
      return { kind: 'end', ply: i, depth, sans: path.slice(0, -1), fen: fenFull };
    }
    if (!replies.has(uci)) return { kind: 'gap', ply: i, depth, sans: path, fen: fenFull, played: mv.san, after: chess.fen() };
  }
  return { kind: 'inbook', ply: sans.length, depth, sans };
}

/** Line text with move numbers: "1.e4 c6 2.d4 d5". */
export function lineText(sans) {
  return sans.map((s, i) => (i % 2 === 0 ? `${i / 2 + 1}.${s}` : s)).join(' ');
}

/** Move label for the last move of a path: "3.f3" or "6...Nf6". */
export function moveLabel(sans) {
  const i = sans.length - 1;
  return i % 2 === 0 ? `${i / 2 + 1}.${sans[i]}` : `${(i + 1) / 2}...${sans[i]}`;
}

const family = name => (name || 'Unknown opening').split(':')[0].trim();

/** Everything the Games page shows. */
export function analyse(games, set) {
  const book = bookOf(set);
  const results = games.map(g => ({ game: g, r: followGame(g, book) }));
  const bySide = { w: [], b: [] };
  for (const x of results) bySide[x.game.color].push(x);

  const sideSummary = color => {
    const xs = bySide[color];
    const count = k => xs.filter(x => x.r.kind === k).length;
    const withRep = xs.filter(x => x.r.kind !== 'norep');
    return {
      games: xs.length,
      norep: count('norep'),
      deviated: count('deviated'),
      gaps: count('gap'),
      followed: count('end') + count('inbook'),
      depth: withRep.length ? withRep.reduce((s, x) => s + x.r.depth, 0) / withRep.length : 0,
      score: xs.length ? xs.reduce((s, x) => s + x.game.score, 0) / xs.length : 0,
      hasRepertoire: book[color].mine.size > 0 || book[color].theirs.size > 0,
    };
  };

  // opponent moves with no answer in your repertoire, most frequent first
  const gapMap = new Map();
  const devMap = new Map();
  for (const { game, r } of results) {
    if (r.kind === 'gap') {
      const id = `${game.color}|${normFen(r.fen)}|${r.played}`;
      const e = gapMap.get(id) || { color: game.color, sans: r.sans, fen: r.after, ply: r.ply, games: [] };
      e.games.push(game);
      gapMap.set(id, e);
    } else if (r.kind === 'deviated') {
      const id = `${game.color}|${normFen(r.fen)}|${r.played}`;
      const e = devMap.get(id) || { color: game.color, sans: r.sans, fen: r.fen, ply: r.ply, played: r.played, book: r.book, games: [] };
      e.games.push(game);
      devMap.set(id, e);
    }
  }
  const withScore = e => ({ ...e, count: e.games.length, score: e.games.reduce((s, g) => s + g.score, 0) / e.games.length });
  const order = (a, b) => b.count - a.count || a.ply - b.ply;
  const gaps = [...gapMap.values()].map(withScore).sort(order);
  const deviations = [...devMap.values()].map(withScore).sort(order);

  // what you play, by opening family and side
  const openMap = new Map();
  for (const { game, r } of results) {
    const id = `${game.color}|${family(game.opening?.name)}`;
    const e = openMap.get(id) || { color: game.color, name: family(game.opening?.name), games: 0, score: 0, depth: 0, kinds: {} };
    e.games++;
    e.score += game.score;
    e.depth += r.depth;
    e.kinds[r.kind] = (e.kinds[r.kind] || 0) + 1;
    openMap.set(id, e);
  }
  const openings = [...openMap.values()].map(e => ({ ...e, score: e.score / e.games, depth: e.depth / e.games })).sort((a, b) => b.games - a.games);

  return { results, white: sideSummary('w'), black: sideSummary('b'), gaps, deviations, openings };
}
