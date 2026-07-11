/**
 * lesson.js — vocabulary lesson plan generation, running inside the extension's
 * service worker. Language-agnostic: the per-language specifics (tutor prompt,
 * reading concept, proficiency framework/levels) come from languages.js.
 *
 * Two providers, chosen by which key is present: **Claude** (Anthropic) when an
 * Anthropic key is set, otherwise **OpenAI** (the same key you already need for
 * Whisper). So an Anthropic key is optional. Keys live in chrome.storage.local
 * (`dramadrill_anthropic_key` / `dramadrill_openai_key`); MV3 service-worker
 * fetches to both APIs are allowed by host_permissions (`<all_urls>`), and the
 * `anthropic-dangerous-direct-browser-access` header is required for the
 * browser-context Anthropic call.
 */
import { LANGUAGES, levelPrompt } from './languages.js';

const ANTHROPIC_MODEL = 'claude-sonnet-4-6';
const OPENAI_MODEL = 'gpt-5.6-luna';

function buildBilingualTranscript(targetCues, englishCues) {
  return targetCues.map((jCue) => {
    const overlapping = englishCues.filter((e) => e.start < jCue.end && e.end > jCue.start);
    const enText = overlapping.map((e) => e.text).join(' ').trim() || '';
    const mm = String(Math.floor(jCue.start / 60)).padStart(2, '0');
    const ss = String(Math.floor(jCue.start % 60)).padStart(2, '0');
    const en = enText ? ` → ${enText}` : '';
    return `[${mm}:${ss}] ${jCue.text}${en}`;
  }).join('\n');
}

function buildSystemPrompt(lang) {
  return `You are a ${lang.name} language tutor specializing in drama vocabulary.

Given a bilingual transcript (${lang.name} with English translation) from a ${lang.name} TV drama, select vocabulary words and phrases that are valuable for a learner at the specified ${lang.framework} level to study. For each word, generate an interactive learning engagement so the learner can be quizzed while watching.

Focus on:
- Words that appear naturally in the drama (not textbook examples)
- Vocabulary the learner will hear again in similar dramas
- Words that unlock comprehension of the scene's emotional meaning
- Skip names, sound effects, and filler words (${lang.fillers}, etc.)

## Engagement types

Currently only one engagement type exists: vocab_quiz.

### vocab_quiz
A multiple-choice "which word did you hear?" quiz. The learner hears the word in the drama and must pick the correct answer from 4 options.

Distractor rules:
1. Always exactly 3 distractors (4 options total, exactly 1 marked correct: true)
2. Distractors must be at the same ${lang.framework} level as the target word
3. Every option must have a completely different reading — no two options should share the same or similar-sounding reading. A learner must be able to distinguish all 4 by ear.
4. Choose distractors that are plausible for the scene context — other common verbs, nouns, or adjectives the learner has likely encountered, but clearly different words
5. Shuffle the correct answer randomly among the 4 positions (do not always put it first)

The "reading" field is ${lang.readingLabel}.

Return a JSON array with this exact structure (no markdown, raw JSON only):
${lang.exampleJson}

Rules:
- timestamp is the start time in seconds (float)
- Select 15-25 words depending on episode length
- Only include words appropriate for the specified level
- Order by timestamp (chronological)
- Every entry must have engagement_type and engagement fields

## Distribution
Spread your selections across the whole episode rather than front-loading the opening minutes. Use the [mm:ss] timestamps to keep coverage reasonably even from start to finish.`;
}

// Strip any ```json fences and parse the model's reply into a plan array.
function parsePlan(raw) {
  const json = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '');
  try {
    return JSON.parse(json);
  } catch (e) {
    throw new Error('Model returned non-JSON: ' + raw.slice(0, 200));
  }
}

// Claude (Anthropic Messages API). Returns the raw reply text. Uses prompt
// caching on the system prompt + transcript.
async function callAnthropic(systemPrompt, transcript, userPrompt, apiKey, signal) {
  let res;
  try {
    res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: 8192,
        system: [
          { type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: `BILINGUAL TRANSCRIPT:\n\n${transcript}`, cache_control: { type: 'ephemeral' } },
        ],
        messages: [{ role: 'user', content: userPrompt }],
      }),
    });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('cancelled');
    throw new Error(`Could not reach Anthropic API: ${e.message}`);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (res.status === 401) throw new Error('Anthropic API rejected the key (401) — check your API key in Settings.');
    throw new Error(`Anthropic API error ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  if (data.stop_reason === 'refusal') throw new Error('Claude declined to generate this lesson.');
  const usage = data.usage || {};
  console.log(`[lesson] claude tokens — input: ${usage.input_tokens} (cache_read: ${usage.cache_read_input_tokens ?? 0}), output: ${usage.output_tokens}`);
  return (data.content?.[0]?.text || '').trim();
}

// OpenAI (Chat Completions). Returns the raw reply text. Used as the fallback
// when no Anthropic key is set — reuses the Whisper key.
async function callOpenAI(systemPrompt, transcript, userPrompt, apiKey, signal) {
  let res;
  try {
    res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        // gpt-5.6-luna is a reasoning model: cap is `max_completion_tokens` (not
        // `max_tokens`), and it counts reasoning + output tokens, so leave ample
        // headroom above the ~15-25 item JSON array. `temperature` is fixed on
        // reasoning models, so we don't send it.
        max_completion_tokens: 16384,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `BILINGUAL TRANSCRIPT:\n\n${transcript}\n\n${userPrompt}` },
        ],
      }),
    });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('cancelled');
    throw new Error(`Could not reach OpenAI API: ${e.message}`);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (res.status === 401) throw new Error('OpenAI API rejected the key (401) — check your API key in Settings.');
    throw new Error(`OpenAI API error ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const usage = data.usage || {};
  console.log(`[lesson] openai tokens — input: ${usage.prompt_tokens}, output: ${usage.completion_tokens}`);
  return (data.choices?.[0]?.message?.content || '').trim();
}

// Generate a lesson plan. Prefers Claude when an Anthropic key is present;
// otherwise falls back to OpenAI (the key you already need for Whisper), so an
// Anthropic key is optional. `targetCues` are the Whisper cues in the learning
// language; `englishCues` are optional translation context. `keys` =
// { anthropic, openai }. `language` is a LANGUAGES key (default japanese).
export async function generateLessonPlan(targetCues, englishCues, level, keys, language = 'japanese', signal = undefined) {
  const lang = LANGUAGES[language] || LANGUAGES.japanese;
  const levelDesc = levelPrompt(language, level);
  if (!levelDesc) throw new Error(`Unknown ${lang.framework} level: ${level}`);

  const anthropicKey = keys?.anthropic;
  const openaiKey = keys?.openai;
  if (!anthropicKey && !openaiKey) throw new Error('No API key set — add an Anthropic or OpenAI key in the extension Settings.');

  const transcript = buildBilingualTranscript(targetCues, englishCues);
  const lastCueEnd = Math.max(
    0,
    ...targetCues.map((c) => c.end || 0),
    ...englishCues.map((c) => c.end || 0),
  );
  const durationMin = Math.max(1, Math.round(lastCueEnd / 60));
  const systemPrompt = buildSystemPrompt(lang);
  const userPrompt = `Select vocabulary for a ${levelDesc} learner. This episode runs about ${durationMin} minutes — spread your selections across the full runtime, not just the opening. Return only a JSON array, no markdown.`;

  const provider = anthropicKey ? 'claude' : 'openai';
  console.log(`[lesson] generating ${lang.name} ${level} plan via ${provider} — transcript ${transcript.length} chars, runtime ~${durationMin} min`);

  const raw = anthropicKey
    ? await callAnthropic(systemPrompt, transcript, userPrompt, anthropicKey, signal)
    : await callOpenAI(systemPrompt, transcript, userPrompt, openaiKey, signal);
  return parsePlan(raw);
}
