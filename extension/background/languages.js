/**
 * languages.js — the single source of truth for supported learning languages.
 *
 * Whisper transcription is already language-agnostic (it takes an ISO code); this
 * config drives the parts that differ per language: the Claude tutor prompt, the
 * "reading" concept (furigana / pinyin / romanization), and the proficiency
 * framework + levels (JLPT / HSK / TOPIK).
 *
 * The UI (options/popup/content — classic scripts that can't import ES modules)
 * gets a serialisable view of this via the service worker's GET_LANGUAGES message.
 */

const jaExample = `[
  {
    "timestamp": 4.3,
    "word": "住む",
    "reading": "すむ",
    "meaning": "to live (in a place)",
    "example": "住む世界が違う",
    "example_meaning": "living in different worlds",
    "why": "Common verb, appears in an emotional contrast scene",
    "engagement_type": "vocab_quiz",
    "engagement": {
      "prompt": "Which word did you hear?",
      "options": [
        { "word": "住む", "reading": "すむ", "meaning": "to live (somewhere)", "correct": true },
        { "word": "働く", "reading": "はたらく", "meaning": "to work", "correct": false },
        { "word": "帰る", "reading": "かえる", "meaning": "to go home", "correct": false },
        { "word": "会う", "reading": "あう", "meaning": "to meet", "correct": false }
      ]
    }
  }
]`;

const zhExample = `[
  {
    "timestamp": 4.3,
    "word": "住",
    "reading": "zhù",
    "meaning": "to live (in a place)",
    "example": "我们住在不同的世界",
    "example_meaning": "we live in different worlds",
    "why": "Common verb, appears in an emotional contrast scene",
    "engagement_type": "vocab_quiz",
    "engagement": {
      "prompt": "Which word did you hear?",
      "options": [
        { "word": "住", "reading": "zhù", "meaning": "to live", "correct": true },
        { "word": "工作", "reading": "gōngzuò", "meaning": "to work", "correct": false },
        { "word": "回家", "reading": "huí jiā", "meaning": "to go home", "correct": false },
        { "word": "见面", "reading": "jiànmiàn", "meaning": "to meet", "correct": false }
      ]
    }
  }
]`;

const koExample = `[
  {
    "timestamp": 4.3,
    "word": "살다",
    "reading": "salda",
    "meaning": "to live (in a place)",
    "example": "우리는 다른 세상에 살아",
    "example_meaning": "we live in different worlds",
    "why": "Common verb, appears in an emotional contrast scene",
    "engagement_type": "vocab_quiz",
    "engagement": {
      "prompt": "Which word did you hear?",
      "options": [
        { "word": "살다", "reading": "salda", "meaning": "to live", "correct": true },
        { "word": "일하다", "reading": "ilhada", "meaning": "to work", "correct": false },
        { "word": "돌아가다", "reading": "doragada", "meaning": "to go home", "correct": false },
        { "word": "만나다", "reading": "mannada", "meaning": "to meet", "correct": false }
      ]
    }
  }
]`;

export const LANGUAGES = {
  japanese: {
    name: 'Japanese',
    iso: 'ja',
    framework: 'JLPT',
    readingLabel: 'the reading in hiragana (furigana)',
    fillers: 'あの, えーと',
    exampleJson: jaExample,
    defaultLevel: 'n3',
    levels: [
      { value: 'n5', short: 'N5', desc: 'Absolute beginner', prompt: 'JLPT N5 (absolute beginner — hiragana, basic greetings, numbers, simple verbs)' },
      { value: 'n4', short: 'N4', desc: 'Beginner', prompt: 'JLPT N4 (beginner — basic grammar, ~300 kanji, daily conversation)' },
      { value: 'n3', short: 'N3', desc: 'Intermediate', prompt: 'JLPT N3 (intermediate — nuanced conversation, ~650 kanji, complex sentences)' },
      { value: 'n2', short: 'N2', desc: 'Upper intermediate', prompt: 'JLPT N2 (upper-intermediate — newspapers, formal speech, ~1000 kanji)' },
      { value: 'n1', short: 'N1', desc: 'Advanced', prompt: 'JLPT N1 (advanced — native media, abstract topics, ~2000 kanji)' },
    ],
  },
  chinese: {
    name: 'Mandarin Chinese',
    iso: 'zh',
    framework: 'HSK',
    readingLabel: 'pinyin with tone marks',
    fillers: '那个, 这个, 呃',
    exampleJson: zhExample,
    defaultLevel: 'hsk3',
    levels: [
      { value: 'hsk1', short: 'HSK 1', desc: 'Beginner', prompt: 'HSK 1 (beginner — ~150 words, pinyin, basic phrases)' },
      { value: 'hsk2', short: 'HSK 2', desc: 'Elementary', prompt: 'HSK 2 (elementary — ~300 words, simple daily conversation)' },
      { value: 'hsk3', short: 'HSK 3', desc: 'Lower intermediate', prompt: 'HSK 3 (lower-intermediate — ~600 words, everyday communication)' },
      { value: 'hsk4', short: 'HSK 4', desc: 'Intermediate', prompt: 'HSK 4 (intermediate — ~1200 words, broader and some formal topics)' },
      { value: 'hsk5', short: 'HSK 5', desc: 'Upper intermediate', prompt: 'HSK 5 (upper-intermediate — ~2500 words, media, essays, news)' },
      { value: 'hsk6', short: 'HSK 6', desc: 'Advanced', prompt: 'HSK 6 (advanced — 5000+ words, native media, nuanced/abstract)' },
    ],
  },
  korean: {
    name: 'Korean',
    iso: 'ko',
    framework: 'TOPIK',
    readingLabel: 'the Revised Romanization',
    fillers: '음, 어, 그',
    exampleJson: koExample,
    defaultLevel: 'topik3',
    levels: [
      { value: 'topik1', short: 'TOPIK 1', desc: 'Beginner', prompt: 'TOPIK I Level 1 (beginner — Hangul, greetings, ~800 basic words)' },
      { value: 'topik2', short: 'TOPIK 2', desc: 'Elementary', prompt: 'TOPIK I Level 2 (elementary — daily conversation, basic grammar)' },
      { value: 'topik3', short: 'TOPIK 3', desc: 'Lower intermediate', prompt: 'TOPIK II Level 3 (lower-intermediate — everyday and some formal use)' },
      { value: 'topik4', short: 'TOPIK 4', desc: 'Intermediate', prompt: 'TOPIK II Level 4 (intermediate — news, workplace, abstract topics)' },
      { value: 'topik5', short: 'TOPIK 5', desc: 'Upper intermediate', prompt: 'TOPIK II Level 5 (upper-intermediate — specialized and formal language)' },
      { value: 'topik6', short: 'TOPIK 6', desc: 'Advanced', prompt: 'TOPIK II Level 6 (advanced — near-native, nuanced)' },
    ],
  },
};

// Reverse lookup: ISO code (from an episode's audio_lang) → language name key.
export function languageByIso(iso) {
  const hit = Object.entries(LANGUAGES).find(([, cfg]) => cfg.iso === iso);
  return hit ? hit[0] : null;
}

// Find a level's rich prompt description within a language.
export function levelPrompt(language, level) {
  const cfg = LANGUAGES[language];
  return cfg?.levels.find((l) => l.value === level)?.prompt || null;
}

export function isValidLevel(language, level) {
  return !!levelPrompt(language, level);
}

// The default level for a language (used as a fallback when none is stored).
export function defaultLevelFor(language) {
  return LANGUAGES[language]?.defaultLevel || null;
}

// A serialisable view for the UI (classic scripts get this via GET_LANGUAGES).
export function uiConfig() {
  const out = {};
  for (const [key, cfg] of Object.entries(LANGUAGES)) {
    out[key] = {
      name: cfg.name,
      iso: cfg.iso,
      framework: cfg.framework,
      defaultLevel: cfg.defaultLevel,
      levels: cfg.levels.map((l) => ({ value: l.value, short: l.short, desc: l.desc })),
    };
  }
  return out;
}
