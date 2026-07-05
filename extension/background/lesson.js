/**
 * lesson.js — Claude-powered vocabulary lesson plan generation, running inside
 * the extension's service worker. Language-agnostic: the per-language specifics
 * (tutor prompt, reading concept, proficiency framework/levels) come from
 * languages.js. Ported from the old server lesson.js; the Anthropic SDK
 * is replaced by a raw fetch to the Messages API.
 *
 * The API key lives in chrome.storage.local (`dramadrill_anthropic_key`). MV3
 * service-worker fetches to api.anthropic.com are allowed by host_permissions,
 * and the `anthropic-dangerous-direct-browser-access` header is required for any
 * browser-context call.
 */
import { LANGUAGES, levelPrompt } from './languages.js';

const MODEL = 'claude-sonnet-4-6';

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

// Generate a lesson plan by calling the Anthropic Messages API directly.
// `targetCues` are the Whisper cues in the learning language; `englishCues` are
// optional translation context. `language` is a LANGUAGES key (default japanese).
export async function generateLessonPlan(targetCues, englishCues, level, apiKey, language = 'japanese') {
  const lang = LANGUAGES[language] || LANGUAGES.japanese;
  const levelDesc = levelPrompt(language, level);
  if (!levelDesc) throw new Error(`Unknown ${lang.framework} level: ${level}`);
  if (!apiKey) throw new Error('No Anthropic API key set — add one in the extension Settings.');

  const bilingualTranscript = buildBilingualTranscript(targetCues, englishCues);
  const lastCueEnd = Math.max(
    0,
    ...targetCues.map((c) => c.end || 0),
    ...englishCues.map((c) => c.end || 0),
  );
  const durationMin = Math.max(1, Math.round(lastCueEnd / 60));

  console.log(`[lesson] generating ${lang.name} ${level} plan — transcript ${bilingualTranscript.length} chars, runtime ~${durationMin} min`);

  let res;
  try {
    res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 8192,
        system: [
          { type: 'text', text: buildSystemPrompt(lang), cache_control: { type: 'ephemeral' } },
          { type: 'text', text: `BILINGUAL TRANSCRIPT:\n\n${bilingualTranscript}`, cache_control: { type: 'ephemeral' } },
        ],
        messages: [
          {
            role: 'user',
            content: `Select vocabulary for a ${levelDesc} learner. This episode runs about ${durationMin} minutes — spread your selections across the full runtime, not just the opening. Return only a JSON array, no markdown.`,
          },
        ],
      }),
    });
  } catch (e) {
    throw new Error(`Could not reach Anthropic API: ${e.message}`);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (res.status === 401) throw new Error('Anthropic API rejected the key (401) — check your API key in Settings.');
    throw new Error(`Anthropic API error ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  if (data.stop_reason === 'refusal') throw new Error('Claude declined to generate this lesson.');

  const raw = (data.content?.[0]?.text || '').trim();
  const usage = data.usage || {};
  console.log(`[lesson] tokens — input: ${usage.input_tokens} (cache_read: ${usage.cache_read_input_tokens ?? 0}), output: ${usage.output_tokens}`);

  const json = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '');
  try {
    return JSON.parse(json);
  } catch (e) {
    throw new Error('Claude returned non-JSON: ' + raw.slice(0, 200));
  }
}
