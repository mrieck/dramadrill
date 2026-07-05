const $ = (id) => document.getElementById(id);

function formatBadgeClass(format) {
  const f = (format || '').toUpperCase();
  if (f.includes('VTT')) return 'badge-vtt';
  if (f.includes('SRT')) return 'badge-srt';
  if (f.includes('XML') || f.includes('YOUTUBE')) return 'badge-xml';
  if (f.includes('JSON') || f === 'SUBTITLE-CONFIG') return 'badge-json';
  if (f.includes('HLS')) return 'badge-hls';
  if (f.includes('TTML')) return 'badge-ttml';
  if (f === 'TRACK') return 'badge-track';
  if (f === 'DOM') return 'badge-dom';
  return 'badge-unknown';
}

function methodLabel(type) {
  const map = {
    fetch: 'fetch()',
    xhr: 'XHR',
    'hls-manifest': 'HLS manifest',
    'subtitle-config': 'JSON config',
    track: '<track>',
    dom: 'DOM overlay',
  };
  return map[type] || type;
}

function makeCopyBtn(text, label = 'Copy') {
  const btn = document.createElement('button');
  btn.className = 'copy-btn';
  btn.textContent = label;
  btn.addEventListener('click', () => {
    navigator.clipboard.writeText(text).then(() => {
      btn.textContent = 'Copied!';
      btn.classList.add('copied');
      setTimeout(() => { btn.textContent = label; btn.classList.remove('copied'); }, 1500);
    });
  });
  return btn;
}

function fetchViaBackground(url, onFetched, onError) {
  chrome.runtime.sendMessage({ type: 'FETCH_URL', url }, (resp) => {
    if (chrome.runtime.lastError) {
      // SW was sleeping — retry once after a short delay
      console.warn('[DramaDrill popup] lastError on first try:', chrome.runtime.lastError.message, '— retrying');
      setTimeout(() => {
        chrome.runtime.sendMessage({ type: 'FETCH_URL', url }, (resp2) => {
          if (chrome.runtime.lastError) {
            onError('SW error: ' + chrome.runtime.lastError.message);
          } else if (resp2 && resp2.ok) {
            onFetched(resp2.text);
          } else {
            onError(resp2 ? resp2.error : 'no response on retry');
          }
        });
      }, 300);
      return;
    }
    if (resp && resp.ok) {
      onFetched(resp.text);
    } else {
      onError(resp ? resp.error : 'no response');
    }
  });
}

function makeFetchBtn(url, onFetched) {
  const btn = document.createElement('button');
  btn.className = 'copy-btn';
  btn.textContent = 'Fetch content';
  btn.addEventListener('click', () => {
    btn.textContent = 'Fetching…';
    btn.disabled = true;
    fetchViaBackground(url,
      (text) => onFetched(text),
      (err) => { btn.textContent = 'Failed: ' + err; btn.disabled = false; }
    );
  });
  return btn;
}

function makeSample(text) {
  const pre = document.createElement('pre');
  pre.className = 'sample';
  pre.textContent = text;
  return pre;
}

function toSrtTimestamp(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const ms = Math.round((seconds % 1) * 1000);
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')},${String(ms).padStart(3,'0')}`;
}

function cueDataToSrt(cueData) {
  return cueData.map((c, i) =>
    `${i + 1}\n${toSrtTimestamp(c.start)} --> ${toSrtTimestamp(c.end)}\n${c.text}`
  ).join('\n\n');
}

function renderVideoStream(hit) {
  const div = document.createElement('div');
  div.className = 'hit';

  const header = document.createElement('div');
  header.className = 'hit-header';
  const badge = document.createElement('span');
  badge.className = 'badge badge-video';
  badge.textContent = hit.format || 'VIDEO';
  const info = document.createElement('span');
  info.className = 'method-label';
  info.textContent = hit.isM3u8 ? 'HLS master playlist — use for yt-dlp'
    : hit.isManifest ? 'DASH manifest — use for yt-dlp' : 'video stream';
  header.append(badge, info);
  div.appendChild(header);

  const urlEl = document.createElement('div');
  urlEl.className = 'hit-url';
  urlEl.textContent = hit.url;
  div.appendChild(urlEl);

  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:6px;margin-top:4px;flex-wrap:wrap';
  btnRow.appendChild(makeCopyBtn(hit.url, 'Copy URL'));

  // yt-dlp command shortcut
  const cmd = `python3 -m yt_dlp -x --audio-format mp3 -o "episode.mp3" "${hit.url}"`;
  btnRow.appendChild(makeCopyBtn(cmd, 'Copy yt-dlp cmd'));
  div.appendChild(btnRow);

  if (hit.sample && hit.isM3u8) {
    div.appendChild(makeSample(hit.sample));
  }

  return div;
}

// Renders a subtitle-config hit (JSON track list like kisskh.co)
function renderSubtitleConfig(hit) {
  const div = document.createElement('div');
  div.className = 'hit';

  const header = document.createElement('div');
  header.className = 'hit-header';
  const badge = document.createElement('span');
  badge.className = 'badge badge-json';
  badge.textContent = 'CONFIG';
  const method = document.createElement('span');
  method.className = 'method-label';
  method.textContent = `JSON subtitle track list · ${hit.tracks.length} tracks`;
  header.append(badge, method);
  div.appendChild(header);

  if (hit.url) {
    const urlEl = document.createElement('div');
    urlEl.className = 'hit-url';
    urlEl.textContent = hit.url;
    div.appendChild(urlEl);
  }

  // One row per track with individual Fetch button
  hit.tracks.forEach((track) => {
    const row = document.createElement('div');
    row.style.cssText = 'border-top:1px solid var(--border);margin-top:6px;padding-top:6px';

    const info = document.createElement('div');
    info.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:4px';

    const tbadge = document.createElement('span');
    tbadge.className = `badge ${formatBadgeClass(track.format)}`;
    tbadge.textContent = track.format;

    const tlabel = document.createElement('span');
    tlabel.style.cssText = 'font-size:12px;color:var(--text);flex:1';
    tlabel.textContent = `${track.label || track.lang || 'unknown'}${track.isDefault ? ' ★' : ''}`;

    info.append(tbadge, tlabel);
    row.appendChild(info);

    const srcEl = document.createElement('div');
    srcEl.className = 'hit-url';
    srcEl.textContent = track.src;
    row.appendChild(srcEl);

    // Pre-built fetch area
    const contentArea = document.createElement('div');
    const fetchBtn = makeFetchBtn(track.src, (text) => {
      contentArea.appendChild(makeSample(text.slice(0, 600)));
      contentArea.appendChild(makeCopyBtn(text, 'Copy SRT'));
      fetchBtn.remove();
    });
    row.appendChild(fetchBtn);
    row.appendChild(contentArea);
    div.appendChild(row);
  });

  return div;
}

function renderNetworkHit(hit) {
  const div = document.createElement('div');
  div.className = 'hit';

  const header = document.createElement('div');
  header.className = 'hit-header';
  const badge = document.createElement('span');
  badge.className = `badge ${formatBadgeClass(hit.format)}`;
  badge.textContent = hit.format || '?';
  const method = document.createElement('span');
  method.className = 'method-label';
  method.textContent = methodLabel(hit.type);
  if (hit.corsBlocked) {
    const note = document.createElement('span');
    note.style.cssText = 'font-size:10px;color:var(--accent)';
    note.textContent = ' CORS-blocked';
    method.appendChild(note);
  }
  header.append(badge, method);
  div.appendChild(header);

  if (hit.url) {
    const urlEl = document.createElement('div');
    urlEl.className = 'hit-url';
    urlEl.textContent = hit.url;
    div.appendChild(urlEl);
  }

  const contentArea = document.createElement('div');
  if (hit.sample) {
    contentArea.appendChild(makeSample(hit.sample));
    contentArea.appendChild(makeCopyBtn(hit.sample));
  } else if (hit.url && (hit.url.includes('.srt') || hit.url.includes('.vtt'))) {
    // Body was CORS-blocked — offer to fetch via background
    const fetchBtn = makeFetchBtn(hit.url, (text) => {
      contentArea.appendChild(makeSample(text.slice(0, 600)));
      contentArea.appendChild(makeCopyBtn(text, 'Copy'));
      fetchBtn.remove();
    });
    contentArea.appendChild(fetchBtn);
  }
  div.appendChild(contentArea);

  if (hit.subtitleUri) {
    const note = document.createElement('div');
    note.style.cssText = 'font-size:11px;color:var(--accent);margin-top:4px';
    note.textContent = `Subtitle track URI: ${hit.subtitleUri}  lang: ${hit.language || '?'}`;
    div.appendChild(note);
  }

  return div;
}

function renderTrackHit(hit) {
  const div = document.createElement('div');
  div.className = 'hit';

  const header = document.createElement('div');
  header.className = 'hit-header';
  const badge = document.createElement('span');
  badge.className = 'badge badge-track';
  badge.textContent = 'TRACK';
  const info = document.createElement('span');
  info.className = 'method-label';
  info.textContent = `kind: ${hit.kind}  lang: ${hit.language || '?'}  label: ${hit.label || '—'}  cues: ${hit.cueCount}`;
  header.append(badge, info);
  div.appendChild(header);

  if (hit.src) {
    const urlEl = document.createElement('div');
    urlEl.className = 'hit-url';
    urlEl.textContent = hit.src;
    div.appendChild(urlEl);
  }

  if (hit.sample) {
    div.appendChild(makeSample(hit.sample));
  }

  if (hit.cueData && hit.cueData.length > 0) {
    const srt = cueDataToSrt(hit.cueData);
    div.appendChild(makeCopyBtn(srt, `Copy all ${hit.cueData.length} cues as SRT`));
  } else if (hit.sample) {
    div.appendChild(makeCopyBtn(hit.sample));
  }

  return div;
}

function renderDomHit(hit) {
  const div = document.createElement('div');
  div.className = 'hit';

  const header = document.createElement('div');
  header.className = 'hit-header';
  const badge = document.createElement('span');
  badge.className = 'badge badge-dom';
  badge.textContent = 'DOM';
  const info = document.createElement('span');
  info.className = 'method-label';
  info.textContent = hit.selector;
  header.append(badge, info);
  div.appendChild(header);

  div.appendChild(makeSample(hit.text));
  return div;
}

function render(data) {
  $('status').textContent = `Last updated: ${new Date(data.timestamp).toLocaleTimeString()}`;
  $('page-url').textContent = data.url || '—';

  const networkHits = data.networkHits || [];
  const trackHits = data.trackHits || [];
  const domHits = data.domHits || [];

  const videoStreams = data.videoStreams || [];
  const configHits = networkHits.filter((h) => h.type === 'subtitle-config');
  const plainNetworkHits = networkHits.filter((h) => h.type !== 'subtitle-config');

  const pills = [
    { label: videoStreams.length > 0 ? `Video streams (${videoStreams.length})` : 'Video streams', hit: videoStreams.length > 0 },
    { label: configHits.length > 0 ? `Track config ✓ (${configHits.reduce((n, h) => n + h.tracks.length, 0)} tracks)` : 'Track config', hit: configHits.length > 0 },
    { label: `Network (${plainNetworkHits.length})`, hit: plainNetworkHits.length > 0 },
    { label: `<track> (${trackHits.length})`, hit: trackHits.length > 0 },
    { label: `DOM overlay (${domHits.length})`, hit: domHits.length > 0 },
  ];

  const pillsEl = $('summary-pills');
  pillsEl.innerHTML = '';
  pills.forEach((p) => {
    const el = document.createElement('span');
    el.className = `summary-pill ${p.hit ? 'pill-hit' : 'pill-miss'}`;
    el.textContent = p.label;
    pillsEl.appendChild(el);
  });
  $('summary-section').style.display = 'block';

  // Video streams section
  const videoEl = $('video-hits');
  videoEl.innerHTML = '';
  if (videoStreams.length === 0) {
    videoEl.innerHTML = '<div class="empty">No video streams detected yet. Start playing the video then Refresh.</div>';
  } else {
    // Sort: playable manifests (HLS / DASH) first
    const sorted = [...videoStreams].sort((a, b) => (b.isManifest ? 1 : 0) - (a.isManifest ? 1 : 0));
    sorted.forEach((hit) => videoEl.appendChild(renderVideoStream(hit)));
  }
  $('video-section').style.display = 'block';

  // Network section: subtitle-config cards first, then plain hits
  const networkEl = $('network-hits');
  networkEl.innerHTML = '';

  if (networkHits.length === 0) {
    networkEl.innerHTML = '<div class="empty">No network subtitle requests detected yet. Play the video and retry.</div>';
  } else {
    configHits.forEach((hit) => networkEl.appendChild(renderSubtitleConfig(hit)));

    const seen = new Set();
    plainNetworkHits.forEach((hit) => {
      const key = hit.url + hit.format;
      if (seen.has(key)) return;
      seen.add(key);
      networkEl.appendChild(renderNetworkHit(hit));
    });
  }
  $('network-section').style.display = 'block';

  const trackEl = $('track-hits');
  trackEl.innerHTML = '';
  if (trackHits.length === 0) {
    trackEl.innerHTML = '<div class="empty">No &lt;track&gt; elements detected.</div>';
  } else {
    trackHits.forEach((hit) => trackEl.appendChild(renderTrackHit(hit)));
  }
  $('track-section').style.display = 'block';

  const domEl = $('dom-hits');
  domEl.innerHTML = '';
  if (domHits.length === 0) {
    domEl.innerHTML = '<div class="empty">No subtitle DOM elements observed yet.</div>';
  } else {
    const unique = [...new Map(domHits.map((h) => [h.text, h])).values()].slice(-5);
    unique.forEach((hit) => domEl.appendChild(renderDomHit(hit)));
  }
  $('dom-section').style.display = 'block';
}

async function loadData() {
  $('status').textContent = 'Querying content script...';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      $('status').textContent = 'No active tab found.';
      return;
    }
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'GET_STATE' });
    if (!response) {
      $('status').textContent = 'Content script not ready — reload the page.';
      return;
    }
    render(response);
    renderPipeline(response);
  } catch (err) {
    $('status').textContent = `Error: ${err.message}`;
  }
}

// ── Pipeline UI ───────────────────────────────────────────────────────────

const LEVEL_DEFAULTS = { japanese: 'n3', korean: 'topik3', chinese: 'hsk3' };

async function getPrefs() {
  const stored = await chrome.storage.local.get(['dramadrill_levels', 'dramadrill_level', 'dramadrill_language']);
  const language = stored.dramadrill_language || 'japanese';
  const levels = stored.dramadrill_levels || (stored.dramadrill_level ? { japanese: stored.dramadrill_level } : {});
  return {
    language,
    level: levels[language] || LEVEL_DEFAULTS[language] || 'n3',
  };
}

// Send a message to the service worker (owns the DB, Claude, native helper) and
// resolve to its data payload. Rejects on transport or handler errors.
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

// Pick the English subtitle source, used ONLY as optional translation context
// for Claude (the Japanese lesson content always comes from Whisper audio — we
// never build lessons from on-screen subtitles, which are English translations).
// Returns { label, english: {cues} | {url,format} } or null.
function selectEnglishSource(state) {
  const track = (state.trackHits || []).find(
    (h) => (h.language || '').toLowerCase().startsWith('en') && h.cueData && h.cueData.length
  );
  if (track) return { label: `<track> ${track.label || 'en'}`, english: { cues: track.cueData } };

  const configHits = (state.networkHits || []).filter((h) => h.type === 'subtitle-config');
  for (const ch of configHits) {
    const t = ch.tracks.find((t) =>
      (t.lang || '').toLowerCase().startsWith('en') || /eng/i.test(t.label || '') || /(srt|vtt)/i.test(t.format || '')
    );
    if (t) return { label: `config · ${t.label || 'en'}`, english: { url: t.src, format: t.format } };
  }

  const url = selectEnglishSubtitle(state.networkHits || []);
  if (url) return { label: 'network · en', english: { url } };
  return null;
}

// Viki (and similar) serve a pre-roll ad manifest and the real episode manifest
// from the same page. The ad carries a *different* video id than the one in the
// page URL (/videos/1263960v → ad is 1193129v), so prefer the manifest whose URL
// contains the page's id. Falls through harmlessly on sites without that pattern.
function pageVideoId(pageUrl) {
  const m = (pageUrl || '').match(/\/videos?\/(\d+v)\b/);
  return m ? m[1] : null;
}

function selectVideoStream(videoStreams, pageUrl) {
  if (videoStreams.length === 0) return null;
  // HLS master playlist is unambiguous when present (e.g. kisskh) — take it.
  const m3u8 = videoStreams.find(h => h.isM3u8);
  if (m3u8) return m3u8;

  const id = pageVideoId(pageUrl);
  const manifests = videoStreams.filter(h => h.isManifest && !/\/preview\//i.test(h.url));
  // Manifests whose path matches the page's video id (drops the ad's manifest).
  const matching = id ? manifests.filter(h => h.url.includes(id)) : manifests;
  const pool = matching.length ? matching : manifests;

  // Prefer a real "manifest" URL over a bare media file when several remain.
  return pool.find(h => /manifest/i.test(h.url)) || pool[0] || videoStreams[0];
}

// Choose the actual English subtitle track, skipping Viki noise that also ends
// in .vtt: scrubbing-thumbnail sprites (preview.vtt) and live comments
// (timed_comments). Prefers a real subtitle endpoint tagged English.
function selectEnglishSubtitle(networkHits) {
  const subs = networkHits.filter(h =>
    h.url && /\.(srt|vtt)(\?|$)/i.test(h.url) &&
    !/\/preview\/|preview\.vtt|timed_comments/i.test(h.url)
  );
  if (subs.length === 0) return null;
  const isEnglish = (u) => /(?:^|[\/_.\-=])en(?:[\/_.\-]|\.vtt|\.srt|$)/i.test(u) || /english/i.test(u);
  const isRealSub = (u) => /auth_subtitles|subtitle|caption/i.test(u);
  const pick =
    subs.find(h => isRealSub(h.url) && isEnglish(h.url)) ||
    subs.find(h => isEnglish(h.url)) ||
    subs.find(h => isRealSub(h.url)) ||
    subs[0];
  return pick ? pick.url : null;
}

async function renderPipeline(state) {
  const videoStreams = state.videoStreams || [];
  const hlsStream = selectVideoStream(videoStreams, state.url);
  const enSource = selectEnglishSource(state);

  const ui = $('pipeline-ui');
  ui.innerHTML = '<div class="pipeline-label" style="padding:4px 0">Checking…</div>';

  const { level, language } = await getPrefs();

  // Current DB state for this episode (no server — the SW owns the DB).
  let episode = null;
  let hasLesson = false;
  try {
    episode = await sw('DB_GET_EPISODE', { url: state.url });
    if (episode && episode.status === 'ready') {
      const lessonData = await sw('DB_GET_LESSON', { episodeId: episode.id, level });
      hasLesson = !!lessonData;
    }
  } catch (_) {}

  const alreadyReady = episode && episode.status === 'ready';

  // Nothing to transcribe and nothing done yet.
  if (!hlsStream && !alreadyReady) {
    ui.innerHTML = '<div class="empty">No video stream detected — play the video, then Refresh.</div>';
    return;
  }

  ui.innerHTML = '';

  // Detected sources summary
  const infoDiv = document.createElement('div');
  infoDiv.style.marginBottom = '10px';
  const infoRow = (label, val) => {
    const row = document.createElement('div');
    row.className = 'pipeline-row';
    row.innerHTML = `<span class="pipeline-label">${label}</span><span class="pipeline-val">${val}</span>`;
    infoDiv.appendChild(row);
  };
  if (hlsStream) infoRow('Video stream', hlsStream.url.slice(0, 70) + '…');
  if (enSource) infoRow('English subs (context)', enSource.label);
  ui.appendChild(infoDiv);

  // ── Step 1: transcribe the audio with Whisper (native helper) ───────────────
  const step1 = makeStep('1', 'Download audio + transcribe (Whisper)', async (setStatus) => {
    if (!hlsStream) throw new Error('No video stream detected — play the video, then Refresh');
    return runAudioPipeline(state, hlsStream, enSource, language, setStatus);
  });

  // `transcribing` in the DB may be a live job (SW owns the native port, so it
  // survives the popup closing) or a stale flag left behind if the MV3 worker
  // was killed mid-job. Ask the SW which it is.
  let liveJob = false;
  if (episode && episode.status === 'transcribing') {
    try { liveJob = (await sw('PIPELINE_IS_ACTIVE', { url: state.url })).active; } catch (_) {}
  }

  if (alreadyReady) step1.markDone('Transcript ready ✓');
  else if (liveJob) {
    // Reflect the running job instead of offering to start a second one, and
    // re-attach to its progress broadcasts.
    step1.markBusy('Transcribing… (in progress)');
    reattachToJob(state, step1);
  }
  else if (episode && episode.status === 'error') step1.markErr(episode.error_message || 'Previous attempt failed — retry');
  else if (episode && episode.status === 'transcribing') step1.markErr('Interrupted — click Retry');
  ui.appendChild(step1.el);

  // ── Step 2: generate the lesson via Claude ──────────────────────────────────
  const step2 = makeStep('2', 'Generate vocabulary lesson (Claude)', async (setStatus) => {
    setStatus('busy', `Generating ${level.toUpperCase()} lesson via Claude…`);
    const res = await sw('LESSON_GENERATE', { url: state.url, level });
    setStatus('ok', res.cached ? `Lesson ready (cached) ✓` : `Lesson ready ✓`);
    return true;
  });

  if (hasLesson) {
    step2.markDone(`${level.toUpperCase()} lesson ready ✓`);
  } else {
    step2.btn.disabled = !alreadyReady;
    step1.onSuccess = () => { step2.btn.disabled = false; };
  }
  ui.appendChild(step2.el);

  const note = document.createElement('div');
  note.className = 'pipeline-note';
  note.innerHTML = `After step 2: reload the page — the quiz runs automatically during playback. Browse words in <a id="open-opts-link">Extension Settings</a>.`;
  note.querySelector('#open-opts-link').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
  ui.appendChild(note);
}

// Audio (native helper) path — yt-dlp/ffmpeg/Whisper via the service worker,
// which owns the native port so the job survives the popup closing.
function progressLabel(m) {
  if (m.stage === 'done')  return 'Transcribed ✓';
  if (m.stage === 'error') return 'Error: ' + (m.detail || 'failed').slice(0, 60);
  // The helper already sends a human-readable `detail` for each stage
  // (e.g. "Transcribing part 1/2…") — prefer it, with a stage fallback.
  if (m.detail) return m.detail;
  switch (m.stage) {
    case 'download':   return 'Downloading audio…';
    case 'transcribe': return 'Transcribing…';
    case 'subtitles':  return 'Fetching English subtitles…';
    default:           return 'Working…';
  }
}

// Re-attach a freshly opened popup to a transcription already running in the
// service worker: mirror its progress, and rebuild the pipeline once it ends so
// the steps reflect the final DB state (ready → done, or error).
function reattachToJob(state, step1) {
  const onMsg = (m) => {
    if (m?.type !== 'PIPELINE_PROGRESS' || m.url !== state.url) return;
    if (m.stage === 'done' || m.stage === 'error') {
      chrome.runtime.onMessage.removeListener(onMsg);
      renderPipeline(state);
    } else {
      step1.markBusy(progressLabel(m));
    }
  };
  chrome.runtime.onMessage.addListener(onMsg);
}

async function runAudioPipeline(state, hlsStream, enSource, language, setStatus) {
  setStatus('busy', 'Starting native helper…');
  const onMsg = (m) => {
    if (m?.type === 'PIPELINE_PROGRESS' && m.url === state.url) setStatus('busy', progressLabel(m));
  };
  chrome.runtime.onMessage.addListener(onMsg);
  try {
    const res = await sw('PIPELINE_TRANSCRIBE_AUDIO', {
      url: state.url,
      hlsUrl: hlsStream.url,
      english: enSource ? enSource.english : undefined,
      language,
      title: state.title || undefined,
    });
    setStatus('ok', `Transcribed ${res.segments} cues ✓`);
    return true;
  } finally {
    chrome.runtime.onMessage.removeListener(onMsg);
  }
}

function makeStep(num, label, action) {
  const el = document.createElement('div');
  el.className = 'pipeline-step';

  const numEl = document.createElement('span');
  numEl.className = 'step-num';
  numEl.textContent = num;

  const labelEl = document.createElement('span');
  labelEl.className = 'step-label';
  labelEl.textContent = label;

  const statusEl = document.createElement('span');
  statusEl.className = 'step-status';

  const btn = document.createElement('button');
  btn.className = 'action-btn primary';
  btn.textContent = 'Run';

  el.append(numEl, labelEl, statusEl, btn);

  let onSuccess = null;

  const setStatus = (type, msg) => {
    statusEl.textContent = msg;
    statusEl.className = `step-status ${type}`;
  };

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '…';
    try {
      await action(setStatus);
      btn.textContent = '✓';
      if (onSuccess) onSuccess();
    } catch (e) {
      setStatus('err', e.message.slice(0, 60));
      btn.textContent = 'Retry';
      btn.disabled = false;
    }
  });

  const step = {
    el, btn,
    get onSuccess() { return onSuccess; },
    set onSuccess(fn) { onSuccess = fn; },
    markDone(msg) { setStatus('ok', msg); btn.textContent = '✓'; btn.disabled = true; if (onSuccess) onSuccess(); },
    markBusy(msg) { setStatus('busy', msg); btn.textContent = '…'; btn.disabled = true; },
    markErr(msg)  { setStatus('err', msg.slice(0, 60)); btn.textContent = 'Retry'; btn.disabled = false; },
  };
  return step;
}

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
  });
});

// Match the theme chosen on the options page (light default / dark).
chrome.storage.local.get('dramadrill_theme', ({ dramadrill_theme }) => {
  document.documentElement.setAttribute('data-theme', dramadrill_theme === 'dark' ? 'dark' : 'light');
});

$('refresh-btn').addEventListener('click', loadData);
loadData();
