import { h, clear, sleep, shuffle, pct, fmtDuration } from '../util.js';
import { data, lib, save, saveNow, gameTitle, chapterTitle, sourceTitle, isModelGame, gameColor } from '../store.js';
import {
  repertoire, buildTrainingSet, newLines, recordNewLine, cardRef, filterSet, trainedSources, reviewPlan,
  findConflicts, planSession, isLateSlip,
} from '../training.js';
import { conflictBanner } from '../conflicts.js';
import { createBoard, nodeShapes } from '../board.js';
import { normFen, moveNumber, nagText, isBadMove, NAG_NAMES, MOVE_NAGS } from '../pgn.js';
import { grade as srsGrade, countsAsReview, AGAIN, HARD, GOOD, EASY, GRADE_NAMES } from '../srs.js';
import { logReview } from '../analytics.js';
import { sound } from '../sound.js';
import { loadingBox, reviewAdvice } from '../components.js';
import { trainPanel, rememberedScope, rememberScope } from '../train-panel.js';
import { pauseSync } from '../sync.js';

const SLOW_SECONDS = 20; // a correct move slower than this counts as Hard
const DEMO_STEP = 900; // ms per move when a chunk of a new line is shown
const WRONG_PAUSE = 1100; // ms the right move is shown after a miss before the line goes on
const KIND_LABELS = { review: 'Review', new: 'New line', retry: 'Once more', practice: 'Practice' };

export async function render(root, { parts, query }) {
  const mode = parts[0];
  if (!mode) return renderStart(root);
  // the old Learn / Review links all start the one session now
  return runSession(root, mode === 'practice' ? 'practice' : 'session', query);
}

// ================================================================== start screen

async function renderStart(root) {
  const loading = loadingBox('Preparing your repertoire…');
  root.append(h('h1', 'Train'), loading.el);
  const fullSet = await repertoire((i, n) => loading.set(`Reading games ${i}/${n}…`));
  loading.el.remove();

  const sources = trainedSources();
  let scope = rememberedScope();
  if (scope && !sources.some(s => s.id === scope)) scope = '';

  const chips = h('div.scope-chips');
  const body = h('div');
  root.append(conflictBanner(findConflicts(fullSet), () => window.dispatchEvent(new HashChangeEvent('hashchange'))) || '');
  root.append(h('div.row', { style: { marginBottom: '14px' } }, h('span.muted', 'Opening:'), chips), body);

  const draw = () => {
    const set = filterSet(fullSet, scope);
    const src = scope ? `&source=${encodeURIComponent(scope)}` : '';
    const weak = [...set.positions.keys()].filter(k => isWeak(data.cards[k])).length;
    const chip = (id, label) => h(`button${scope === id ? '.on' : ''}`, {
      onclick: () => {
        scope = id;
        rememberScope(id);
        draw();
      },
    }, label);
    clear(chips, chip('', 'All openings'), sources.map(s => chip(s.id, sourceTitle(s))));
    clear(body, h('div.grid.train-start',
      trainPanel(set, scope),
      h('div.panel.action-card',
        h('h2', 'Practice'),
        h('p.muted', 'Drill random lines without changing your schedule – good before a tournament. You can also practise a single chapter, game or position from the Library and Study.'),
        h('div.row',
          h('a.btn', { href: `#/train/practice?${src.slice(1)}`, class: set.lines.length ? '' : 'disabled' }, 'Random lines'),
          h('a.btn', { href: `#/train/practice?weak=1${src}`, title: 'Moves you got wrong before', class: weak ? '' : 'disabled' }, `Weak moves (${weak})`)))));
  };
  draw();
}

const isWeak = c => c && (c.lapses > 0 || (c.d ?? 5) >= 7);

// ================================================================== practice scopes

async function scopeSet(query, onProgress) {
  if (query.get('game')) {
    const gid = query.get('game');
    const set = await buildTrainingSet([gid], { onProgress, color: gameColor(gid) });
    const from = query.get('from');
    if (from && +from > 0) {
      const lines = set.lines.filter(l => l.nodes.some(n => n.id === +from));
      for (const l of lines) l.startIdx = l.nodes.findIndex(n => n.id === +from) + 1;
      set.lines = lines;
    }
    return { set, label: gameTitle(lib.games.get(gid).headers) };
  }
  if (query.get('chapter')) {
    const ch = [...lib.sources.flatMap(s => s.chapters)].find(c => c.id === query.get('chapter'));
    if (!ch) return { set: { lines: [], positions: new Map() }, label: 'Unknown chapter' };
    const sel = ch.gameIds.filter(g => data.selection[g]);
    const gids = sel.length ? sel : ch.gameIds.filter(g => !isModelGame(lib.games.get(g).headers));
    return { set: await buildTrainingSet(gids, { onProgress }), label: chapterTitle(ch) };
  }
  const src = query.get('source') && lib.sources.find(s => s.id === query.get('source'));
  if (query.get('weak')) {
    const set = filterSet(await repertoire(onProgress), src?.id);
    const weakKeys = new Set([...set.positions.keys()].filter(k => isWeak(data.cards[k])));
    const lines = set.lines.filter(l => l.user.some(u => weakKeys.has(u.key)));
    return { set: { ...set, lines }, label: src ? `Weak moves · ${sourceTitle(src)}` : 'Weak moves' };
  }
  if (query.get('source')) {
    if (!src) return { set: { lines: [], positions: new Map() }, label: 'Unknown opening' };
    const all = src.chapters.flatMap(c => c.gameIds);
    const sel = all.filter(g => data.selection[g]);
    return { set: await buildTrainingSet(sel.length ? sel : all.filter(g => !isModelGame(lib.games.get(g).headers)), { onProgress }), label: sourceTitle(src) };
  }
  return { set: await repertoire(onProgress), label: 'Whole repertoire' };
}

// ================================================================== session

/**
 * One training session. 'session': due reviews first (most urgent first, similar lines as a tree),
 * then new lines if there is time, then every missed line and every new line once more, until the
 * time is up. 'practice': random lines of a scope, nothing is scheduled.
 */
async function runSession(root, mode, query) {
  const practice = mode === 'practice';
  const loading = loadingBox('Preparing lines…');
  root.append(loading.el);
  const progress = (i, n) => loading.set(`Reading games ${i}/${n}…`);
  const scopeSrc = query.get('source') && lib.sources.find(s => s.id === query.get('source'));
  const { set, label } = practice
    ? await scopeSet(query, progress)
    : { set: filterSet(await repertoire(progress), scopeSrc?.id), label: scopeSrc ? sourceTitle(scopeSrc) : 'Your repertoire' };
  loading.el.remove();

  const settings = data.settings;
  const minutes = +query.get('minutes') || settings.sessionMinutes || 10;
  const budget = minutes * 60 * 1000;
  const plan = practice ? null : planSession(set, minutes);
  const reviewQ = practice ? [] : plan.reviews.slice();
  // "Learn more anyway" (extra=1) adds new lines beyond the daily limit when nothing is due
  let newBudget = practice ? 0 : (query.get('extra') && !reviewQ.length ? settings.newLinesPerDay : plan.newAllowed);
  const skippedNew = new Set();
  const retryQ = [];
  let practiceQ = [];
  const stats = { start: Date.now(), lines: 0, moves: 0, correct: 0, mistakes: 0, graded: {}, newLines: 0, retried: 0, fixed: 0 };

  const peekNew = () => (newBudget > 0 ? newLines(set, skippedNew.size + 1).find(l => !skippedNew.has(l.id)) : null);
  if (practice ? !set.lines.length : (!reviewQ.length && !peekNew())) {
    root.append(h('div.panel', h('h2', practice ? 'Practice' : 'All done'),
      h('p', practice ? 'No lines found for this selection.'
        : plan.newAllowed === 0 && newLines(set, 1).length
          ? 'Nothing is due, and today’s new lines are done. 🎉'
          : 'Nothing is due and there are no new lines – select more in the Library. 🎉'),
      h('div.row',
        !practice && newLines(set, 1).length ? h('a.btn', { href: `#/train/session?extra=1${scopeSrc ? `&source=${encodeURIComponent(scopeSrc.id)}` : ''}` }, 'Learn more anyway') : null,
        h('a.btn', { href: '#/train/practice' }, 'Practice instead'),
        h('a.btn', { href: '#/' }, 'Home'))));
    return;
  }

  /** The next line to play, or null when the session is over. */
  function nextItem() {
    const timeUp = !practice && Date.now() - stats.start >= budget;
    if (practice) {
      if (!practiceQ.length) practiceQ = shuffle(set.lines.slice());
      return { line: practiceQ.shift(), kind: 'practice' };
    }
    if (!timeUp) {
      if (reviewQ.length) return { line: reviewQ.shift(), kind: 'review' };
      const fresh = peekNew();
      if (fresh) return { line: fresh, kind: 'new' };
      newBudget = 0;
    }
    if (retryQ.length) return { ...retryQ.shift(), kind: 'retry' };
    return null;
  }

  // ---------------------------------------------------------------- layout
  const boardBox = h('div.board-box');
  const progressBar = h('div');
  const kindText = h('span.mode');
  const statusText = h('span.muted.small.num');
  const feedback = h('div.feedback');
  const lineMoves = h('div.line-moves');
  const coach = h('div.coach');
  const hintBtn = h('button.btn', { title: 'Highlight the piece to move (H)' }, 'Hint');
  const answerBtn = h('button.btn', { title: 'Show the move (S)' }, 'Show move');
  const misclickBtn = h('button.btn.ghost', { hidden: true, title: 'That was a misclick – undo the mistake (U)' }, '↶ Misclick');
  const nextBtn = h('button.btn.primary', { hidden: true, title: 'Space / Enter' }, 'Next ▶');
  const againBtn = h('button.btn', { hidden: true, title: 'Show these moves again (R)' }, '↻ Show again');
  const skipBtn = h('button.btn.ghost', { title: 'Skip this line' }, 'Skip line');
  const studyLink = h('a.btn.ghost', { title: 'Open this line in Study' }, 'Open in Study');

  root.append(h('div.board-layout',
    h('div.board-col', boardBox),
    h('div.side-col',
      h('div.drill-status', kindText, h('span.muted', label), h('div.spacer'), statusText),
      h('div.progress', progressBar),
      feedback,
      h('div.row', hintBtn, answerBtn, misclickBtn, againBtn, nextBtn, h('div.spacer'), studyLink, skipBtn,
        h('button.btn.ghost', { onclick: () => finish() }, 'Stop')),
      lineMoves,
      coach)));

  let onUserMove = null;
  let abortAsk = null; // resolves a pending askMove with null (skip / stop)
  let cancelled = false;
  const board = createBoard(boardBox, { onMove: mv => onUserMove?.(mv) });

  const setFeedback = (kind, title, text) => {
    clear(feedback, h('div.title', title), text ? h('div', text) : null);
    feedback.className = `feedback ${kind || ''}`;
  };

  const coachItem = (node, who, extra = []) => {
    if (!settings.showCommentsInDrill && !extra.length) return;
    const parts = [];
    if (node.pre) parts.push(node.pre);
    if (node.comment) parts.push(node.comment);
    const posNags = node.nags.filter(n => !MOVE_NAGS.has(n) && NAG_NAMES[n]).map(n => NAG_NAMES[n]);
    if (!parts.length && !posNags.length && !extra.length) return;
    coach.append(h('div.coach-item',
      h('div.who', who, ' ', h('span.mvtxt', `${moveNumber(node, true)} ${node.san}${nagText(node, true)}`),
        posNags.length ? h('span.faint', ` (${posNags.join(', ')})`) : null),
      parts.length ? h('div', parts.join(' ')) : null, extra));
    coach.scrollTop = coach.scrollHeight;
  };

  const noteItem = fen => {
    if (!settings.showNotesInDrill) return;
    const note = data.notes[normFen(fen)];
    if (!note) return;
    coach.append(h('div.coach-item.note', h('div.who', '✎ Your note'), h('div', { style: { whiteSpace: 'pre-wrap' } }, note.text)));
    coach.scrollTop = coach.scrollHeight;
  };

  const drawLineMoves = (line, idx, missed) => {
    const start = line.startIdx || 0;
    const items = [];
    line.nodes.forEach((n, i) => {
      if (i > idx) return;
      const num = i === 0 || n.ply % 2 === 1 || i === start ? `${moveNumber(n, true)} ` : '';
      const cls = i === idx ? '.cur' : missed.has(i) ? '.miss' : '.done';
      items.push(h(`span${cls}`, `${num}${i === idx ? '?' : n.san}`), ' ');
    });
    if (idx < line.nodes.length - 1) items.push(h('span.faint', '…'));
    clear(lineMoves, items);
  };

  let currentKind = '';
  const updateStatus = () => {
    kindText.textContent = KIND_LABELS[currentKind] || '';
    if (practice) {
      progressBar.style.width = '0%';
      statusText.textContent = `${stats.lines} lines · ${stats.correct}/${stats.moves} correct`;
      return;
    }
    const elapsed = Date.now() - stats.start;
    progressBar.style.width = `${Math.min(100, pct(elapsed, budget))}%`;
    const left = Math.max(0, budget - elapsed);
    statusText.textContent = left > 0
      ? `${Math.ceil(left / 60000)} min left · ${reviewQ.length} review line${reviewQ.length === 1 ? '' : 's'} waiting`
      : `time’s up – finishing ${retryQ.length ? `${retryQ.length} line${retryQ.length === 1 ? '' : 's'} to repeat` : 'this line'}`;
  };
  const statusTimer = setInterval(updateStatus, 5000);

  // ---------------------------------------------------------------- grading
  /**
   * Grades one of your moves. Returns { regrade(g) } to grade it differently afterwards (a forgiven
   * late slip that turns out to be the second miss of the line counts fully after all).
   */
  function gradeMove(key, node, line, g, ms) {
    const now = Date.now();
    const cfg = settings.srs;
    const before = data.cards[key];
    const snapshot = before ? { ...before } : null;
    const ref = () => cardRef(set.positions.get(key) || { gid: line.gid, node, color: line.color });
    let changed = false;
    if (!practice) {
      if (!before) {
        data.cards[key] = { ...srsGrade(null, g, now, cfg), ...ref() };
        changed = true;
      } else if (countsAsReview(before, g, now, cfg)) {
        srsGrade(before, g, now, cfg);
        changed = true;
      }
    }
    if (changed || practice || g === AGAIN) {
      logReview({ t: now, key, grade: g, ms, mode: practice ? 'practice' : snapshot ? 'review' : 'learn', ply: node.ply, prevIvl: snapshot?.ivl ?? 0, prevState: snapshot?.state ?? 'new' });
      stats.graded[g] = (stats.graded[g] || 0) + 1;
    }
    save('cards');
    return {
      regrade(g2) {
        if (!changed) return;
        const card = srsGrade(snapshot ? { ...snapshot } : null, g2, now, cfg);
        data.cards[key] = snapshot ? card : { ...card, ...ref() };
      },
    };
  }

  // ---------------------------------------------------------------- asking one move
  /**
   * Waits for your move. A wrong move doesn't stop the line: the right move is shown with an arrow
   * and played for you a moment later (graded Again), so you keep going through the variation.
   * isNew: never seen before (guess first).
   */
  function askMove(line, idx, { isNew }) {
    const node = line.nodes[idx];
    const prev = node.parent;
    return new Promise(resolve => {
      let settled = false;
      const done = res => {
        if (settled) return;
        settled = true;
        onUserMove = null;
        resolve(res);
      };
      abortAsk = () => done(null);
      let hint = 0; // hints you asked for (1 = piece, 2 = move)
      const t0 = performance.now();
      const hintShapes = level => (level >= 2 ? [{ orig: node.from, dest: node.to, brush: 'green' }]
        : level === 1 ? [{ orig: node.from, brush: 'green' }] : []);
      board.set(prev.fen, { movable: line.color, lastMove: prev.from ? [prev.from, prev.to] : undefined, promotionHint: node.promotion });
      const showHint = level => {
        hint = Math.max(hint, level);
        board.setShapes(hintShapes(hint));
      };
      hintBtn.onclick = () => showHint(1);
      answerBtn.onclick = () => showHint(2);
      hintBtn.disabled = answerBtn.disabled = false;

      onUserMove = mv => {
        lastActivity = Date.now();
        if (mv.from === node.from && mv.to === node.to) {
          hintBtn.disabled = answerBtn.disabled = true;
          board.set(node.fen, { lastMove: [node.from, node.to], shapes: nodeShapes(node) });
          sound.move(node.san);
          const ms = performance.now() - t0;
          let g;
          if (hint >= 2) g = AGAIN;
          else if (isNew) g = hint === 1 ? GOOD : EASY; // found it yourself: you knew it
          else g = hint === 1 || ms > SLOW_SECONDS * 1000 ? HARD : GOOD;
          done({ g, ms, hint });
          return;
        }
        board.reset();
        // another move of your repertoire for this position (the books disagree): no penalty
        if (set.positions.has(`${normFen(prev.fen)}|${mv.from}${mv.to}${mv.promotion || ''}`)) {
          setFeedback('info', `${mv.san} is also in your repertoire here`,
            'Your repertoire has two moves in this position. Play this line’s move now – and pick one for good via “Choose my moves” on Train.');
          return;
        }
        // another move from the book at this position?
        const sibling = prev.children.find(c => c.from === mv.from && c.to === mv.to);
        if (sibling && !isBadMove(sibling)) {
          setFeedback('info', `${mv.san} is a playable alternative in the book`, 'But your repertoire move here is different – try again.');
          if (sibling.comment) coachItem(sibling, 'Book on the alternative:');
          return;
        }
        // a miss: show the right move, play it for you, carry on with the line
        stats.mistakes++;
        sound.bad();
        board.flash('bad');
        hintBtn.disabled = answerBtn.disabled = true;
        onUserMove = () => board.reset(); // no more tries on this move
        const why = sibling ? sibling.nags.filter(n => NAG_NAMES[n]).map(n => NAG_NAMES[n]).join(', ') : '';
        board.setShapes(hintShapes(2));
        let misclick = false;
        misclickBtn.hidden = false;
        misclickBtn.onclick = () => {
          misclick = true;
          misclickBtn.hidden = true;
          stats.mistakes--;
          setFeedback('', 'Misclick – no problem', `${node.san} counts as known.`);
        };
        setFeedback('bad', `Not ${mv.san}${sibling ? nagText(sibling, true) : ''} – it’s ${node.san}`,
          sibling && (why || sibling.comment) ? [why, sibling.comment].filter(Boolean).join(' – ') : '');
        if (sibling?.comment) coachItem(sibling, `Book on ${mv.san}:`);
        setTimeout(() => {
          if (settled) return;
          board.set(node.fen, { lastMove: [node.from, node.to], shapes: [{ orig: node.from, dest: node.to, brush: 'green' }] });
          sound.move(node.san);
          const ms = performance.now() - t0;
          done(misclick ? { g: isNew ? EASY : GOOD, ms, hint } : { g: AGAIN, ms, hint, wrong: `${mv.san}` });
        }, WRONG_PAUSE);
      };
    });
  }

  // ---------------------------------------------------------------- playing a line
  async function playLine(line, kind) {
    const start = line.startIdx || 0;
    const missed = new Set();
    const first = line.nodes[start];
    if (line.continuation) {
      const at = first.parent;
      coach.append(h('div.coach-item.branch', h('div.who', '↩ Back to an earlier position'),
        h('div', `After ${moveNumber(at, true)} ${at.san} the opponent now plays something else.`)));
      coach.scrollTop = coach.scrollHeight;
    } else {
      coach.replaceChildren();
    }
    board.setOrientation(line.color);
    board.set(first.parent.fen, { lastMove: first.parent.from ? [first.parent.from, first.parent.to] : undefined });
    const userIdx = new Map(line.user.map(u => [u.idx, u.key]));
    let asked = 0;
    let afterMiss = false;
    const pendingComments = []; // the opponent's comments are shown after your reply (they can give it away)
    const forgiven = []; // late single slips graded Hard – if a second miss follows, they count fully
    const meta = lib.games.get(line.gid);
    studyLink.href = `#/study/${encodeURIComponent(line.gid)}?node=${line.nodes[line.nodes.length - 1].id}`;
    studyLink.title = `Open in Study: ${gameTitle(meta.headers)}`;
    const where = `${gameTitle(meta.headers)} · ${chapterTitle(meta.chapter)}`;

    if (kind === 'new') setFeedback('info', 'New line – watch a few moves, then play them', where);
    else if (kind === 'retry') setFeedback('info', 'Once more, to make it stick', where);
    else if (line.continuation) setFeedback('info', `↩ Back to move ${moveNumber(first.parent, true)} ${first.parent.san}`, `Branch ${line.part} of ${line.parts} – watch the opponent’s new move.`);
    else setFeedback('', 'Your move', where);

    // ---- learning in chunks: show a few of your new moves (with the replies), then you play them back
    const chunkSize = Math.max(1, settings.learnChunk || 4);
    let demoUntil = -1; // last index of the chunk you're playing back
    const shown = new Set(); // comments already shown in the demo
    const chunkEnd = from => {
      let count = 0;
      let end = from;
      for (const u of line.user) {
        if (u.idx < from) continue;
        if (!data.cards[u.key]) count++;
        end = u.idx;
        if (count >= chunkSize) break;
      }
      return end;
    };
    const demo = async (from, to) => {
      const base = line.nodes[from].parent;
      const yours = line.user.filter(u => u.idx >= from && u.idx <= to).length;
      hintBtn.disabled = answerBtn.disabled = true;
      misclickBtn.hidden = true;
      for (;;) {
        setFeedback('info', `Watch – ${yours} move${yours === 1 ? '' : 's'} to remember`,
          `${moveNumber(line.nodes[from], true)} … ${moveNumber(line.nodes[to], true)} ${line.nodes[to].san}. Then you play them yourself.`);
        board.set(base.fen, { lastMove: base.from ? [base.from, base.to] : undefined });
        await sleep(500);
        for (let j = from; j <= to; j++) {
          if (cancelled) return false;
          const n = line.nodes[j];
          const mine = userIdx.has(j);
          if (mine) {
            board.setShapes([{ orig: n.from, dest: n.to, brush: 'green' }]);
            await sleep(DEMO_STEP);
            if (cancelled) return false;
          }
          board.set(n.fen, { lastMove: [n.from, n.to], shapes: mine ? [{ orig: n.from, dest: n.to, brush: 'green' }] : [] });
          sound.move(n.san);
          drawLineMoves(line, j + 1, missed);
          if (!shown.has(j)) {
            shown.add(j);
            coachItem(n, mine ? 'Book:' : 'Opponent:');
          }
          await sleep(DEMO_STEP);
        }
        if (cancelled) return false;
        setFeedback('info', 'Got it?', 'Now play these moves yourself. ↻ Show again if you want to see them once more.');
        const choice = await waitNext('Now I play ▶', { again: true });
        if (cancelled) return false;
        if (choice !== 'again') break;
      }
      board.set(base.fen, { lastMove: base.from ? [base.from, base.to] : undefined });
      setFeedback('', 'Your turn', 'Play the moves you just saw.');
      return true;
    };

    for (let i = start; i < line.nodes.length; i++) {
      if (cancelled) return null;
      const node = line.nodes[i];
      if (kind === 'new' && i > demoUntil && userIdx.has(i) && !data.cards[userIdx.get(i)]) {
        // the next new move of yours: show it and the following ones as a chunk
        demoUntil = chunkEnd(i);
        // the opponent's move before it was already played – start the demo from your move
        if (!(await demo(i, demoUntil))) return null;
        afterMiss = false;
      }
      if (afterMiss) {
        // let the correction sink in before the line goes on
        await sleep(WRONG_PAUSE);
        afterMiss = false;
        if (cancelled) return null;
      }
      drawLineMoves(line, i, missed);
      if (!userIdx.has(i)) {
        // opponent move; after going back to a branch, a moment to see where the board is first
        await sleep(i === start && line.continuation ? 350 : settings.autoplayDelay);
        if (cancelled) return null;
        board.set(node.fen, { lastMove: node.from ? [node.from, node.to] : undefined });
        sound.move(node.san);
        pendingComments.push([node, 'Opponent:']);
        continue;
      }
      // every move of the variation is yours to play – the line is learned and reviewed as a whole
      const key = userIdx.get(i);
      const card = data.cards[key];
      const demoed = i <= demoUntil;
      if (demoed) { /* just shown */ } else if (!card && kind !== 'practice') setFeedback('info', 'New move – what would you play?', 'Have a guess. If it’s wrong, the right move is shown and the line goes on.');
      else if (!asked && kind !== 'new') setFeedback('', 'Your move', where);
      const res = await askMove(line, i, { isNew: !card && !practice && !demoed });
      if (!res || cancelled) return null;
      asked++;
      stats.moves++;

      let g = res.g;
      let forgive = false;
      if (g === AGAIN) {
        missed.add(i);
        // a single slip late in a line you already knew costs less; a second miss makes it count
        if (card && !practice && missed.size === 1 && isLateSlip(node)) {
          g = HARD;
          forgive = true;
        } else if (missed.size === 2) {
          forgiven.splice(0).forEach(f => f.regrade(AGAIN));
        }
      } else {
        stats.correct++;
      }
      const graded = gradeMove(key, node, line, g, res.ms);
      if (forgive) forgiven.push(graded);

      if (res.g !== AGAIN) {
        misclickBtn.hidden = true;
        board.flash('good');
        sound.good();
        setFeedback('good', `${node.san} ✓${!card && !demoed ? ' – you found it yourself' : g === HARD ? ' (a bit slow – marked Hard)' : ''}`, '');
      } else {
        afterMiss = !!res.wrong;
        const missTitle = res.wrong ? `Not ${res.wrong} – it’s ${node.san}` : `${node.san} – shown`;
        setFeedback('bad', missTitle, practice ? ''
          : forgive ? 'Late in the line, so it comes back in a few days. Keep going.'
            : 'This line comes back at the end of the session. Keep going.');
        // misclick: take the miss back (until your next move)
        misclickBtn.hidden = !res.wrong;
        misclickBtn.onclick = () => {
          misclickBtn.hidden = true;
          missed.delete(i);
          stats.mistakes--;
          stats.correct++;
          const f = forgiven.indexOf(graded);
          if (f >= 0) forgiven.splice(f, 1);
          const g2 = card || demoed ? GOOD : EASY;
          graded.regrade(g2);
          stats.graded[g]--;
          stats.graded[g2] = (stats.graded[g2] || 0) + 1;
          setFeedback('', 'Misclick – no problem', `${node.san} counts as known.`);
          drawLineMoves(line, i, missed);
        };
      }
      for (const [n, who] of pendingComments.splice(0)) if (!shown.has(line.nodes.indexOf(n))) coachItem(n, who);
      if (!shown.has(i)) coachItem(node, 'Book:');
      noteItem(node.fen);
    }
    drawLineMoves(line, line.nodes.length, missed);
    if (missed.size >= 2 && !practice) {
      coach.append(h('div.coach-item.note', h('div.who', '⚠ Shaky line'),
        h('div', `You missed ${missed.size} moves in this line, so all of them count fully.`)));
    }
    // comments held back for your next move would be lost when the line ends on the opponent's move
    for (const [n, who] of pendingComments.splice(0)) coachItem(n, who);
    const last = line.nodes[line.nodes.length - 1];
    if (!userIdx.has(line.nodes.length - 1)) noteItem(last.fen);
    save('cards');
    return { asked, missedSet: missed, get missed() { return missed.size; }, lastHasComment: !!(last.comment || last.pre) };
  }

  // ---------------------------------------------------------------- main loop
  const waitNext = (label = 'Next ▶', { again = false } = {}) => new Promise(resolve => {
    nextBtn.textContent = label;
    nextBtn.hidden = false;
    againBtn.hidden = !again;
    nextBtn.focus();
    const go = (choice = 'next') => {
      nextBtn.hidden = againBtn.hidden = true;
      document.removeEventListener('keydown', key);
      resolve(choice);
    };
    const key = e => {
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        go();
      } else if (again && e.key === 'r') {
        go('again');
      }
    };
    nextBtn.onclick = () => go();
    againBtn.onclick = () => go('again');
    document.addEventListener('keydown', key);
  });

  let skip = false;
  skipBtn.onclick = () => {
    skip = true;
    cancelled = true;
    abortAsk?.();
    if (!nextBtn.hidden) nextBtn.click();
  };

  function onKey(e) {
    if (e.target.matches('input, textarea, select')) return;
    if (e.key === 'h') hintBtn.click();
    if (e.key === 's') answerBtn.click();
    if (e.key === 'u' && !misclickBtn.hidden) misclickBtn.click();
  }
  document.addEventListener('keydown', onKey);

  // ---------------------------------------------------------------- away (AFK) detection
  // Any mouse/keyboard input or move counts as activity. After afkMinutes without activity the
  // session stops; the time studied ends at the last activity and the pending move is not graded.
  let lastActivity = Date.now();
  let awayWarned = false;
  const activity = () => {
    lastActivity = Date.now();
    if (awayWarned) {
      awayWarned = false;
      awayBanner.hidden = true;
    }
  };
  pauseSync(true);
  const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'];
  ACTIVITY_EVENTS.forEach(ev => document.addEventListener(ev, activity, { passive: true }));
  const awayBanner = h('div.away-banner', { hidden: true });
  document.body.append(awayBanner);
  const afkTimer = setInterval(() => {
    const limit = (settings.afkMinutes || 0) * 60 * 1000;
    if (!limit || finished) return;
    const idle = Date.now() - lastActivity;
    const warnBefore = Math.min(30 * 1000, limit / 2);
    if (idle >= limit) {
      finish({ away: true });
    } else if (idle >= limit - warnBefore) {
      awayWarned = true;
      awayBanner.textContent = `Still there? Touch the screen or press a key – the session stops in ${Math.ceil((limit - idle) / 1000)} seconds.`;
      awayBanner.hidden = false;
    }
  }, 1000);
  const stopTimers = () => {
    pauseSync(false);
    clearInterval(afkTimer);
    clearInterval(statusTimer);
    ACTIVITY_EVENTS.forEach(ev => document.removeEventListener(ev, activity));
    awayBanner.remove();
  };

  let finished = false;
  function finish({ away = false } = {}) {
    if (finished) return;
    finished = true;
    cancelled = true;
    abortAsk?.();
    stopTimers();
    stats.away = away;
    stats.end = away ? lastActivity : Date.now();
    if (stats.moves > 0 || stats.lines > 0) {
      data.sessions.push({ start: stats.start, end: stats.end, mode, lines: stats.lines, moves: stats.moves, correct: stats.correct, mistakes: stats.mistakes });
      saveNow('cards');
    }
    showSummary();
  }

  function resumeHref() {
    const q = new URLSearchParams(query);
    q.set('resume', Date.now()); // a new hash so the session restarts
    return `#/train/${mode}?${q}`;
  }

  function showSummary() {
    document.removeEventListener('keydown', onKey);
    board.destroy();
    const acc = pct(stats.correct, stats.moves);
    const again = new URLSearchParams(query);
    again.set('minutes', '5');
    again.set('again', Date.now());
    clear(root, h('div.panel.session-summary', { style: { maxWidth: '720px', margin: '0 auto' } },
      h('h1', stats.away ? 'Session stopped' : practice ? 'Practice done' : 'Session done!'),
      stats.away ? h('div.feedback.info', h('div.title', '⏸ You were away'),
        h('div', `No activity for ${settings.afkMinutes} minute${settings.afkMinutes === 1 ? '' : 's'}, so the session was stopped. `
          + 'The time you were away is not counted as study time, and the move you were on was not graded.')) : null,
      h('div.summary-grid',
        h('div', h('div.label', 'Lines'), h('div.big-num', stats.lines)),
        h('div', h('div.label', 'Moves'), h('div.big-num', stats.moves)),
        h('div', h('div.label', 'Accuracy'), h('div.big-num', stats.moves ? `${acc}%` : '–')),
        h('div', h('div.label', 'Time'), h('div.big-num', { style: { fontSize: '22px' } }, fmtDuration((stats.end || Date.now()) - stats.start)))),
      !practice ? h('p.muted', [
        stats.newLines ? `${stats.newLines} new line${stats.newLines === 1 ? '' : 's'} learned` : null,
        stats.retried ? `${stats.fixed} of ${stats.retried} repeated line${stats.retried === 1 ? '' : 's'} played cleanly` : null,
        Object.keys(stats.graded).length ? [AGAIN, HARD, GOOD, EASY].filter(g => stats.graded[g]).map(g => `${GRADE_NAMES[g]}: ${stats.graded[g]}`).join(' · ') : null,
      ].filter(Boolean).join(' · ')) : null,
      !practice ? h('p', h('b', 'When next? '), reviewAdvice(reviewPlan(set))) : null,
      h('div.row', { style: { marginTop: '12px' } },
        stats.away ? h('a.btn.primary', { href: resumeHref() }, 'Continue training') : null,
        !practice && !stats.away ? h('a.btn', { href: `#/train/session?${again}` }, '5 more minutes') : null,
        h('a.btn', { href: '#/' }, 'Home'),
        h('a.btn', { href: '#/stats' }, 'Statistics'))));
  }

  (async () => {
    for (let item = nextItem(); item && !finished; item = nextItem()) {
      const { line, kind } = item;
      currentKind = kind;
      skip = false;
      cancelled = false;
      updateStatus();
      const playable = kind === 'retry' ? { ...line, startIdx: 0, continuation: false } : line;
      const res = await playLine(playable, kind);
      if (skip) {
        if (kind === 'new') skippedNew.add(line.id);
        continue;
      }
      if (!res || finished) break;
      stats.lines++;
      if (kind === 'new') {
        recordNewLine();
        stats.newLines++;
        newBudget--;
      }
      // missed something, or brand new: once more at the end of the session (at most twice)
      const tries = item.tries || 0;
      const queueRetry = () => {
        if (kind === 'retry' && !res.missed) stats.fixed++;
        if (!practice && (kind === 'new' || res.missed) && tries < 2) {
          retryQ.push({ line, tries: tries + 1 });
          stats.retried += tries === 0 ? 1 : 0;
        }
      };
      saveNow('cards');
      updateStatus();
      sound.done();
      hintBtn.disabled = answerBtn.disabled = true;
      const nextLine = reviewQ[0];
      const perfect = res.missed === 0;
      if (kind === 'review' && nextLine?.continuation && nextLine.group === line.group && !res.lastHasComment) {
        setFeedback(perfect ? 'good' : 'bad', perfect ? `Branch ${line.part}/${line.parts} ✓` : `Branch ${line.part}/${line.parts} – ${res.missed} mistake${res.missed > 1 ? 's' : ''}`,
          'Going back to where the next branch starts…');
        await sleep(1800);
        misclickBtn.hidden = true;
        queueRetry();
        continue;
      }
      setFeedback(perfect ? 'good' : 'bad', perfect ? 'Line complete ✓' : `Line complete – ${res.missed} mistake${res.missed > 1 ? 's' : ''}`,
        res.missed && !practice && tries < 2 ? 'You’ll play this line once more at the end.' : 'Read the comments below, then continue.');
      await waitNext();
      misclickBtn.hidden = true;
      queueRetry();
      if (cancelled && !skip) break;
    }
    if (!finished) finish();
  })();

  return () => {
    stopTimers();
    if (!finished) {
      cancelled = true;
      finished = true;
      abortAsk?.();
      document.removeEventListener('keydown', onKey);
      if (stats.moves > 0) {
        data.sessions.push({ start: stats.start, end: Math.min(Date.now(), lastActivity + 60 * 1000), mode, lines: stats.lines, moves: stats.moves, correct: stats.correct, mistakes: stats.mistakes });
        saveNow('cards');
      }
      board.destroy();
    }
  };
}
