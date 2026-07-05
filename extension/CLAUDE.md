# DramaDrill Extension

Manifest V3 Chrome extension that transcribes a streaming episode's **audio** into
the language you're learning, turns it into a vocabulary lesson, and runs an in-page
quiz during playback.

**Languages:** Japanese (JLPT), Mandarin Chinese (HSK), and Korean (TOPIK). The
per-language config (tutor prompt, "reading" = furigana/pinyin/romanization,
proficiency framework + levels) lives in `background/languages.js`, which is the
single source of truth; classic-script UIs read it via the `GET_LANGUAGES` message.
Whisper is told the language via the episode's `audio_lang` ISO code.

**Lessons are only ever built from Whisper-transcribed audio.** On-screen subtitles
are English translations, not the target language, so the extension never uses them
as a lesson source. (An English subtitle track, when present, is used only as
*translation context* to help Claude — never as the target-language content.)

**Extension-only architecture — there is no server.** Everything that used to run
in the old server now lives here:

- **Storage** → a Dexie / IndexedDB database owned by the service worker.
- **Lesson generation** → Claude, called directly from the service worker.
- **Audio transcription** → a small **native messaging helper** (`../native-host/`)
  that runs yt-dlp / ffmpeg / Whisper, which a browser can't. Required — it's the
  only path to a lesson. Everything else is in-browser.

API keys are entered in the options page and kept in `chrome.storage.local`; they
are sent directly to Anthropic / OpenAI. This is intentional for an open-source,
load-unpacked, dev-mode tool with no backend of its own — it is **not** suitable
for a Chrome Web Store release (see `../docs/distribution-options.md`).

## Project direction

**A free, open-source, personal learning tool — not a business.** Decided in
`../docs/distribution-options.md` (2026-06-26) and built out on 2026-07-01. The short version:

- **Why audio + yt-dlp/Whisper, in the browser.** Every worthwhile drama platform is
  DRM'd (Widevine/PlayReady), so the audio can't be transcribed there, and the
  translation-first platforms rarely carry same-language subtitles. The only place a
  *transcribe-the-audio* lesson generator works on a deep drama catalog is non-DRM
  HLS. So the tool transcribes the audio of whatever's in the current tab. Keeping it
  as a **browser extension** (rather than a desktop/Tauri app that downloads files) is
  deliberate: you still go to the site and watch in the normal player — DramaDrill just
  lays your language-learning tools on top of what you'd be watching anyway.
- **No monetization — at all.** No ads, no credits, no Pro tier. Even indirect
  monetization is off the table (the lessons derive from copyrighted audio). The repo
  stays a free/open artifact. See the decision log for the legal reasoning.
- **Site-agnostic by design.** The manifest uses `<all_urls>` with no hardcoded
  domains; it works on any non-DRM stream the user can already access. It does not
  bundle, host, or link to any content.
- **Cross-promotes SeeSayTutor, doesn't monetize DramaDrill.** The one allowed "business"
  angle is a soft funnel to my separate iOS app **SeeSayTutor** (`~/Sites/seesaytutor`
  — a visual/audio conversational language tutor): *if this free tool helps, talk to a
  real tutor experience on iOS.* DramaDrill itself earns nothing.

If revisiting distribution or monetization, **read `../docs/distribution-options.md` first** —
the DRM wall and the "why paywalling is the dangerous move" analysis live there.

## Loading the extension

No build step. Load unpacked directly from this folder:
- Chrome → `chrome://extensions` → Enable Developer mode → Load unpacked → select this folder
- After any JS/JSON change: hit the reload button on the extensions page

On first install the options page opens to its **Setup** tab
(`options/options.html?panel=setup`), which walks through the three required steps:
paste an **OpenAI API key** (Whisper — the primary key, audio transcription), install
the **native helper**, and paste an **Anthropic API key** (Claude — lesson
generation). The Setup tab shows the running extension's ID (`chrome.runtime.id`) and
the exact `./install.sh <ID>` command to copy, plus a live helper-status check.

## Architecture

Two-script content injection pattern required by MV3:

- `content/content.js` — **isolated world** (Chrome API access). Injects
  `injected.js`, observes the DOM / `<track>` elements for subtitles, runs lesson
  mode, and talks to the service worker via `chrome.runtime` messages.
- `content/injected.js` — **main/page world** (`window`, `fetch`, `XHR`).
  Monkey-patches fetch/XHR to intercept caption + video requests, reports via
  `CustomEvent('dramadrill:detected')`. (Unchanged by the server removal.)
- `background/service-worker.js` — **ES module** service worker. The "backend":
  owns the database and routes every message (see below). Imports the modules under
  `background/`.
- `popup/popup.html` + `popup.js` — detected sources + a 2-step pipeline
  (get transcript → generate lesson).
- `options/options.html` + `options.js` — Settings (level, quiz mode, API keys,
  native-helper status) and a Review Lessons browser.

### `background/` modules (all ES modules)

| File | Purpose |
|------|---------|
| `db.js` | Dexie schema + data-access API (episodes / lesson_plans / quiz_attempts). |
| `lesson.js` | Claude lesson generation via `fetch` to `api.anthropic.com` (model `claude-sonnet-4-6`, prompt caching). Key from `chrome.storage.local`. |
| `lesson-cues.js` | Anchors each vocab item to its real subtitle cue by matching example text (adds `cue_start`/`cue_end`). Pure JS. |
| `vtt.js` | `parseSrt` / `parseVtt` / `parseSubtitles` — subtitle text → `[{start,end,text}]`. |
| `native.js` | `connectNative` port manager for the audio helper (`probeTools`, `transcribe`). |
| `../vendor/dexie.min.mjs` | Vendored Dexie (minified ESM). |

## Database (Dexie / IndexedDB, name `dramadrill`)

Mirrors the old SQLite tables:

- **episodes** — `++id, &url, status`. Fields: `url, title, hls_url, english_srt_url,
  english_srt, transcript` (JSON Whisper cues in the target language), `audio_lang,
  status` (`new|transcribing|ready|error`), `error_message`, timestamps. (`audio_path` is
  gone — the browser can't read local files; "replay this line" reseeks the
  `<video>` to the stored `cue_start`.)
- **lesson_plans** — `++id, [episode_id+level], episode_id`. One row per
  `(episode_id, level)`; `plan_json` is the cached Claude plan.
- **quiz_attempts** — one row per quiz answer, aggregated per word for the review page.

## Message types (→ service worker)

All resolve to `{ ok, data?, error? }`. Content/popup/options use a `sw(type, payload)` helper.

| Type | Replaces old endpoint | Purpose |
|------|-----------------------|---------|
| `DB_GET_EPISODE` | `GET /episode?url=` | Look up (optionally create) an episode by URL |
| `DB_UPDATE_EPISODE` | `POST /episode/update` | Patch episode fields (`language`→`audio_lang`) |
| `DB_GET_LESSON` | `GET /episode/:id/lesson/:level` | Cached lesson plan |
| `DB_LIST_EPISODES` | `GET /episodes?level=` | Episodes with a plan at a level |
| `DB_GET_STATS` | `GET /episode/:id/stats` | Per-word accuracy |
| `DB_RECORD_ATTEMPT` | `POST /episode/attempt` | Record one quiz answer |
| `DB_RESET_EPISODE` / `DB_DELETE_EPISODE` | reset / delete | Review management |
| `PIPELINE_TRANSCRIBE_AUDIO` | `POST /episode/transcribe` | Drive the native helper (audio → Whisper); streams `PIPELINE_PROGRESS` broadcasts |
| `LESSON_GENERATE` | `POST /episode/lesson` | Claude lesson + cue anchoring + cache |
| `NATIVE_PROBE` | — | Is the helper installed / which tools present |
| `FETCH_URL`, `OPEN_OPTIONS` | (kept) | Remote fetch / open options |

`content.js ↔ popup.js` still uses `GET_STATE`, `VIDEO_SEEK/PAUSE/PLAY/TEST`, `SHOW_OVERLAY`.

## How a lesson is made

1. **Transcribe the audio (native helper).** The popup detects the video stream
   (`selectVideoStream`) and an optional English subtitle URL (`selectEnglishSource`,
   context only) and sends `PIPELINE_TRANSCRIBE_AUDIO`. The service worker opens a
   `connectNative` port to `com.dramadrill.tutor`, which runs yt-dlp → ffmpeg → Whisper
   and streams progress back (only cue JSON crosses the pipe — never the audio). The
   service worker owns the port so the job survives the popup closing; a keepalive
   alarm + the helper's ~8s heartbeats keep the MV3 worker alive. Japanese cues +
   status `ready` are stored in the DB.
2. **Generate the lesson.** `LESSON_GENERATE` builds the bilingual transcript
   (Whisper Japanese + any English context), sends it to Claude, anchors items to
   cues, and caches the plan.

There is deliberately **no** path that builds a lesson from on-screen subtitles.

## Lesson mode

On load (and on SPA navigation) `content.js` calls `initLessonMode()`:
1. Reads `dramadrill_level`, `dramadrill_quiz_mode` from `chrome.storage.local`.
2. `DB_GET_EPISODE` for the current URL; needs `status === 'ready'`.
3. Backfills the episode `title` from the page if missing (`DB_UPDATE_EPISODE`).
4. `DB_GET_LESSON` for the level; attaches a `timeupdate` listener to `<video>`.
5. At `item.cue_end` (fallback `item.timestamp + 5s`) shows the quiz overlay.
   Answers are recorded via `DB_RECORD_ATTEMPT` (fire-and-forget).

Quiz modes (`dramadrill_quiz_mode`): `minimal` (transparent corner overlay, no pause)
and `classic` (pauses, full-screen). Overlay styling is inline JS (no CSS files).

## Storage keys (`chrome.storage.local`)

| Key | Values | Purpose |
|-----|--------|---------|
| `dramadrill_language` | `'japanese'` \| `'korean'` \| `'chinese'` | Active language (default for transcribing) |
| `dramadrill_levels` | `{ japanese:'n3', korean:'topik3', chinese:'hsk3' }` | Per-language level (JLPT/TOPIK/HSK). Migrated from the old single `dramadrill_level`. |
| `dramadrill_quiz_mode` | `'minimal'` \| `'classic'` | Quiz overlay style |
| `dramadrill_anthropic_key` | string | Anthropic API key (lessons) |
| `dramadrill_openai_key` | string | OpenAI API key (audio transcription) |
| `dramadrill_theme` | `'light'` \| `'dark'` | UI theme for options + popup (default `light`; toggled top-right of the options page) |

The `transcript` column holds the Whisper cues in whatever the episode's language
is. The level to use for a page is chosen by the episode's own `audio_lang` (so a
Korean show uses your TOPIK level even if Japanese is the active language), falling
back to the active language + its default level.

## Target sites

- **YouTube** — DOM overlay captions, timedtext intercept.
- **kisskh.co** — XHR-fetched VTT/SRT intercepted in the main world (HLS `.m3u8`).

### viki.com — NOT supported (DRM)

Viki content is Widevine/PlayReady DRM-protected, so yt-dlp can't fetch the audio,
and Viki only exposes *translated* subtitle tracks (no source Japanese). The
audio→Whisper path cannot work there — investigated and dropped. General DASH/`.mpd`
detection improvements from that investigation are kept in `injected.js`/`popup.js`.

## Key constraints

- `injected.js` is under `web_accessible_resources` — required so `content.js` can inject it.
- Content scripts are plain vanilla JS (no imports). Only the service worker uses
  ES-module imports (Dexie, the `background/` modules).
- `content.js` runs at `document_start` on all URLs.
- Overlay styling is inline JS (`Object.assign(el.style, {...})`) — no external CSS.
