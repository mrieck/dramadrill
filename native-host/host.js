#!/usr/bin/env node
'use strict';

/*
 * DramaDrill native messaging host (com.dramadrill.tutor).
 *
 * Chrome opens a long-lived port to this process via
 * chrome.runtime.connectNative('com.dramadrill.tutor'). We speak the native
 * messaging wire format on stdin/stdout (4-byte little-endian length prefix +
 * UTF-8 JSON) and run the audio pipeline a browser can't:
 *
 *     yt-dlp (HLS/DASH) → ffmpeg (mp3, ≤25MB, chunked) → OpenAI Whisper REST
 *
 * Only cue JSON ever crosses the pipe — never the audio. The extension passes
 * its own OpenAI key per request, so this host holds no secrets and needs no
 * config. It is intentionally dependency-free: Node 18+ ships global
 * fetch/FormData/Blob, so there is nothing to `npm install`.
 *
 * Protocol (matches ../extension/background/native.js):
 *   ← { action: 'ping' }
 *   → { type: 'pong', tools: { ffmpeg, ffprobe, ytDlp, ytDlpVersion,
 *                              jsRuntime, jsRuntimeVersion, youtubeReady } }
 *   ← { action: 'transcribe', hlsUrl, audioLang, openaiKey, englishSrtUrl? }
 *       audioLang 'auto' (or absent) = let Whisper detect the language
 *   → { type: 'progress', stage, detail }      (many; detail:'heartbeat' ~8s)
 *   → { type: 'result', cues, detectedLang, englishCues, englishSrtRaw }
 *       detectedLang = Whisper's language name (e.g. "japanese")
 *   → { type: 'error', message }
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

if (!globalThis.File) globalThis.File = require('node:buffer').File;

// Chrome launches native-messaging hosts with a minimal PATH, so a user-installed
// Deno / yt-dlp under ~/.deno/bin, ~/.local/bin or Homebrew wouldn't be found —
// and yt-dlp needs to spawn Deno to solve YouTube's n-challenge. Prepend the usual
// locations (install.sh also pins exact paths via DRAMADRILL_* env vars).
const EXTRA_BIN_DIRS = [
  process.env.DRAMADRILL_DENO && path.dirname(process.env.DRAMADRILL_DENO),
  path.join(os.homedir(), '.deno', 'bin'),
  path.join(os.homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
].filter(Boolean);
process.env.PATH = [...EXTRA_BIN_DIRS, process.env.PATH || ''].join(path.delimiter);

const MAX_BYTES = 24.5 * 1024 * 1024; // stay safely under Whisper's 25MB limit
const CHUNK_SECONDS = 10 * 60;        // 10-minute Whisper chunks
const HEARTBEAT_MS = 8000;            // keep the MV3 service worker alive

// Downloaded audio is kept here (dramadrill/audio/) so it can be inspected
// after a run — deliberately NOT the OS temp dir, and deliberately not deleted.
const AUDIO_DIR = path.join(__dirname, '..', 'audio');
fs.mkdirSync(AUDIO_DIR, { recursive: true });

// Generated lessons/quizzes are mirrored to files here (dramadrill/lessons/) —
// the source of truth stays in the extension's IndexedDB, but it's handy to have
// the raw JSON on disk.
const LESSONS_DIR = path.join(__dirname, '..', 'lessons');
fs.mkdirSync(LESSONS_DIR, { recursive: true });

// ── Native messaging wire format ────────────────────────────────────────────
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

const progress = (stage, detail) => send({ type: 'progress', stage, detail });

// ── Tool detection ──────────────────────────────────────────────────────────
// YouTube extraction moves fast, so we prefer a yt-dlp we control over whatever a
// distro shipped (Debian/Mint's apt build is often a year+ stale and can't fetch
// YouTube at all). Resolution order: path pinned by install.sh → the binary we
// bundled under native-host/bin → PATH → the `yt_dlp` python module.
function resolveYtDlp() {
  const ok = (cmd, pre = []) => { try { return spawnSync(cmd, [...pre, '--version']).status === 0; } catch (_) { return false; } };
  const pinned = process.env.DRAMADRILL_YTDLP;
  if (pinned && fs.existsSync(pinned) && ok(pinned)) return { cmd: pinned, pre: [] };
  const bundled = path.join(__dirname, 'bin', 'yt-dlp');
  if (fs.existsSync(bundled) && ok(bundled)) return { cmd: bundled, pre: [] };
  if (ok('yt-dlp')) return { cmd: 'yt-dlp', pre: [] };
  if (ok('python3', ['-m', 'yt_dlp'])) return { cmd: 'python3', pre: ['-m', 'yt_dlp'] };
  return null;
}

function hasTool(cmd, args = ['-version']) {
  try { return spawnSync(cmd, args).status === 0; } catch (_) { return false; }
}

// First line of `<cmd> <args>` output (its version), or null if it isn't runnable.
function toolVersion(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    if (r.status !== 0) return null;
    return ((r.stdout || r.stderr || '').trim().split('\n')[0] || '').trim() || null;
  } catch (_) { return null; }
}

// YouTube's n-challenge can only be solved by an external JS runtime: Deno (≥2.3,
// auto-detected + preferred by yt-dlp) or Node ≥22. Our helper's own Node may be
// 18, so Deno is the reliable choice. Returns the usable runtime, or null.
function detectJsRuntime() {
  const deno = toolVersion('deno', ['--version']); // "deno 2.x.y (...)"
  if (deno) return { name: 'deno', version: deno.replace(/^deno\s+/, ''), usable: true };
  const node = toolVersion('node', ['--version']); // "v22.1.0"
  if (node) {
    const major = parseInt(node.replace(/^v/, ''), 10);
    return { name: 'node', version: node.replace(/^v/, ''), usable: major >= 22 };
  }
  return null;
}

// YouTube needs browser cookies (bot-detection) + a JS runtime (n-challenge), so
// it stays a special case for cookies/captions below. The (?:^|//|.) anchor keeps
// a bare host (vimeo.com), a subdomain (www.vimeo.com), and the scheme boundary
// (//vimeo.com) all matching, without matching e.g. notyoutube.com.
const isYouTube = (u) => /(?:^|\/\/|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)/i.test(u || '');

// Sites yt-dlp has a first-class extractor for: we were handed the *page* URL, so
// yt-dlp's own downloader does the work. Mirror of extractorSourceUrl's host list
// in the extension (popup.js / content.js) — keep in sync.
const isExtractorSite = (u) => isYouTube(u) ||
  /(?:^|\/\/|\.)(dailymotion\.com|dai\.ly|vimeo\.com|bilibili\.com|nicovideo\.jp|ok\.ru|odnoklassniki\.ru|vk\.com|vkvideo\.ru)/i.test(u || '');

function detectTools() {
  const yt = resolveYtDlp();
  const js = detectJsRuntime();
  return {
    ffmpeg: hasTool('ffmpeg', ['-version']),
    ffprobe: hasTool('ffprobe', ['-version']),
    ytDlp: !!yt,
    ytDlpVersion: yt ? toolVersion(yt.cmd, [...yt.pre, '--version']) : null,
    jsRuntime: js ? js.name : null,
    jsRuntimeVersion: js ? js.version : null,
    // YouTube only works with an up-to-date yt-dlp AND a usable JS runtime for the
    // n-challenge; HLS/DASH sites need neither, hence a separate flag.
    youtubeReady: !!(yt && js && js.usable),
  };
}

// ── Child-process helper ────────────────────────────────────────────────────
const activeProcs = new Set();

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    activeProcs.add(proc);
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', (e) => { activeProcs.delete(proc); reject(e); });
    proc.on('close', (code) => {
      activeProcs.delete(proc);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-300)}`));
    });
  });
}

function killActive() {
  for (const proc of activeProcs) { try { proc.kill('SIGTERM'); } catch (_) {} }
  activeProcs.clear();
}

// ── Pipeline steps ──────────────────────────────────────────────────────────
async function downloadAudio(ytDlp, hlsUrl, outPath, audioLang) {
  const args = [...ytDlp.pre, '-x', '--audio-format', 'mp3', '--audio-quality', '0'];

  if (isExtractorSite(hlsUrl)) {
    // yt-dlp-native site, handed the page URL: use yt-dlp's OWN downloader, not
    // ffmpeg. yt-dlp sends the required headers/cookies (and, on YouTube, deciphers
    // the `n` throttling param); handing ffmpeg the raw CDN URL loses those and
    // 403s. So NO --downloader/--hls-use-mpegts here. YouTube additionally needs
    // browser cookies to get past bot-detection.
    args.push('--no-playlist', '--force-ipv4', '--retries', '3', '-f', 'bestaudio/best');
    if (isYouTube(hlsUrl)) args.push('--cookies-from-browser', 'chrome');
  } else {
    // HLS/DASH sites: ffmpeg as the downloader handles segmented streams.
    args.push(
      '--downloader', 'ffmpeg', '--hls-use-mpegts',
      '--no-playlist', '--no-check-certificates', '--force-ipv4', '--retries', '3',
    );
    // DASH manifests (e.g. multi-dub) carry several audio tracks — prefer the one
    // whose language matches, then fall back to best. Single-track HLS is
    // unaffected by the /bestaudio/best tail.
    if (audioLang) {
      args.push('-f', `bestaudio[language^=${audioLang}]/ba[language^=${audioLang}]/bestaudio/best`);
    }
  }
  args.push('-o', outPath, hlsUrl);
  await run(ytDlp.cmd, args);
}

// Fetch YouTube's own English captions (manual preferred over auto) via yt-dlp as
// optional translation context for Claude. Returns { raw, cues } or null on any
// failure — captions are never required for a lesson.
async function fetchYouTubeEnglishSrt(ytDlp, videoUrl) {
  const base = path.join(AUDIO_DIR, `subs_${Date.now()}`);
  try {
    await run(ytDlp.cmd, [
      ...ytDlp.pre,
      '--skip-download',
      '--write-subs', '--write-auto-subs',
      '--sub-langs', 'en.*',
      '--convert-subs', 'srt',
      '--cookies-from-browser', 'chrome',
      '--no-playlist', '--force-ipv4',
      '-o', base, videoUrl,
    ]);
  } catch (_) { return null; }
  // yt-dlp writes `<base>.<lang>.srt` (e.g. subs_123.en.srt / .en-orig.srt).
  const dir = path.dirname(base);
  const prefix = path.basename(base);
  let file = null;
  try {
    const cands = (await fsp.readdir(dir))
      .filter((f) => f.startsWith(prefix) && f.endsWith('.srt'))
      // Prefer a manual `.en.srt` over auto-generated variants.
      .sort((a, b) => (/\.en\.srt$/i.test(b) ? 1 : 0) - (/\.en\.srt$/i.test(a) ? 1 : 0));
    if (cands.length) file = path.join(dir, cands[0]);
  } catch (_) {}
  if (!file) return null;
  try {
    const raw = await fsp.readFile(file, 'utf8');
    return { raw, cues: parseSrt(raw) };
  } catch (_) {
    return null;
  } finally {
    await fsp.rm(file, { force: true }).catch(() => {});
  }
}

async function ensureUnder25MB(filePath) {
  const { size } = await fsp.stat(filePath);
  if (size <= MAX_BYTES) return filePath;

  const small = filePath.replace(/\.mp3$/, '_128k.mp3');
  await run('ffmpeg', ['-y', '-i', filePath, '-b:a', '128k', small]);
  const s2 = (await fsp.stat(small)).size;
  if (s2 <= MAX_BYTES) { await fsp.rm(filePath, { force: true }); return small; }

  const mono = filePath.replace(/\.mp3$/, '_96k_mono.mp3');
  await run('ffmpeg', ['-y', '-i', filePath, '-ac', '1', '-b:a', '96k', mono]);
  await fsp.rm(filePath, { force: true });
  await fsp.rm(small, { force: true });
  return mono;
}

function getAudioDuration(filePath) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ]);
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve(parseFloat(out.trim()));
      else reject(new Error('ffprobe failed'));
    });
  });
}

// Whisper via REST (no SDK). Returns raw verbose_json.
async function whisper(audioPath, openaiKey, lang) {
  const buf = await fsp.readFile(audioPath);
  const form = new FormData();
  form.append('file', new Blob([buf]), path.basename(audioPath));
  form.append('model', 'whisper-1');
  if (lang) form.append('language', lang);
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'segment');

  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${openaiKey}` },
    body: form,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Whisper ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

function segmentsToArray(segments, offset = 0) {
  return (segments || [])
    .map((s) => ({ start: s.start + offset, end: s.end + offset, text: (s.text || '').trim() }))
    .filter((s) => s.text);
}

// Whisper reports the detected language as an English name; its `language`
// request param wants an ISO-639-1 code. Used to lock every chunk to the
// language detected by the middle-of-episode probe below.
const NAME_TO_ISO = { japanese: 'ja', korean: 'ko', chinese: 'zh', english: 'en' };

const PROBE_SECONDS = 90;

// Detect the spoken language from a short, dialogue-heavy slice taken from the
// MIDDLE of the episode. Dramas routinely open on music / vocals, and Whisper's
// language auto-detect only reads the opening seconds of whatever it's given —
// so detecting off chunk 0 (or the whole file) mislabels e.g. Japanese audio as
// "english". Returns Whisper's language name (e.g. "japanese"), or null on any
// failure so the caller can fall back to per-chunk auto-detect.
async function detectLanguageFromMiddle(audioPath, openaiKey, duration) {
  let probePath = audioPath;
  let temp = null;
  try {
    if (duration > PROBE_SECONDS) {
      const start = Math.max(0, duration / 2 - PROBE_SECONDS / 2);
      temp = audioPath.replace(/\.mp3$/, '_probe.mp3');
      await run('ffmpeg', [
        '-y', '-i', audioPath,
        '-ss', String(start), '-t', String(PROBE_SECONDS),
        '-c:a', 'libmp3lame', '-b:a', '128k', temp,
      ]);
      probePath = temp;
    }
    progress('transcribe', 'Detecting language…');
    const r = await whisper(probePath, openaiKey, null);
    return r.language || null;
  } catch (_) {
    return null;
  } finally {
    if (temp) await fsp.rm(temp, { force: true }).catch(() => {});
  }
}

// Returns { cues, language }. `lang` (ISO code) may be null — in that case the
// language is detected from a middle slice (see detectLanguageFromMiddle) and
// used as the hint for every chunk; `language` is its detected name.
async function transcribeAudio(audioPath, openaiKey, lang) {
  const duration = await getAudioDuration(audioPath);

  // Auto mode: pin the language from a dialogue-heavy middle slice, not the
  // (often musical) intro, then lock every chunk to it. An explicit `lang` hint
  // skips the probe.
  let hint = lang;             // ISO hint for Whisper
  let detected = null;         // Whisper's language name
  if (!hint) {
    detected = await detectLanguageFromMiddle(audioPath, openaiKey, duration);
    if (detected) hint = NAME_TO_ISO[String(detected).toLowerCase()] || null;
  }

  if (duration <= CHUNK_SECONDS) {
    progress('transcribe', 'Transcribing audio…');
    const r = await whisper(audioPath, openaiKey, hint);
    return { cues: segmentsToArray(r.segments, 0), language: detected || r.language || lang };
  }

  const numChunks = Math.ceil(duration / CHUNK_SECONDS);
  const all = [];
  const chunkPaths = [];
  try {
    for (let i = 0; i < numChunks; i++) {
      const offset = i * CHUNK_SECONDS;
      const chunkPath = audioPath.replace(/\.mp3$/, `_chunk${i}.mp3`);
      chunkPaths.push(chunkPath);
      await run('ffmpeg', [
        '-y', '-i', audioPath,
        '-ss', String(offset), '-t', String(CHUNK_SECONDS),
        '-c:a', 'libmp3lame', '-b:a', '128k', chunkPath,
      ]);
      progress('transcribe', `Transcribing part ${i + 1}/${numChunks}…`);
      const r = await whisper(chunkPath, openaiKey, hint);
      // Probe failed → fall back to the first chunk's own detection.
      if (!detected) detected = r.language || null;
      all.push(...segmentsToArray(r.segments, offset));
    }
  } finally {
    for (const p of chunkPaths) await fsp.rm(p, { force: true });
  }
  return { cues: all, language: detected || lang };
}

function parseSrt(text) {
  const cues = [];
  const parseTs = (t) => {
    const [hms, ms] = t.replace(',', '.').split('.');
    const [h, m, s] = hms.split(':').map(Number);
    return h * 3600 + m * 60 + s + Number('0.' + (ms || '0'));
  };
  for (const block of text.trim().split(/\n\s*\n/)) {
    const lines = block.trim().split('\n');
    const timeLine = lines.find((l) => l.includes('-->'));
    if (!timeLine) continue;
    const [rawStart, rawEnd] = timeLine.split('-->').map((s) => s.trim());
    const body = lines.slice(lines.indexOf(timeLine) + 1).filter(Boolean).join(' ').trim();
    if (body) cues.push({ start: parseTs(rawStart), end: parseTs(rawEnd.split(' ')[0]), text: body });
  }
  return cues;
}

async function fetchEnglishSrt(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`SRT fetch failed: ${res.status}`);
  const raw = await res.text();
  return { raw, cues: parseSrt(raw) };
}

// ── Transcribe request handler ──────────────────────────────────────────────
async function handleTranscribe({ hlsUrl, audioLang, openaiKey, englishSrtUrl }) {
  if (!hlsUrl) throw new Error('hlsUrl required');
  if (!openaiKey) throw new Error('openaiKey required');
  const ytDlp = resolveYtDlp();
  if (!ytDlp) throw new Error('yt-dlp not found — install it and reload.');

  // 'auto' / absent → no yt-dlp track filter, no Whisper hint (auto-detect).
  const lang = audioLang && audioLang !== 'auto' ? audioLang : null;
  const rawPath = path.join(AUDIO_DIR, `ep_${Date.now()}.mp3`);
  // The final mp3 (audioPath) is kept in AUDIO_DIR for inspection; only the
  // transient container .mp4 is cleaned up (resized copies + chunks delete
  // themselves as they go).
  let audioPath = rawPath;
  const transient = [rawPath.replace(/\.mp3$/, '.mp4')];

  try {
    progress('download', 'Downloading audio…');
    await downloadAudio(ytDlp, hlsUrl, rawPath, lang);

    // yt-dlp may emit .mp3 or (container-dependent) .mp4 — normalise to mp3.
    if (!fs.existsSync(audioPath)) {
      const mp4 = rawPath.replace(/\.mp3$/, '.mp4');
      if (fs.existsSync(mp4)) {
        progress('download', 'Extracting audio…');
        await run('ffmpeg', ['-y', '-i', mp4, '-vn', '-acodec', 'libmp3lame', '-b:a', '192k', rawPath]);
        await fsp.rm(mp4, { force: true });
      } else {
        throw new Error('yt-dlp produced no output file');
      }
    }

    audioPath = await ensureUnder25MB(audioPath);

    const { cues, language } = await transcribeAudio(audioPath, openaiKey, lang);

    let englishCues = [], englishSrtRaw = '';
    if (englishSrtUrl) {
      progress('subtitles', 'Fetching English subtitles…');
      try {
        const srt = await fetchEnglishSrt(englishSrtUrl);
        englishCues = srt.cues;
        englishSrtRaw = srt.raw;
      } catch (e) {
        // English context is optional — don't fail the whole job over it.
        progress('subtitles', `English subtitles skipped (${e.message})`);
      }
    } else if (isYouTube(hlsUrl)) {
      // No subtitle URL from the page — pull YouTube's own English captions.
      progress('subtitles', 'Fetching English subtitles…');
      const srt = await fetchYouTubeEnglishSrt(ytDlp, hlsUrl);
      if (srt) { englishCues = srt.cues; englishSrtRaw = srt.raw; }
      else progress('subtitles', 'No English subtitles found');
    }

    send({ type: 'result', cues, detectedLang: language, englishCues, englishSrtRaw });
  } finally {
    // Keep the final mp3 (audioPath); drop only transient intermediates.
    for (const f of transient) {
      if (f !== audioPath) await fsp.rm(f, { force: true }).catch(() => {});
    }
    process.stderr.write(`[dramadrill] audio kept at ${audioPath}\n`);
  }
}

// Write a generated lesson to dramadrill/lessons/<name>.json.
async function handleSaveLesson({ name, data }) {
  const safe = String(name || `lesson_${Date.now()}`).replace(/[^a-z0-9_.-]/gi, '_');
  const outPath = path.join(LESSONS_DIR, `${safe}.json`);
  await fsp.writeFile(outPath, JSON.stringify(data ?? {}, null, 2));
  process.stderr.write(`[dramadrill] lesson saved to ${outPath}\n`);
  send({ type: 'saved', path: outPath });
}

// ── Dispatch ────────────────────────────────────────────────────────────────
let busy = false;

async function dispatch(msg) {
  if (!msg || !msg.action) return;

  if (msg.action === 'ping') {
    send({ type: 'pong', tools: detectTools() });
    return;
  }

  if (msg.action === 'save_lesson') {
    try { await handleSaveLesson(msg); }
    catch (err) { send({ type: 'error', message: String((err && err.message) || err) }); }
    return;
  }

  if (msg.action === 'transcribe') {
    if (busy) { send({ type: 'error', message: 'A transcription is already running.' }); return; }
    busy = true;
    const heartbeat = setInterval(() => send({ type: 'progress', detail: 'heartbeat' }), HEARTBEAT_MS);
    try {
      await handleTranscribe(msg);
    } catch (err) {
      killActive();
      send({ type: 'error', message: String((err && err.message) || err) });
    } finally {
      clearInterval(heartbeat);
      busy = false;
    }
    return;
  }
}

// ── stdin frame reader (long-lived) ─────────────────────────────────────────
let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  // Drain every complete frame currently buffered.
  while (buffer.length >= 4) {
    const len = buffer.readUInt32LE(0);
    if (buffer.length < 4 + len) break;
    const body = buffer.subarray(4, 4 + len);
    buffer = buffer.subarray(4 + len);
    let msg;
    try { msg = JSON.parse(body.toString('utf8')); } catch (_) { continue; }
    dispatch(msg);
  }
});

// Port closed by Chrome → nothing left to do.
process.stdin.on('end', () => { killActive(); process.exit(0); });
process.on('SIGTERM', () => { killActive(); process.exit(0); });
