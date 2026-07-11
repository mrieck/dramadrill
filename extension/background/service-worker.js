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
import { LANGUAGES, languageByIso, isValidLevel, uiConfig, defaultLevelFor } from './languages.js';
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

// Broadcast pipeline progress so an open popup can show it. Harmless if no
// listener is present (we swallow the "no receiving end" error). Also remembers
// the last progress per job so a reopened popup can resume on the right step.
function broadcastProgress(url, p) {
  const job = activeJobs.get(url);
  if (job) job.lastProgress = { stage: p.stage, detail: p.detail };
  chrome.runtime.sendMessage({ type: 'PIPELINE_PROGRESS', url, stage: p.stage, detail: p.detail }).catch(() => {});
}

// URLs with a pipeline run actually live *right now* in this worker
// (url → { aborted, abort(), lastProgress }). Lets a reopened popup tell a live
// job from a stale `transcribing` DB status left behind if the MV3 worker was
// killed mid-job, and gives PIPELINE_ABORT something to cancel.
const activeJobs = new Map();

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

  // Every lesson stored for an episode (any level), with item counts — used by
  // the popup's "done" view.
  async DB_EPISODE_LESSONS({ episodeId }) {
    return dbApi.listLessonsForEpisode(episodeId);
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
    return generateAndCacheLesson(url, level);
  },

  // ── Audio path — native helper (yt-dlp/ffmpeg/Whisper) ──────────────────────
  // Report whether the helper is installed and which tools are present.
  async NATIVE_PROBE() {
    return native.probeTools();
  },

  // { url, hlsUrl, englishSrtUrl? | english?, title? }
  // The whole pipeline in one shot: extract audio + Whisper (native helper,
  // auto-detecting the language), then Claude lessons at the user's configured
  // level for the detected language — or at *every* level of it when
  // `dramadrill_all_levels` is on. Fails without touching Claude if the audio
  // isn't Japanese / Korean / Chinese. Owned entirely by the SW so the job
  // survives the popup closing. Streams progress via broadcastProgress (stages:
  // download → transcribe → subtitles → lesson → done | error | cancelled) and
  // persists status/cues/plans to the DB. Skips straight to the lessons if a
  // transcript already exists.
  async PIPELINE_RUN_ALL({ url, hlsUrl, englishSrtUrl, english, title }) {
    if (!url) throw new Error('url required');
    if (activeJobs.has(url)) throw new Error('Already processing this episode.');

    const lessonAbort = new AbortController();
    const job = {
      aborted: false,
      lastProgress: null,
      abort() { this.aborted = true; native.cancelTranscribe(); lessonAbort.abort(); },
    };
    activeJobs.set(url, job);
    startKeepalive();
    try {
      let ep = await dbApi.getEpisodeByUrl(url, false);

      // Steps 1+2 — extract + transcribe the audio, unless already done.
      if (!ep || ep.status !== 'ready') {
        if (!hlsUrl) throw new Error('No video stream detected — play the video, then Refresh.');
        const { dramadrill_openai_key } = await chrome.storage.local.get('dramadrill_openai_key');
        if (!dramadrill_openai_key) throw new Error('No OpenAI API key set — add one in Settings.');

        const enUrl = englishSrtUrl || english?.url;

        const seed = { status: 'transcribing', error_message: null, hls_url: hlsUrl };
        if (title) seed.title = title;
        if (enUrl) seed.english_srt_url = enUrl;
        await dbApi.updateEpisode(url, seed);

        const result = await native.transcribe(
          { hlsUrl, audioLang: 'auto', openaiKey: dramadrill_openai_key, englishSrtUrl: enUrl },
          (p) => broadcastProgress(url, p),
        );

        const detectedKey = detectedLanguageKey(result.detectedLang);
        if (!detectedKey) {
          throw new Error(`Detected audio language "${result.detectedLang || 'unknown'}" — DramaDrill only supports Japanese, Korean, and Mandarin Chinese.`);
        }

        // English context: prefer what the helper fetched; else use cues/text passed in.
        let englishRaw = result.englishSrtRaw || '';
        if (!englishRaw && english?.cues) englishRaw = cuesToSrt(english.cues);
        if (!englishRaw && english?.text) englishRaw = english.text;

        ep = await dbApi.setTranscript(url, result.cues, englishRaw, { audio_lang: LANGUAGES[detectedKey].iso });
      }
      if (job.aborted) throw new Error('cancelled');

      // Step 3 — Claude lesson(s) for the detected language.
      const langKey = languageByIso(ep.audio_lang);
      if (!langKey) throw new Error(`Episode language "${ep.audio_lang || 'unknown'}" is not supported — DramaDrill only supports Japanese, Korean, and Mandarin Chinese.`);
      const levels = await levelsToGenerate(langKey);

      const lessons = [];
      for (let i = 0; i < levels.length; i++) {
        if (job.aborted) throw new Error('cancelled');
        const lvl = levels[i];
        broadcastProgress(url, {
          stage: 'lesson',
          detail: levels.length > 1
            ? `Creating ${lvl.toUpperCase()} lesson (${i + 1}/${levels.length})…`
            : `Creating ${lvl.toUpperCase()} quiz/lesson…`,
        });
        const lesson = await generateAndCacheLesson(url, lvl, lessonAbort.signal);
        lessons.push({ level: lvl, items: lesson.plan.length, cached: lesson.cached });
      }

      const segments = JSON.parse(ep.transcript || '[]').length;
      broadcastProgress(url, { stage: 'done', detail: `${lessons.length} lesson${lessons.length > 1 ? 's' : ''} ready` });
      return { id: ep.id, status: 'ready', language: langKey, segments, lessons };
    } catch (err) {
      const cancelled = job.aborted || err.message === 'cancelled';
      // Leave a completed transcript alone (a step-3 failure keeps status
      // 'ready'); only roll back / flag the row while it's still transcribing.
      const cur = await dbApi.getEpisodeByUrl(url, false);
      if (cur && cur.status === 'transcribing') {
        await dbApi.updateEpisode(url, cancelled
          ? { status: 'new', error_message: null }
          : { status: 'error', error_message: err.message });
      }
      broadcastProgress(url, cancelled
        ? { stage: 'cancelled', detail: 'Aborted' }
        : { stage: 'error', detail: err.message });
      throw cancelled ? new Error('Aborted') : err;
    } finally {
      activeJobs.delete(url);
      stopKeepalive();
    }
  },

  // Abort the live pipeline run for this URL (kills the native helper's
  // yt-dlp/ffmpeg/whisper, or the in-flight Claude request).
  async PIPELINE_ABORT({ url }) {
    const job = activeJobs.get(url);
    if (!job) throw new Error('No active job for this page.');
    job.abort();
    return { ok: true };
  },

  // Is a pipeline run for this URL genuinely live in the worker right now?
  // Used to distinguish a live job from a stale `transcribing` DB status.
  // `progress` is the job's last broadcast, so a reopened popup can resume
  // on the right step.
  async PIPELINE_IS_ACTIVE({ url }) {
    const job = activeJobs.get(url);
    return { active: !!job, progress: job ? job.lastProgress : null };
  },

  async OPEN_OPTIONS() {
    chrome.runtime.openOptionsPage();
    return { ok: true };
  },
};

// Whisper's verbose_json reports the detected language as a lowercase English
// name (e.g. "japanese"); accept ISO codes too just in case. Returns our
// language key, or null when the audio isn't one of the three drama targets.
function detectedLanguageKey(detected) {
  const d = String(detected || '').toLowerCase().trim();
  const map = {
    japanese: 'japanese', ja: 'japanese',
    korean: 'korean', ko: 'korean',
    chinese: 'chinese', mandarin: 'chinese', zh: 'chinese',
  };
  return map[d] || null;
}

// Which levels to generate lessons at for a language: the user's configured
// level (options page), or every level of the framework when the
// "generate lessons at every level" option is on.
async function levelsToGenerate(langKey) {
  const { dramadrill_levels, dramadrill_all_levels } =
    await chrome.storage.local.get(['dramadrill_levels', 'dramadrill_all_levels']);
  if (dramadrill_all_levels) return LANGUAGES[langKey].levels.map((l) => l.value);
  const configured = (dramadrill_levels || {})[langKey];
  return [configured || defaultLevelFor(langKey)];
}

// Generate (or return the cached) Claude lesson plan for an episode, keyed by
// (episode, level). Shared by LESSON_GENERATE and PIPELINE_RUN_ALL; `signal`
// lets PIPELINE_ABORT cancel the in-flight Claude request.
async function generateAndCacheLesson(url, level, signal) {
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

  const { dramadrill_anthropic_key, dramadrill_openai_key } =
    await chrome.storage.local.get(['dramadrill_anthropic_key', 'dramadrill_openai_key']);

  const targetCues = JSON.parse(ep.transcript || '[]');
  const englishCues = ep.english_srt ? parseSubtitles(ep.english_srt) : [];

  const keys = { anthropic: dramadrill_anthropic_key, openai: dramadrill_openai_key };
  const plan = await generateLessonPlan(targetCues, englishCues, level, keys, language, signal);
  annotatePlanWithCues(plan, targetCues, `[lesson ep:${ep.id} ${language} ${level}]`);
  await dbApi.upsertLessonPlan(ep.id, level, plan);

  // Also drop the raw lesson to a JSON file (via the native helper — the browser
  // can't write files itself). Non-fatal: a save failure never blocks the lesson.
  native.saveLesson({
    name: `ep${ep.id}_${language}_${level}`,
    data: {
      url, episodeId: ep.id, title: ep.title || null, language, level,
      provider: dramadrill_anthropic_key ? 'claude' : 'openai',
      generatedAt: new Date().toISOString(), itemCount: plan.length, plan,
    },
  }).catch((e) => console.warn('[DramaDrill SW] lesson file save failed:', e.message));

  return { episodeId: ep.id, level, cached: false, plan };
}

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
