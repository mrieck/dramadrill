# DramaDrill

**Learn a language from the shows you already want to watch.**

You retain words you *hear in context* far better than words on a flashcard. DramaDrill
turns any video you're watching — a K-drama, a J-vlog, a Chinese variety show — into a
personalized vocabulary lesson, then quizzes you *at the exact moment each word is spoken*.
It's comprehensible input and active recall in the same sitting, built on top of whatever
you'd be watching anyway.

Bring your own OpenAI key, load the extension, hit play. That's it.

<p align="center">
  <img src="docs/images/quiz-overlay.png" alt="DramaDrill quiz card playing over a YouTube video" width="720">
  <br>
  <em>A quiz card appears over the player, timed to the line being spoken — on YouTube or any supported site.</em>
</p>

---

## Why it's different

- **It listens to the real audio.** DramaDrill transcribes the actual spoken dialogue with
  Whisper — not fan subtitles (which are English translations, not the target language). You
  learn the words the characters actually say.
- **Quizzes are timed to the dialogue.** Vocab cards pop up over the player right as the word
  is spoken, so the meaning lands while the scene is still fresh. Replay the line with one click.
- **It meets you at your level.** Pick your JLPT / HSK / TOPIK level and lessons are tuned to it —
  skipping words you know, surfacing the ones worth learning, with plausible multiple-choice
  distractors instead of throwaway options.
- **Language is auto-detected.** Japanese, Korean, or Chinese — DramaDrill figures out what it's
  hearing and generates the right lesson. No setup toggles.
- **Yours, locally.** No accounts, no servers, no telemetry. Your keys and your progress live in
  your browser; audio and lessons are written to local folders you can inspect.

## Languages

| Language | Framework | "Reading" shown as |
|----------|-----------|--------------------|
| Japanese | JLPT (N5–N1) | furigana |
| Mandarin Chinese | HSK (1–6) | pinyin |
| Korean | TOPIK (1–6) | romanization |

## Where it works

DramaDrill works on **any site yt-dlp has an extractor for** — including **YouTube,
Dailymotion, Vimeo, Bilibili, Niconico, OK.ru, and VK** (the last two are common homes for
full drama episodes) — plus **generic sites that serve a plain HLS (`.m3u8`) stream**, which
it picks up automatically. You watch in the normal player; DramaDrill just lays your
learning tools on top.

## How it works

```
video you're watching
   └─ yt-dlp downloads the audio ──► ffmpeg (mp3, chunked)
        └─ Whisper transcribes it, auto-detecting the language
             └─ Claude / OpenAI writes a level-appropriate vocab lesson
                  └─ quiz cards play over the video, timed to each line
```

Everything runs on your machine or straight against the APIs you hold keys for — there's no
DramaDrill backend in the middle.

## Repo layout

```
dramadrill/
├── extension/     ← load this unpacked in chrome://extensions
└── native-host/   ← Node helper for the yt-dlp/ffmpeg/Whisper audio pipeline
```

Everything you need is in this one repo — clone it once.

## Setup

**Prerequisites:** Node.js 18+ and `ffmpeg` (+`ffprobe`), on Linux or macOS, plus an OpenAI
API key (an Anthropic key is optional). The installer fetches a current **yt-dlp** into
`native-host/bin/` and installs **Deno** for you — YouTube needs an up-to-date yt-dlp *and* a
JS runtime (Deno ≥2.3 / Node ≥22), so the stale `yt-dlp` from apt/distro packages won't cut it.

1. **Clone** this repo.
2. **Load the extension.** `chrome://extensions` → enable **Developer mode** → **Load
   unpacked** → select the `extension/` folder. Copy the extension's **ID**. The Setup tab
   opens automatically and walks you through the rest.
3. **Install the native helper** (needed for the yt-dlp/ffmpeg/Whisper pipeline):
   ```sh
   cd native-host
   ./install.sh <EXTENSION_ID>
   ```
   Then reload the extension and hit **Check** on the Setup tab — it should say *Ready*.
   Details in [`native-host/README.md`](native-host/README.md).
4. **Add your API key** on the extension's Settings/Setup tab: an **OpenAI** key (Whisper +
   lessons). Optionally add an **Anthropic** key to generate lessons with Claude instead.

## Using it

1. Open a video on YouTube or any supported site.
2. Click the DramaDrill toolbar icon → **Extract audio and create lesson**.
3. Play the episode — quiz cards appear over the video at the right moments. Choose the
   answer, peek at the English if you need it, or replay the line.
4. Review your accuracy per word any time on the options page's **Review** tab.

Quiz style is up to you: **minimal** (a quiet corner card that never interrupts) or
**classic** (pauses the video until you answer).

## Notes

- **Bring your own keys.** Keys are stored in your browser (`chrome.storage.local`) and sent
  directly to OpenAI / Anthropic. No proxy, no account.
- **Local artifacts.** The native helper writes downloaded audio to `audio/` and generated
  lessons to `lessons/` (both git-ignored). Delete them anytime — they regenerate on the next
  run. The source of truth for lessons is the extension's local database.
- **Site-agnostic.** The extension uses `<all_urls>` with no hardcoded domains and bundles,
  links, or hosts no content. It only ever works on streams you can already access.

## License

[MIT](LICENSE). A personal, non-commercial project — not affiliated with any streaming platform.
