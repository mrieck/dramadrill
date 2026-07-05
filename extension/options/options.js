let settings = {
  language: 'japanese',
  levels: {},          // per-language: { japanese:'n3', korean:'topik3', chinese:'hsk3' }
  quizMode: 'minimal',
  anthropicKey: '',
  openaiKey: '',
};

let LANGS = {};         // language config from the service worker (GET_LANGUAGES)

const $ = (id) => document.getElementById(id);

// Send a message to the service worker (owns the DB) and resolve to its data.
function sw(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (resp) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!resp) return reject(new Error('no response from service worker'));
      if (!resp.ok) return reject(new Error(resp.error || 'request failed'));
      resolve(resp.data);
    });
  });
}

// ── Theme (light default / dark) ─────────────────────────────────────────
// Stored in chrome.storage.local as `dramadrill_theme` so the popup matches.

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const btn = $('theme-toggle');
  if (btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
}

async function loadTheme() {
  const { dramadrill_theme } = await chrome.storage.local.get('dramadrill_theme');
  applyTheme(dramadrill_theme === 'dark' ? 'dark' : 'light');
}

async function toggleTheme() {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  await chrome.storage.local.set({ dramadrill_theme: next });
}

// ── Storage helpers ──────────────────────────────────────────────────────

async function loadSettings() {
  LANGS = await sw('GET_LANGUAGES');

  const stored = await chrome.storage.local.get([
    'dramadrill_language', 'dramadrill_levels', 'dramadrill_level', 'dramadrill_quiz_mode',
    'dramadrill_anthropic_key', 'dramadrill_openai_key',
  ]);
  settings.language     = stored.dramadrill_language  || 'japanese';
  settings.levels       = stored.dramadrill_levels || {};
  // Migrate the old single JLPT `dramadrill_level` into the per-language map.
  if (!stored.dramadrill_levels && stored.dramadrill_level) settings.levels.japanese = stored.dramadrill_level;
  settings.quizMode     = stored.dramadrill_quiz_mode  || 'minimal';
  settings.anthropicKey = stored.dramadrill_anthropic_key || '';
  settings.openaiKey    = stored.dramadrill_openai_key || '';

  const langInput = document.querySelector(`input[name="language"][value="${settings.language}"]`);
  if (langInput) langInput.checked = true;
  const modeInput = document.querySelector(`input[name="quiz_mode"][value="${settings.quizMode}"]`);
  if (modeInput) modeInput.checked = true;

  $('anthropic-key').value = settings.anthropicKey;
  $('openai-key').value = settings.openaiKey;

  renderLevelGrid(settings.language);
  populateReviewLevels();
}

async function persistSettings() {
  await chrome.storage.local.set({
    dramadrill_language:      settings.language,
    dramadrill_levels:        settings.levels,
    dramadrill_quiz_mode:     settings.quizMode,
    dramadrill_anthropic_key: settings.anthropicKey,
    dramadrill_openai_key:    settings.openaiKey,
  });
  chrome.storage.local.remove('dramadrill_level'); // superseded by dramadrill_levels
}

// Render the level radio grid for the given language's framework (JLPT/HSK/TOPIK).
function renderLevelGrid(language) {
  const cfg = LANGS[language];
  if (!cfg) return;
  $('level-label').textContent = `Your ${cfg.framework} level`;
  const grid = $('level-grid');
  grid.innerHTML = '';
  const current = settings.levels[language] || cfg.defaultLevel;
  cfg.levels.forEach((l) => {
    const lbl = document.createElement('label');
    lbl.className = 'radio-opt';
    lbl.innerHTML =
      `<input type="radio" name="level" value="${l.value}" />` +
      `<span class="opt-label">${l.short}</span><span class="opt-desc">${l.desc}</span>`;
    if (l.value === current) lbl.querySelector('input').checked = true;
    grid.appendChild(lbl);
  });
}

// When the language changes, remember the outgoing language's picked level, then
// show the new language's levels.
function onLanguageChange(value) {
  const prev = document.querySelector('input[name="level"]:checked');
  if (prev) settings.levels[settings.language] = prev.value;
  settings.language = value;
  renderLevelGrid(settings.language);
}

// Fill the review level dropdown with one optgroup per language.
function populateReviewLevels() {
  const sel = $('review-level');
  sel.innerHTML = '';
  for (const [, cfg] of Object.entries(LANGS)) {
    const og = document.createElement('optgroup');
    og.label = `${cfg.name} (${cfg.framework})`;
    cfg.levels.forEach((l) => {
      const o = document.createElement('option');
      o.value = l.value;
      o.textContent = l.short;
      og.appendChild(o);
    });
    sel.appendChild(og);
  }
  const cfg = LANGS[settings.language];
  sel.value = settings.levels[settings.language] || (cfg && cfg.defaultLevel);
}

// ── UI helpers ───────────────────────────────────────────────────────────

function setStatus(id, msg, cls) {
  const el = $(id);
  el.textContent = msg;
  el.className = 'status-msg ' + (cls || '');
}

function formatEpisodeTitle(ep) {
  if (ep.title) return ep.title;
  try {
    const u = new URL(ep.url);
    return u.hostname + u.pathname;
  } catch { return ep.url; }
}

function formatDate(iso) {
  try { return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); }
  catch { return ''; }
}

// ── Navigation ───────────────────────────────────────────────────────────

function showPanel(name) {
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${name}`));
}

// ── Settings ─────────────────────────────────────────────────────────────

// Verify the Anthropic key with a tiny (max_tokens:1) request.
async function verifyAnthropic() {
  const key = $('anthropic-key').value.trim();
  const btn = $('verify-anthropic-btn');
  btn.disabled = true;
  btn.textContent = 'Checking…';
  setStatus('anthropic-status', '', '');
  if (!key) {
    setStatus('anthropic-status', 'Enter an API key first.', 'status-error');
    btn.disabled = false; btn.textContent = 'Verify';
    return;
  }
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    if (r.ok) setStatus('anthropic-status', '✓ Key works', 'status-ok');
    else if (r.status === 401) setStatus('anthropic-status', '✗ Key rejected (401)', 'status-error');
    else setStatus('anthropic-status', `✗ API error ${r.status}`, 'status-error');
  } catch (e) {
    setStatus('anthropic-status', '✗ Could not reach Anthropic API', 'status-error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify';
  }
}

// Probe the native helper and render its status into every status element that
// exists (Settings + Setup panels share this).
async function refreshNativeStatus() {
  const targets = [['native-status', 'native-check-btn'], ['setup-native-status', 'setup-check-btn']]
    .filter(([id]) => $(id));
  targets.forEach(([id, btnId]) => {
    $(id).className = 'status-msg status-info';
    $(id).textContent = 'Checking…';
    if ($(btnId)) $(btnId).disabled = true;
  });

  let cls, text;
  try {
    const res = await sw('NATIVE_PROBE');
    if (!res.installed) { cls = 'status-error'; text = '✗ Not installed — run install.sh (Setup → step 2)'; }
    else if (!res.tools) { cls = 'status-error'; text = '✗ Helper installed but not responding'; }
    else {
      const missing = ['ffmpeg', 'ffprobe', 'ytDlp'].filter((t) => !res.tools[t]);
      if (missing.length) { cls = 'status-error'; text = '✗ Missing: ' + missing.join(', ').replace('ytDlp', 'yt-dlp'); }
      else { cls = 'status-ok'; text = '✓ Ready (ffmpeg + yt-dlp installed)'; }
    }
  } catch (e) {
    cls = 'status-error'; text = '✗ ' + e.message;
  }

  targets.forEach(([id, btnId]) => {
    $(id).className = 'status-msg ' + cls;
    $(id).textContent = text;
    if ($(btnId)) $(btnId).disabled = false;
  });
}

// Populate the Setup panel with this extension's ID + install command.
function initSetup() {
  const id = chrome.runtime.id;
  $('ext-id').textContent = id;
  $('install-cmd').textContent = `./install.sh ${id}`;

  const copy = (text, btn) => navigator.clipboard.writeText(text).then(() => {
    const orig = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = orig; }, 1500);
  });
  $('copy-ext-id').addEventListener('click', () => copy(id, $('copy-ext-id')));
  $('copy-cmd').addEventListener('click', () => copy(`./install.sh ${id}`, $('copy-cmd')));
  $('setup-check-btn').addEventListener('click', refreshNativeStatus);

  $('setup-goto-settings').addEventListener('click', (e) => { e.preventDefault(); showPanel('settings'); });
  $('goto-setup').addEventListener('click', (e) => { e.preventDefault(); showPanel('setup'); });
}

// Verify the OpenAI key with a lightweight models list request.
async function verifyOpenai() {
  const key = $('openai-key').value.trim();
  const btn = $('verify-openai-btn');
  btn.disabled = true;
  btn.textContent = 'Checking…';
  setStatus('openai-status', '', '');
  if (!key) {
    setStatus('openai-status', 'Enter an API key first.', 'status-error');
    btn.disabled = false; btn.textContent = 'Verify';
    return;
  }
  try {
    const r = await fetch('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (r.ok) setStatus('openai-status', '✓ Key works', 'status-ok');
    else if (r.status === 401) setStatus('openai-status', '✗ Key rejected (401)', 'status-error');
    else setStatus('openai-status', `✗ API error ${r.status}`, 'status-error');
  } catch (e) {
    setStatus('openai-status', '✗ Could not reach OpenAI API', 'status-error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify';
  }
}

async function saveSettings() {
  const levelInput = document.querySelector('input[name="level"]:checked');
  if (!levelInput) {
    setStatus('save-status', 'Please select a level.', 'status-error');
    return;
  }
  settings.language = document.querySelector('input[name="language"]:checked')?.value || 'japanese';
  settings.levels[settings.language] = levelInput.value;
  settings.quizMode     = document.querySelector('input[name="quiz_mode"]:checked')?.value || 'minimal';
  settings.anthropicKey = $('anthropic-key').value.trim();
  settings.openaiKey    = $('openai-key').value.trim();

  await persistSettings();
  setStatus('save-status', 'Saved!', 'status-ok');
  setTimeout(() => setStatus('save-status', '', ''), 2000);

  // Keep the review browser in sync with the chosen language + level.
  $('review-level').value = settings.levels[settings.language];
  loadReviewEpisodes();
}

// ── Review: episode list ─────────────────────────────────────────────────

async function loadReviewEpisodes() {
  const level = $('review-level').value;
  const listEl = $('episode-list');
  $('review-detail').style.display = 'none';
  $('review-master').style.display = '';
  listEl.innerHTML = '<div class="loading">Loading episodes…</div>';

  try {
    const episodes = await sw('DB_LIST_EPISODES', { level });
    renderEpisodeList(episodes, level);
  } catch (e) {
    listEl.innerHTML = `
      <div class="empty">
        Could not load episodes: ${e.message}
      </div>`;
  }
}

function renderEpisodeList(episodes, level) {
  const listEl = $('episode-list');
  if (!episodes.length) {
    listEl.innerHTML = `
      <div class="empty">
        No episodes with ${level.toUpperCase()} lesson plans yet.
        <small>Play a drama with the extension, then generate a lesson from the popup.</small>
      </div>`;
    return;
  }

  listEl.innerHTML = '';
  episodes.forEach((ep) => {
    const item = document.createElement('div');
    item.className = 'episode-item';

    const title = document.createElement('div');
    title.className = 'episode-title';
    title.textContent = formatEpisodeTitle(ep);

    const url = document.createElement('div');
    url.className = 'episode-url';
    url.textContent = ep.url;

    const meta = document.createElement('div');
    meta.className = 'episode-meta';
    meta.innerHTML = `<span>Lesson ready · ${formatDate(ep.lesson_created_at)}</span><span>›&nbsp; Review words</span>`;

    item.append(title, url, meta);
    item.addEventListener('click', () => openEpisodeReview(ep, level));
    listEl.appendChild(item);
  });
}

// ── Review: word detail ──────────────────────────────────────────────────

function accuracyBadge(stat) {
  const span = document.createElement('span');
  span.className = 'acc-badge';
  if (!stat || !stat.total) {
    span.classList.add('acc-none');
    span.textContent = 'not tried';
    return span;
  }
  const pct = Math.round((stat.correct / stat.total) * 100);
  span.classList.add(pct >= 75 ? 'acc-good' : pct >= 40 ? 'acc-mid' : 'acc-bad');
  span.textContent = `${stat.correct}/${stat.total} · ${pct}%`;
  return span;
}

async function openEpisodeReview(ep, level) {
  const detail = $('review-detail');
  $('review-master').style.display = 'none';
  detail.style.display = '';
  detail.innerHTML = '<div class="loading">Loading lesson…</div>';

  let plan = [];
  let statsByWord = {};
  try {
    const [lessonData, stats] = await Promise.all([
      sw('DB_GET_LESSON', { episodeId: ep.id, level }),
      sw('DB_GET_STATS', { episodeId: ep.id, level }),
    ]);
    plan = lessonData?.plan || [];
    for (const s of stats || []) statsByWord[s.word] = s;
  } catch (e) {
    detail.innerHTML = `<button class="back-btn" id="back-btn">‹ Back to episodes</button>
      <div class="empty">Could not load lesson: ${e.message}</div>`;
    $('back-btn').addEventListener('click', loadReviewEpisodes);
    return;
  }

  detail.innerHTML = '';

  const back = document.createElement('button');
  back.className = 'back-btn';
  back.textContent = '‹ Back to episodes';
  back.addEventListener('click', loadReviewEpisodes);
  detail.appendChild(back);

  const h = document.createElement('h2');
  h.textContent = formatEpisodeTitle(ep);
  detail.appendChild(h);

  // Summary line: words, words tried, overall accuracy
  const tried = plan.filter((it) => statsByWord[it.word]?.total).length;
  let totC = 0, totT = 0;
  for (const it of plan) {
    const s = statsByWord[it.word];
    if (s) { totC += s.correct; totT += s.total; }
  }
  const overall = totT ? Math.round((totC / totT) * 100) : null;
  const summary = document.createElement('div');
  summary.className = 'review-summary';
  summary.innerHTML =
    `<span><b>${plan.length}</b> words</span>` +
    `<span><b>${tried}</b> tried</span>` +
    `<span>Overall accuracy: <b>${overall === null ? '—' : overall + '%'}</b></span>`;
  detail.appendChild(summary);

  plan.forEach((item) => detail.appendChild(makeWordRow(item, statsByWord[item.word])));
}

function makeWordRow(item, stat) {
  const row = document.createElement('div');
  row.className = 'word-row';

  const head = document.createElement('div');
  head.className = 'word-head';

  const jp = document.createElement('span');
  jp.className = 'word-jp';
  jp.textContent = item.word;

  const toggle = document.createElement('span');
  toggle.className = 'word-toggle';
  toggle.textContent = 'reveal ▾';

  head.append(jp, accuracyBadge(stat), toggle);

  const detail = document.createElement('div');
  detail.className = 'word-detail';

  const reading = document.createElement('div');
  reading.className = 'wd-reading';
  reading.textContent = item.reading || '';

  const meaning = document.createElement('div');
  meaning.className = 'wd-meaning';
  meaning.textContent = item.meaning || '';

  detail.append(reading, meaning);

  if (item.example) {
    const ex = document.createElement('div');
    ex.className = 'wd-example';
    ex.textContent = `「${item.example}」`;
    detail.appendChild(ex);
    if (item.example_meaning) {
      const exEn = document.createElement('div');
      exEn.className = 'wd-example-en';
      exEn.textContent = item.example_meaning;
      detail.appendChild(exEn);
    }
  }

  if (item.why) {
    const why = document.createElement('div');
    why.className = 'wd-why';
    why.textContent = item.why;
    detail.appendChild(why);
  }

  head.addEventListener('click', () => {
    const open = row.classList.toggle('open');
    toggle.textContent = open ? 'hide ▴' : 'reveal ▾';
  });

  row.append(head, detail);
  return row;
}

// ── Init ─────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  await loadTheme();
  $('theme-toggle').addEventListener('click', toggleTheme);

  await loadSettings();

  document.querySelectorAll('.nav-btn').forEach((b) =>
    b.addEventListener('click', () => showPanel(b.dataset.panel)));

  $('save-btn').addEventListener('click', saveSettings);
  $('verify-openai-btn').addEventListener('click', verifyOpenai);
  $('verify-anthropic-btn').addEventListener('click', verifyAnthropic);
  $('native-check-btn').addEventListener('click', refreshNativeStatus);
  $('review-refresh').addEventListener('click', loadReviewEpisodes);
  $('review-level').addEventListener('change', loadReviewEpisodes);
  document.querySelectorAll('input[name="language"]').forEach((r) =>
    r.addEventListener('change', (e) => onLanguageChange(e.target.value)));

  initSetup();

  // Deep-link to a panel via ?panel=setup (used on first install).
  const wanted = new URLSearchParams(location.search).get('panel');
  if (wanted) showPanel(wanted);

  loadReviewEpisodes();
  refreshNativeStatus();
});
