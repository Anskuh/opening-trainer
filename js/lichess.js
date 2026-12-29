// Lichess studies: added by pasting a link, downloaded straight from lichess.org on each device
// (laptop and phone alike) and checked for changes, so edits made on Lichess show up here.
// Lichess allows this from any website and tells us when a study last changed (Last-Modified).
import { kvGet, kvSet, kvDelete } from './idb.js';
import { splitGames } from './pgn.js';

const LICHESS = 'https://lichess.org';
const ID = '[A-Za-z0-9]{8}';
export const STUDY_PREFIX = 'lichess:';
// headers worth keeping in the library list (the full PGN is stored separately)
const KEEP_HEADERS = ['Event', 'White', 'Black', 'Result', 'ECO', 'Opening', 'Annotator', 'FEN', 'ChapterName', 'StudyName', 'ChapterURL', 'Orientation'];

export const isStudyId = id => id.startsWith(STUDY_PREFIX);
export const studyIdOf = id => id.slice(STUDY_PREFIX.length).split('/')[0];
export const studyUrl = studyId => `${LICHESS}/study/${studyId}`;
const recordKey = studyId => `study:${studyId}`;

/** "https://lichess.org/study/abcdEFGH/ijklMNOP" (or just the id) → { studyId, chapterId } or null. */
export function parseStudyUrl(text) {
  const t = (text || '').trim();
  const m = t.match(new RegExp(`lichess\\.org/(?:[a-z]{2}/)?study/(${ID})(?:/(${ID}))?`)) || t.match(new RegExp(`^(${ID})$`));
  return m ? { studyId: m[1], chapterId: m[2] || null } : null;
}

async function download(studyId) {
  let res;
  try {
    res = await fetch(`${LICHESS}/api/study/${studyId}.pgn`, { cache: 'no-store' });
  } catch (e) {
    throw new Error('Lichess is not reachable – are you online?');
  }
  if (res.status === 404 || res.status === 403) {
    throw new Error('Study not found. Check the link – and the study must be public or unlisted (private studies can’t be read).');
  }
  if (!res.ok) throw new Error(`Lichess answered ${res.status} ${res.statusText}`);
  return { text: await res.text(), lastModified: res.headers.get('last-modified') || '', fetchedAt: Date.now() };
}

const hasMoves = g => g.movetext.replace(/\{[^}]*\}/g, '').replace(/(\*|1-0|0-1|1\/2-1\/2)\s*$/, '').trim().length > 0;

function chapterIdOf(headers, i) {
  const m = (headers.ChapterURL || '').match(new RegExp(`/study/${ID}/(${ID})`));
  return m ? m[1] : `chapter${i + 1}`;
}

const escape = v => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const toPgnText = g => `${Object.entries(g.headers).map(([k, v]) => `[${k} "${escape(v)}"]`).join('\n')}\n\n${g.movetext}\n`;

/** The chapters of a downloaded study that contain moves: [{ id, chapterId, headers, pgn }]. */
export function studyChapters(studyId, text) {
  return splitGames(text)
    .map((g, i) => ({ g, i }))
    .filter(({ g }) => hasMoves(g))
    .map(({ g, i }) => ({ id: `${STUDY_PREFIX}${studyId}/${chapterIdOf(g.headers, i)}`, chapterId: chapterIdOf(g.headers, i), headers: g.headers, pgn: toPgnText(g) }));
}

/** Download a study and keep it on this device. Throws with a readable message. */
export async function fetchStudy(studyId) {
  const record = await download(studyId);
  const chapters = studyChapters(studyId, record.text);
  if (!chapters.length) throw new Error('This study has no chapters with moves yet.');
  await kvSet(recordKey(studyId), record);
  return { record, chapters, title: chapters[0].headers.StudyName || 'Lichess study' };
}

/**
 * Bring a study up to date: a cheap HEAD request, and a new download only if Lichess says it
 * changed (or it is not on this device yet). Returns true if something new was downloaded.
 */
export async function refreshStudy(studyId) {
  const cached = await kvGet(recordKey(studyId));
  if (cached) {
    const res = await fetch(`${LICHESS}/api/study/${studyId}.pgn`, { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) throw new Error(`Lichess answered ${res.status}`);
    if ((res.headers.get('last-modified') || '') === cached.lastModified) return false;
  }
  await fetchStudy(studyId);
  return true;
}

export function forgetStudy(studyId) {
  return kvDelete(recordKey(studyId));
}

const sideOf = o => (o === 'white' ? 'w' : o === 'black' ? 'b' : null);

/** Library source for a study stored on this device, shaped like a course folder (null if not downloaded). */
export async function studySource(studyId, info = {}) {
  const record = await kvGet(recordKey(studyId));
  if (!record) return null;
  const chapters = studyChapters(studyId, record.text);
  return {
    id: `${STUDY_PREFIX}${studyId}`,
    kind: 'lichess',
    studyId,
    url: studyUrl(studyId),
    title: chapters[0]?.headers.StudyName || info.title || 'Lichess study',
    author: 'Lichess study',
    lang: '',
    fetchedAt: record.fetchedAt,
    lastModified: record.lastModified,
    chapters: chapters.map(c => {
      const headers = Object.fromEntries(KEEP_HEADERS.filter(k => c.headers[k] != null).map(k => [k, c.headers[k]]));
      // the chapter name is what you want to see as the title, not "Study name: Chapter 1"
      if (c.headers.ChapterName) headers.Event = c.headers.ChapterName;
      return {
        id: c.id,
        title: c.headers.ChapterName || c.headers.Event || 'Chapter',
        group: '',
        size: c.pgn.length,
        mtime: record.lastModified || String(record.fetchedAt),
        url: c.headers.ChapterURL || studyUrl(studyId),
        orientation: sideOf(c.headers.Orientation),
        games: [{ ...headers, _model: false }], // a study chapter is always theory to learn
      };
    }),
  };
}

/** The PGN of one chapter, from the copy on this device. */
export async function chapterPgn(chapterId) {
  const studyId = studyIdOf(chapterId);
  const record = await kvGet(recordKey(studyId));
  const ch = record && studyChapters(studyId, record.text).find(c => c.id === chapterId);
  if (!ch) throw new Error('This chapter is not on this device (yet) – it is downloaded from Lichess when you are online.');
  return ch.pgn;
}
