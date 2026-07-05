/**
 * service-worker.js — MV3 background, ES module.
 *
 * Owns the local Dexie database and all "backend" logic that used to live in the
 * old server Express app. Content scripts / popup / options talk to it via
 * chrome.runtime messages (there is no localhost server anymore).
 *
 * Message envelope for handlers below: they resolve to `{ ok, data?, error? }`.
 */
import * as dbApi from './db.js';
import { mapLangToIso } from './db.js';
import { generateLessonPlan } from './lesson.js';
import { languageByIso, isValidLevel, uiConfig } from './languages.js';
import { annotatePlanWithCues } from './lesson-cues.js';
import { parseSubtitles } from './vtt.js';
import * as native from './native.js';

// ── Keepalive ───────────────────────────────────────────────────────────────
// A 2–10 min transcription outlives the MV3 idle timer. The live native port +
// its ~8s heartbeats are the primary keepalive; this alarm is a backstop.
const KEEPALIVE_ALARM = 'dramadrill-keepalive';
function startKeepalive() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
}
function stopKeepalive() {
  chrome.alarms.clear(KEEPALIVE_ALARM);
}
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === KEEPALIVE_ALARM) chrome.storage.local.get('__keepalive').catch(() => {});
});

// Broadcast transcription progress so an open popup can show it. Harmless if no
// listener is present (we swallow the "no receiving end" error).
function broadcastProgress(url, p) {
  chrome.runtime.sendMessage({ type: 'PIPELINE_PROGRESS', url, stage: p.stage, detail: p.detail }).catch(() => {});
}

// URLs with a transcription actually running *right now* in this worker. Lets a
// reopened popup tell a live job from a stale `transcribing` DB status left
// behind if the MV3 worker was killed mid-job.
const activeJobs = new Set();

chrome.runtime.onInstalled.addListener((details) => {
  console.log('[DramaDrill SW] Installed/updated:', details.reason);
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html?panel=setup') });
  }
});

// ── Handlers ────────────────────────────────────────────────────────────────
// Each returns the *data* payload (or throws). The dispatcher wraps the result
// in { ok, data } / { ok:false, error }.
const handlers = {
  // Generic remote fetch (used by the popup to pull a subtitle file's text).
  async FETCH_URL({ url }) {
    const r = await fetch(url);
    const text = await r.text();
    return { text, ok: r.ok, status: r.status };
  },

  // ── Episodes ──────────────────────────────────────────────────────────────
  async DB_GET_EPISODE({ url, createIfMissing }) {
    return dbApi.getEpisodeByUrl(url, !!createIfMissing);
  },

  async DB_UPDATE_EPISODE({ url, patch }) {
    const p = { ...(patch || {}) };
    // The extension speaks "language"; the DB column is the ISO audio_lang.
    if ('language' in p) { p.audio_lang = mapLangToIso(p.language); delete p.language; }
    return dbApi.updateEpisode(url, p);
  },

  async DB_RESET_EPISODE({ id }) {
    return dbApi.resetEpisode(id);
  },

  async DB_DELETE_EPISODE({ id }) {
    return dbApi.deleteEpisode(id);
  },

  // ── Lesson plans / stats ────────────────────────────────────────────────────
  async DB_GET_LESSON({ episodeId, level }) {
    const row = await dbApi.getLessonPlan(episodeId, level);
    if (!row) return null;
    return { episodeId, level, plan: JSON.parse(row.plan_json) };
  },

  async DB_LIST_EPISODES({ level }) {
    return dbApi.listEpisodesWithLesson(level);
  },

  async DB_GET_STATS({ episodeId, level }) {
    return dbApi.getStats(episodeId, level);
  },

  async DB_RECORD_ATTEMPT({ url, level, word, reading, correct }) {
    const ep = await dbApi.getEpisodeByUrl(url, false);
    if (!ep) return { ok: false, reason: 'episode not found' };
    await dbApi.recordAttempt(ep.id, level, word, reading, !!correct);
    return { ok: true };
  },

  // Supported languages + their proficiency levels, for the UI.
  async GET_LANGUAGES() {
    return uiConfig();
  },

  // ── Lesson generation (Claude) ──────────────────────────────────────────────
  async LESSON_GENERATE({ url, level }) {
    if (!url || !level) throw new Error('url and level required');

    const ep = await dbApi.getEpisodeByUrl(url, false);
    if (!ep) throw new Error('Episode not found — transcribe it first');
    if (ep.status !== 'ready') throw new Error(`Episode not ready (status: ${ep.status})`);

    // The episode's language comes from its Whisper audio_lang (ISO code).
    const language = languageByIso(ep.audio_lang) || 'japanese';
    if (!isValidLevel(language, level)) throw new Error(`Invalid level "${level}" for ${language}`);

    // Return cached plan if we already have one for this (episode, level).
    const cached = await dbApi.getLessonPlan(ep.id, level);
    if (cached) return { episodeId: ep.id, level, cached: true, plan: JSON.parse(cached.plan_json) };

    const { dramadrill_anthropic_key } = await chrome.storage.local.get('dramadrill_anthropic_key');

    const targetCues = JSON.parse(ep.transcript || '[]');
    const englishCues = ep.english_srt ? parseSubtitles(ep.english_srt) : [];

    const plan = await generateLessonPlan(targetCues, englishCues, level, dramadrill_anthropic_key, language);
    annotatePlanWithCues(plan, targetCues, `[lesson ep:${ep.id} ${language} ${level}]`);
    await dbApi.upsertLessonPlan(ep.id, level, plan);

    return { episodeId: ep.id, level, cached: false, plan };
  },

  // ── Audio path — native helper (yt-dlp/ffmpeg/Whisper) ──────────────────────
  // Report whether the helper is installed and which tools are present.
  async NATIVE_PROBE() {
    return native.probeTools();
  },

  // { url, hlsUrl, englishSrtUrl? | english?, language?, title? }
  // Owned entirely by the SW so the job survives the popup closing. Streams
  // progress via broadcastProgress and persists status/cues to the DB.
  async PIPELINE_TRANSCRIBE_AUDIO({ url, hlsUrl, englishSrtUrl, english, language, title }) {
    if (!url || !hlsUrl) throw new Error('url and hlsUrl required');
    if (activeJobs.has(url)) throw new Error('Already transcribing this episode.');
    const { dramadrill_openai_key } = await chrome.storage.local.get('dramadrill_openai_key');
    if (!dramadrill_openai_key) throw new Error('No OpenAI API key set — add one in Settings.');

    const audioLang = mapLangToIso(language) || 'ja';
    const enUrl = englishSrtUrl || english?.url;

    const seed = { status: 'transcribing', error_message: null, hls_url: hlsUrl, audio_lang: audioLang };
    if (title) seed.title = title;
    if (enUrl) seed.english_srt_url = enUrl;
    await dbApi.updateEpisode(url, seed);

    activeJobs.add(url);
    startKeepalive();
    try {
      const result = await native.transcribe(
        { hlsUrl, audioLang, openaiKey: dramadrill_openai_key, englishSrtUrl: enUrl },
        (p) => broadcastProgress(url, p),
      );
      // English context: prefer what the helper fetched; else use cues/text passed in.
      let englishRaw = result.englishSrtRaw || '';
      if (!englishRaw && english?.cues) englishRaw = cuesToSrt(english.cues);
      if (!englishRaw && english?.text) englishRaw = english.text;

      const ep = await dbApi.setTranscript(url, result.cues, englishRaw);
      broadcastProgress(url, { stage: 'done', detail: `${result.cues.length} cues` });
      return { id: ep.id, status: 'ready', segments: result.cues.length };
    } catch (err) {
      await dbApi.updateEpisode(url, { status: 'error', error_message: err.message });
      broadcastProgress(url, { stage: 'error', detail: err.message });
      throw err;
    } finally {
      activeJobs.delete(url);
      stopKeepalive();
    }
  },

  // Is a transcription for this URL genuinely running in the worker right now?
  // Used to distinguish a live job from a stale `transcribing` DB status.
  async PIPELINE_IS_ACTIVE({ url }) {
    return { active: activeJobs.has(url) };
  },

  async OPEN_OPTIONS() {
    chrome.runtime.openOptionsPage();
    return { ok: true };
  },
};

// Serialize a cue array to SRT (used when english cues are passed pre-parsed).
function cuesToSrt(cues) {
  const ts = (sec) => {
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
    const ms = Math.round((sec % 1) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  };
  return cues.map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${c.text}`).join('\n\n');
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler) return false;

  Promise.resolve()
    .then(() => handler(message))
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => {
      console.warn(`[DramaDrill SW] ${message.type} failed:`, err.message);
      sendResponse({ ok: false, error: err.message });
    });
  return true; // async response
});
