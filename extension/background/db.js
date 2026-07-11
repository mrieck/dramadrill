/**
 * db.js — the extension's local database (Dexie / IndexedDB), owned by the
 * service worker. Replaces the old server SQLite database.
 *
 * The three object stores mirror the old SQLite tables 1:1:
 *   episodes      — one row per URL (metadata, transcript, status)
 *   lesson_plans  — one row per (episode_id, level), the cached Claude plan
 *   quiz_attempts — one row per quiz answer, aggregated for the review page
 */
import Dexie from '../vendor/dexie.min.mjs';

export const db = new Dexie('dramadrill');

// `&url` = unique index on url. Compound `[episode_id+level]` gives us the old
// UNIQUE(episode_id, level) constraint semantics via a manual upsert.
db.version(1).stores({
  episodes:      '++id, &url, status',
  lesson_plans:  '++id, [episode_id+level], episode_id, level',
  quiz_attempts: '++id, episode_id, [episode_id+level], word, answered_at',
});

// Maps the extension's language name to the ISO-639-1 code used by yt-dlp's
// audio-track filter and OpenAI Whisper. Falls back to a 2-letter code if the
// caller already sent one. (Ported from server.js `langToIso`.)
const LANG_ISO = { japanese: 'ja', korean: 'ko', chinese: 'zh', english: 'en' };
export function mapLangToIso(language) {
  if (!language) return null;
  const l = String(language).toLowerCase();
  return LANG_ISO[l] || (/^[a-z]{2}$/.test(l) ? l : null);
}

function now() {
  return new Date().toISOString();
}

// ── Episode helpers ─────────────────────────────────────────────────────────

// Look up an episode by URL. Optionally create a bare record if missing
// (the old server only created rows via explicit POST routes, so callers that
// only want a read pass createIfMissing=false).
export async function getEpisodeByUrl(url, createIfMissing = false) {
  let ep = await db.episodes.where('url').equals(url).first();
  if (!ep && createIfMissing) {
    const id = await db.episodes.add({
      url,
      status: 'new',
      created_at: now(),
      updated_at: now(),
    });
    ep = await db.episodes.get(id);
  }
  return ep || null;
}

export async function getEpisodeById(id) {
  return (await db.episodes.get(Number(id))) || null;
}

// Patch an episode found by URL, creating it if necessary. `patch` uses the same
// column names as the old SQLite table (hls_url, english_srt_url, title,
// audio_lang, transcript, english_srt, status, error_message, ...).
export async function updateEpisode(url, patch) {
  const ep = await getEpisodeByUrl(url, true);
  await db.episodes.update(ep.id, { ...patch, updated_at: now() });
  return getEpisodeById(ep.id);
}

// Store the target-language transcript cues (+ optional raw English SRT) and mark
// the episode ready. `cues` is an array of {start, end, text}. `extra` merges in
// additional columns set at the same time (e.g. the detected audio_lang).
export async function setTranscript(url, cues, englishSrtRaw = '', extra = {}) {
  return updateEpisode(url, {
    status: 'ready',
    transcript: JSON.stringify(cues),
    english_srt: englishSrtRaw || '',
    error_message: null,
    ...extra,
  });
}

export async function resetEpisode(id) {
  await db.episodes.update(Number(id), {
    status: 'new',
    transcript: null,
    english_srt: null,
    error_message: null,
    updated_at: now(),
  });
  return getEpisodeById(id);
}

export async function deleteEpisode(id) {
  id = Number(id);
  await db.lesson_plans.where('episode_id').equals(id).delete();
  await db.quiz_attempts.where('episode_id').equals(id).delete();
  await db.episodes.delete(id);
  return { ok: true, id };
}

// ── Lesson plan helpers ─────────────────────────────────────────────────────

export async function getLessonPlan(episodeId, level) {
  const row = await db.lesson_plans
    .where('[episode_id+level]').equals([Number(episodeId), level]).first();
  return row || null;
}

// Emulates the old UNIQUE(episode_id, level) upsert: replace the plan if one
// already exists for this pair, else insert. `plan` is the array of vocab items.
export async function upsertLessonPlan(episodeId, level, plan) {
  episodeId = Number(episodeId);
  const existing = await getLessonPlan(episodeId, level);
  const plan_json = JSON.stringify(plan);
  if (existing) {
    await db.lesson_plans.update(existing.id, { plan_json, created_at: now() });
    return getLessonPlan(episodeId, level);
  }
  const id = await db.lesson_plans.add({
    episode_id: episodeId, level, plan_json, created_at: now(),
  });
  return db.lesson_plans.get(id);
}

// Every lesson plan stored for one episode (any level), with its item count.
export async function listLessonsForEpisode(episodeId) {
  const rows = await db.lesson_plans.where('episode_id').equals(Number(episodeId)).toArray();
  return rows.map((r) => {
    let items = 0;
    try { items = JSON.parse(r.plan_json).length; } catch (_) {}
    return { level: r.level, items, created_at: r.created_at };
  });
}

// All ready episodes that have a lesson plan at the given level, newest first.
// Mirrors the old getEpisodesWithLessonPlan INNER JOIN.
export async function listEpisodesWithLesson(level) {
  const plans = await db.lesson_plans.where('level').equals(level).toArray();
  const out = [];
  for (const p of plans) {
    const ep = await db.episodes.get(p.episode_id);
    if (ep && ep.status === 'ready') {
      out.push({
        id: ep.id,
        url: ep.url,
        title: ep.title,
        status: ep.status,
        lesson_created_at: p.created_at,
      });
    }
  }
  out.sort((a, b) => String(b.lesson_created_at).localeCompare(String(a.lesson_created_at)));
  return out;
}

// ── Quiz attempt helpers ────────────────────────────────────────────────────

export async function recordAttempt(episodeId, level, word, reading, correct) {
  return db.quiz_attempts.add({
    episode_id: Number(episodeId),
    level,
    word,
    reading: reading || null,
    correct: correct ? 1 : 0,
    answered_at: now(),
  });
}

// Per-word accuracy for one episode. `level` optional — omit to aggregate across
// every level. Returns [{word, correct, total, last_attempt}] like the old
// GROUP BY query, done as an in-memory reduce.
export async function getStats(episodeId, level) {
  episodeId = Number(episodeId);
  let rows;
  if (level) {
    rows = await db.quiz_attempts.where('[episode_id+level]').equals([episodeId, level]).toArray();
  } else {
    rows = await db.quiz_attempts.where('episode_id').equals(episodeId).toArray();
  }
  const byWord = new Map();
  for (const r of rows) {
    let agg = byWord.get(r.word);
    if (!agg) { agg = { word: r.word, correct: 0, total: 0, last_attempt: null }; byWord.set(r.word, agg); }
    agg.correct += r.correct ? 1 : 0;
    agg.total += 1;
    if (!agg.last_attempt || String(r.answered_at) > String(agg.last_attempt)) {
      agg.last_attempt = r.answered_at;
    }
  }
  return [...byWord.values()];
}
