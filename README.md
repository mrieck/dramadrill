# DramaDrill

Turn what you're already watching into language drills. DramaDrill is a Chrome
(Manifest V3) extension that **transcribes a streaming episode's audio** into the
language you're learning, turns it into a vocabulary lesson (with Claude, or
OpenAI if you don't have an Anthropic key), and runs an in-page quiz over the
video during playback.

- **Languages:** Japanese (JLPT), Mandarin Chinese (HSK), Korean (TOPIK).
- **Audio-only.** Lessons are built from Whisper-transcribed *audio*, never from
  on-screen subtitles (those are English translations, not the target language).
  An English subtitle track, if present, is used only as translation context.
- **Free & open, no accounts, no server.** You bring your own **OpenAI** (Whisper)
  key; an **Anthropic** (Claude) key is optional — lessons use Claude when it's
  set, otherwise they fall back to OpenAI with the key you already have. Keys stay
  in your browser and are sent straight to those APIs. No ads, no credits, no Pro tier.
- **Files on disk.** Downloaded episode audio is kept in `audio/`, and each
  generated lesson is mirrored to `lessons/` as JSON (both git-ignored). The
  source of truth for lessons is still the extension's local database — the files
  are just there to inspect.

> **Heads up — non-DRM audio only.** DRM (Widevine/PlayReady) encrypts the audio on
> every premium/free-drama platform (Viki, Netflix, Crunchyroll, WeTV/iQIYI, NHK…),
> so the transcription pipeline **cannot** run there. It works on **non-DRM** audio:
> YouTube, podcasts, and other sites that serve unencrypted streams. This is a
> personal tool, not a product.

## Repo layout

```
dramadrill/
├── extension/     ← load this unpacked in chrome://extensions
└── native-host/   ← Node helper for the yt-dlp/ffmpeg/Whisper audio pipeline
```

Everything you need is in this one repo — clone it once.

## Setup

**Prerequisites:** Node.js 18+, `ffmpeg` (+`ffprobe`), and `yt-dlp`, on Linux or
macOS. An OpenAI API key (an Anthropic key is optional).

1. **Clone** this repo.
2. **Load the extension.** `chrome://extensions` → enable **Developer mode** →
   **Load unpacked** → select the `extension/` folder. Copy the extension's **ID**.
   The Setup tab opens automatically and walks you through the rest.
3. **Install the native helper** (needed for audio transcription):
   ```sh
   cd native-host
   ./install.sh <EXTENSION_ID>
   ```
   Then reload the extension and hit **Check** on the Setup tab — it should say
   *Ready*. Details in [`native-host/README.md`](native-host/README.md).
4. **Add your API key** on the extension's Settings/Setup tab: an **OpenAI** key
   (Whisper, audio transcription — and lesson generation if that's all you add).
   Optionally add an **Anthropic** key to generate lessons with Claude instead.

## Using it

1. Open a video on a **non-DRM** site (e.g. YouTube).
2. Click the DramaDrill toolbar icon → **Download audio + transcribe**.
3. Once transcribed, **generate a lesson** for your level.
4. Play the episode — quiz cards appear over the video at the right moments.
   Review your accuracy per word on the options page's **Review** tab.

## Notes

- **Site-agnostic:** the extension uses `<all_urls>` with no hardcoded domains and
  bundles/links/hosts no content. It only ever works on streams you can already
  access.
- **Local artifacts:** the native helper writes downloaded audio to `audio/` and
  generated lessons to `lessons/`. Neither is committed (both git-ignored); delete
  them anytime — they're regenerated on the next run.
- **Sibling project:** if this free tool helps, check out **SeeSayTutor** — a
  visual/audio conversational language tutor on iOS.

Personal, non-commercial project. Not affiliated with any streaming platform.
