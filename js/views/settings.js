import { h, toast, modal } from '../util.js';
import { data, save, DEFAULT_SETTINGS, loadLibrary } from '../store.js';
import { BOARD_THEMES } from '../board.js';
import { cacheClear } from '../idb.js';
import { invalidateRepertoire } from '../training.js';
import { syncPanel } from './sync-panel.js';
import { choicesList } from '../conflicts.js';

export async function render(root) {
  const s = data.settings;

  const num = (obj, key, { min = 0, max = 9999, step = 1, what = 'settings' } = {}) =>
    h('input', {
      type: 'number', min, max, step, value: obj[key],
      onchange: e => {
        const v = Number(e.target.value);
        if (Number.isFinite(v) && v >= min && v <= max) {
          obj[key] = v;
          save(what);
        } else {
          e.target.value = obj[key];
        }
      },
    });
  const check = (key, label) => h('label.check', h('input', { type: 'checkbox', checked: !!s[key], onchange: e => { s[key] = e.target.checked; save('settings'); } }), label);
  const row = (label, control, help) => [h('label', label), h('div', control), help ? h('div.help', help) : null];
  const recall = h('select', {
    onchange: e => { s.srs.retention = Number(e.target.value); save('settings'); },
  }, [[0.8, '80 % – fewest reviews'], [0.85, '85 %'], [0.88, '88 % – recommended'], [0.9, '90 %'], [0.95, '95 % – most reviews']]
    .map(([v, label]) => h('option', { value: v, selected: Math.abs(s.srs.retention - v) < 0.001 }, label)));

  root.append(h('h1', 'Settings'));
  const sync = syncPanel();
  root.append(sync.el);
  root.append(h('div.panel', h('h2', 'Training'), h('div.settings-grid',
    row('Target recall', recall, 'How sure you want to be of remembering a move when it comes back. Lower means fewer reviews but more forgotten moves. Scheduling uses FSRS, the scheduler of Anki.'),
    row('New lines per day', num(s, 'newLinesPerDay', { min: 0, max: 200 }), 'New lines only get time in a session when your due reviews fit – with a backlog you catch up first.'),
    row('New moves shown at once', num(s, 'learnChunk', { min: 1, max: 10 }), 'A new line is learned in chunks: the trainer shows this many of your new moves (with the replies), then you play them back – then the next chunk.'),
    row('Line depth (moves)', num(s, 'maxMoves', { min: 2, max: 80 }), 'Lines are cut off after this many full moves. New lines are learned up to move 10 first, then deeper.'),
    row('Away detection (minutes)', num(s, 'afkMinutes', { min: 0, max: 60 }), 'A training session stops after this long without any activity. The time away is not counted as study time. 0 = off.'),
    row('Opponent reply delay (ms)', num(s, 'autoplayDelay', { min: 0, max: 3000, step: 50 })),
    row('During training', h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      check('showCommentsInDrill', 'Show the author’s comments'),
      check('showNotesInDrill', 'Show my notes'),
      check('sound', 'Sounds'))))));

  root.append(h('div.panel', h('h2', 'Board'), h('div.settings-grid',
    row('Engine depth', num(s, 'engineDepth', { min: 8, max: 40 }), 'How deep Stockfish searches in Study (higher = stronger but slower). 22 takes a few seconds per position.'),
    row('Board colours', h('div.row', Object.entries(BOARD_THEMES).map(([name, [light, dark]]) =>
      h(`button.btn${s.boardTheme === name ? '.primary' : ''}`, {
        onclick: e => {
          s.boardTheme = name;
          save('settings');
          e.currentTarget.parentElement.querySelectorAll('.btn').forEach(b => b.classList.remove('primary'));
          e.currentTarget.classList.add('primary');
        },
      }, h('span', { style: { display: 'inline-block', width: '14px', height: '14px', background: `linear-gradient(135deg, ${light} 50%, ${dark} 50%)`, borderRadius: '3px' } }), name)))))));

  root.append(h('div.panel', h('h2', 'Scheduling details'),
    h('div.settings-grid',
      row('Maximum interval (days)', num(s.srs, 'maxInterval', { min: 7, max: 3650 }), 'No move waits longer than this between reviews.'),
      row('New day starts at (hour)', num(s.srs, 'dayStartsAtHour', { min: 0, max: 12 })))));

  const choicesBox = h('div');
  const drawChoices = () => choicesBox.replaceChildren(choicesList(drawChoices));
  drawChoices();
  root.append(h('div.panel', h('h2', 'My move decisions'),
    h('p.muted.small', 'Positions where your repertoire had two moves and you chose one. Undo a decision to be asked again.'),
    choicesBox));

  const cardCount = Object.keys(data.cards).length;
  root.append(h('div.panel', h('h2', 'Data'),
    h('p.muted', `Your progress (${cardCount} moves, ${data.log.length} answers, ${Object.keys(data.notes).length} notes) is saved in `,
      h('code', 'data/userdata.json'), ' in the app folder. A backup is made automatically every day in ', h('code', 'data/backups'), ' (last 30 days kept).'),
    h('div.row',
      h('button.btn', {
        onclick: () => {
          const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
          const a = h('a', { href: URL.createObjectURL(blob), download: `opening-trainer-backup-${new Date().toISOString().slice(0, 10)}.json` });
          document.body.append(a);
          a.click();
          a.remove();
        },
      }, 'Export backup'),
      h('button.btn', {
        onclick: async () => {
          await cacheClear();
          invalidateRepertoire();
          await loadLibrary();
          toast('Game cache cleared – games will be re-read from the PGN files', 'good');
        },
      }, 'Re-read all PGN files'),
      h('button.btn.danger', {
        onclick: () => {
          const input = h('input', { type: 'text', placeholder: 'type RESET', style: { width: '100%' } });
          modal('Reset training progress?', h('div',
            h('p', 'This deletes all learned moves, the review history and statistics. Your notes, selections and settings are kept. A backup of today stays in data/backups.'),
            input), [{
            label: 'Delete progress', primary: true,
            onClick: close => {
              if (input.value.trim() !== 'RESET') return toast('Type RESET to confirm', 'error');
              data.resetAt = Date.now(); // keeps the old progress from coming back through sync
              data.cards = {};
              data.log = [];
              data.sessions = [];
              data.newLines = {};
              save('cards');
              close();
              toast('Progress reset');
            },
          }]);
        },
      }, 'Reset progress'))));

  root.append(h('div.panel', h('h2', 'Keyboard shortcuts'), h('div.settings-grid',
    row('Study', h('span', h('kbd', '←'), ' ', h('kbd', '→'), ' move · ', h('kbd', '↑'), ' ', h('kbd', '↓'), ' switch variation · ', h('kbd', 'Home'), ' ', h('kbd', 'End'), ' · ', h('kbd', 'F'), ' flip · ', h('kbd', 'N'), ' next-move arrows')),
    row('Training', h('span', h('kbd', 'H'), ' hint · ', h('kbd', 'S'), ' show move · ', h('kbd', 'U'), ' misclick · ', h('kbd', 'Space'), ' next')),
    row('Arrows', h('span', 'Right-click-drag on any board to draw your own arrows and circles.')))));

  root.append(h('p.small.faint', { style: { marginTop: '12px' } },
    `Defaults: ${DEFAULT_SETTINGS.newLinesPerDay} new lines/day, depth ${DEFAULT_SETTINGS.maxMoves} moves, target recall 88 %. `
    + 'Library folders and the port can be changed in config.json.'));

  return () => sync.dispose();
}
