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

// Display names for an episode's detected audio_lang ISO code.
const ISO_NAMES = { ja: 'Japanese', ko: 'Korean', zh: 'Mandarin Chinese' };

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

// Sites yt-dlp has a first-class extractor for — hand it the *page* URL and let
// its extractor do the work, instead of sniffing a raw HLS/DASH stream. Returns a
// canonical, key-stable URL for a recognised video page, else null. Duplicated
// verbatim in content.js (vanilla content scripts can't import) — keep in sync,
// and mirror the domain list in host.js:isExtractorSite.
function extractorSourceUrl(href) {
  let u;
  try { u = new URL(href); } catch (_) { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  const p = u.pathname;
  let m;

  // YouTube — id is in the query and the URL churns, so canonicalise hard.
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (p === '/watch' && u.searchParams.get('v')) return `https://www.youtube.com/watch?v=${u.searchParams.get('v')}`;
    if ((m = p.match(/^\/shorts\/([^/]+)/))) return `https://www.youtube.com/watch?v=${m[1]}`;
    return null;
  }
  if (host === 'youtu.be') { const id = p.slice(1).split('/')[0]; return id ? `https://www.youtube.com/watch?v=${id}` : null; }

  // Other yt-dlp-native hosts — the id lives in the path, so origin+path is stable.
  if (host === 'dailymotion.com' && (m = p.match(/^\/video\/([^/?#]+)/))) return `https://www.dailymotion.com/video/${m[1]}`;
  if (host === 'dai.ly') { const id = p.slice(1).split('/')[0]; return id ? `https://www.dailymotion.com/video/${id}` : null; }
  if (host === 'vimeo.com' && (m = p.match(/^\/(\d+)(?:\/([0-9a-z]+))?/i))) return `https://vimeo.com/${m[1]}${m[2] ? '/' + m[2] : ''}`;
  if (host === 'bilibili.com' && (m = p.match(/^\/video\/([^/?#]+)/))) return `https://www.bilibili.com/video/${m[1]}`;
  if (host === 'nicovideo.jp' && (m = p.match(/^\/watch\/([^/?#]+)/))) return `https://www.nicovideo.jp/watch/${m[1]}`;
  if ((host === 'ok.ru' || host === 'odnoklassniki.ru') && (m = p.match(/^\/video\/([^/?#]+)/))) return `https://ok.ru/video/${m[1]}`;
  if ((host === 'vk.com' || host === 'vkvideo.ru') && (m = p.match(/^\/(video-?\d+_\d+)/))) return `https://vk.com/${m[1]}`;

  return null;
}

function selectVideoStream(videoStreams, pageUrl) {
  // yt-dlp-native sites (YouTube, Dailymotion, Vimeo, …): yt-dlp has a real
  // extractor, so the *page* URL is the source — no stream sniffing needed (and
  // YouTube's sniffed videoplayback URLs are unusable anyway). Keep this in sync
  // with content.js:canonicalUrl and host.js:isExtractorSite.
  const direct = extractorSourceUrl(pageUrl);
  if (direct) return { url: direct, isDirect: true };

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

// The three user-facing steps of the single-button pipeline.
const STEP_DEFS = ['Extracting Audio', 'Transcribing Audio', 'Creating Quiz/Lesson'];

// Progress stages (native helper + SW) → step index. 'subtitles' is a quick
// tail-end fetch of the English context, shown under the transcribe step.
const STAGE_TO_STEP = { download: 0, transcribe: 1, subtitles: 1, lesson: 2 };

// Dispatch to one of three views: a run live in the SW right now (processing),
// finished lessons for this episode (done + metadata + delete), or the big run
// button (idle / retry). `opts.lastError` carries an error from a run that just
// failed, since a step-3 failure leaves nothing in the DB to show.
async function renderPipeline(state, opts = {}) {
  const ui = $('pipeline-ui');
  ui.innerHTML = '<div class="pipeline-label" style="padding:4px 0">Checking…</div>';

  // Current DB state for this episode (no server — the SW owns the DB).
  let episode = null;
  let lessons = [];
  try {
    episode = await sw('DB_GET_EPISODE', { url: state.url });
    if (episode && episode.status === 'ready') {
      lessons = await sw('DB_EPISODE_LESSONS', { episodeId: episode.id });
    }
  } catch (_) {}

  // A run may still be live in the SW from before the popup (re)opened — the SW
  // owns the native port, so jobs survive the popup closing.
  let live = { active: false, progress: null };
  try { live = await sw('PIPELINE_IS_ACTIVE', { url: state.url }); } catch (_) {}

  const { dramadrill_all_levels } = await chrome.storage.local.get('dramadrill_all_levels');

  ui.innerHTML = '';

  if (live.active) {
    renderProcessing(state, ui, live.progress);
  } else if (lessons.length > 0) {
    renderDone(state, ui, episode, lessons);
  } else {
    renderIdle(state, ui, { episode, allLevels: !!dramadrill_all_levels, lastError: opts.lastError });
  }
}

// Idle / retry view: detected sources + the one big button.
function renderIdle(state, ui, { episode, allLevels, lastError }) {
  const hlsStream = selectVideoStream(state.videoStreams || [], state.url);
  const enSource = selectEnglishSource(state);
  const transcriptReady = episode && episode.status === 'ready';

  if (!hlsStream && !transcriptReady) {
    ui.innerHTML = '<div class="empty">No video stream detected — play the video, then Refresh.</div>';
    return;
  }

  // Detected sources summary
  const infoDiv = document.createElement('div');
  infoDiv.style.marginBottom = '10px';
  const infoRow = (label, val) => {
    const row = document.createElement('div');
    row.className = 'pipeline-row';
    row.innerHTML = `<span class="pipeline-label">${label}</span><span class="pipeline-val"></span>`;
    row.querySelector('.pipeline-val').textContent = val;
    infoDiv.appendChild(row);
  };
  if (hlsStream) infoRow('Video stream', hlsStream.url);
  if (enSource) infoRow('English subs (context)', enSource.label);
  ui.appendChild(infoDiv);

  // Anything worth knowing from a previous run.
  const note = (msg, cls = '') => {
    const el = document.createElement('div');
    el.className = 'pipeline-note' + (cls ? ' ' + cls : '');
    el.textContent = msg;
    el.style.marginBottom = '6px';
    ui.appendChild(el);
  };
  if (lastError) note(`✗ ${lastError}`, 'err');
  else if (episode && episode.status === 'error') note(`✗ Previous attempt failed: ${episode.error_message || 'unknown error'}`, 'err');
  else if (episode && episode.status === 'transcribing') note('✗ Previous run was interrupted — run again.', 'err');
  if (transcriptReady) {
    const langName = ISO_NAMES[episode.audio_lang];
    note(`Transcript already saved${langName ? ` (${langName})` : ''} — will skip straight to step 3.`);
  }

  const btn = document.createElement('button');
  btn.className = 'run-btn';
  btn.textContent = 'Extract Audio and Create Lesson';
  btn.addEventListener('click', () => startRun(state, ui, { hlsStream, enSource }));
  ui.appendChild(btn);

  note(allLevels
    ? 'Language is auto-detected (Japanese / Korean / Chinese). Lessons will be generated at every level — one Claude API call each.'
    : 'Language is auto-detected (Japanese / Korean / Chinese); the lesson uses your level for it from Settings.');
}

// Kick off the full pipeline in the SW and switch to the processing view.
async function startRun(state, ui, { hlsStream, enSource }) {
  renderProcessing(state, ui, null);
  try {
    await sw('PIPELINE_RUN_ALL', {
      url: state.url,
      hlsUrl: hlsStream ? hlsStream.url : undefined,
      english: enSource ? enSource.english : undefined,
      title: state.title || undefined,
    });
    renderPipeline(state);
  } catch (e) {
    if (e.message === 'Aborted') renderPipeline(state);
    else renderPipeline(state, { lastError: e.message });
  }
}

// Processing view: the three numbered steps mirroring the SW's progress
// broadcasts, plus an Abort button. `seedProgress` is the job's last broadcast
// (from PIPELINE_IS_ACTIVE) when re-attaching to a run already in flight.
let activeProgressListener = null;
function renderProcessing(state, ui, seedProgress) {
  ui.innerHTML = '';
  // Only one live listener — a re-render (e.g. Refresh) replaces the old one.
  if (activeProgressListener) {
    chrome.runtime.onMessage.removeListener(activeProgressListener);
    activeProgressListener = null;
  }

  const steps = STEP_DEFS.map((label, i) => {
    const el = document.createElement('div');
    el.className = 'pipeline-step';
    el.innerHTML = `<span class="step-num">${i + 1}</span><span class="step-label"></span><span class="step-status"></span>`;
    el.querySelector('.step-label').textContent = label;
    ui.appendChild(el);
    const statusEl = el.querySelector('.step-status');
    return {
      set(status, detail) {
        el.classList.toggle('step-pending', status === 'pending');
        statusEl.className = 'step-status' + (status === 'pending' ? '' : ' ' + status);
        statusEl.textContent =
          status === 'ok' ? '✓' :
          status === 'busy' ? (detail || 'Working…') : '';
      },
    };
  });

  const abortBtn = document.createElement('button');
  abortBtn.className = 'action-btn danger';
  abortBtn.textContent = 'Abort';
  abortBtn.addEventListener('click', async () => {
    abortBtn.disabled = true;
    abortBtn.textContent = 'Aborting…';
    try { await sw('PIPELINE_ABORT', { url: state.url }); }
    catch (_) { abortBtn.disabled = false; abortBtn.textContent = 'Abort'; }
  });
  const abortRow = document.createElement('div');
  abortRow.style.cssText = 'margin-top:8px;text-align:right';
  abortRow.appendChild(abortBtn);
  ui.appendChild(abortRow);

  let current = 0;
  const onMsg = (m) => {
    if (m?.type === 'PIPELINE_PROGRESS' && m.url === state.url) apply(m);
  };
  const detach = () => {
    chrome.runtime.onMessage.removeListener(onMsg);
    if (activeProgressListener === onMsg) activeProgressListener = null;
  };
  const apply = (m) => {
    if (m.stage === 'done' || m.stage === 'cancelled') {
      detach();
      renderPipeline(state);
      return;
    }
    if (m.stage === 'error') {
      detach();
      renderPipeline(state, { lastError: m.detail });
      return;
    }
    current = STAGE_TO_STEP[m.stage] ?? current;
    steps.forEach((s, i) => s.set(i < current ? 'ok' : i === current ? 'busy' : 'pending',
      i === current ? m.detail : undefined));
  };
  chrome.runtime.onMessage.addListener(onMsg);
  activeProgressListener = onMsg;
  apply(seedProgress || { stage: 'download', detail: 'Starting…' });
}

// Done view: episode + lesson metadata + delete.
function renderDone(state, ui, episode, lessons) {
  let cues = [];
  try { cues = JSON.parse(episode.transcript || '[]'); } catch (_) {}
  const lastEnd = cues.reduce((max, c) => Math.max(max, c.end || 0), 0);

  const head = document.createElement('div');
  head.className = 'done-head';
  head.textContent = lessons.length > 1 ? `✓ ${lessons.length} lessons ready` : '✓ Lesson ready';
  ui.appendChild(head);

  const metaDiv = document.createElement('div');
  metaDiv.style.marginBottom = '10px';
  const metaRow = (label, val) => {
    const row = document.createElement('div');
    row.className = 'pipeline-row';
    row.innerHTML = `<span class="pipeline-label">${label}</span><span class="pipeline-val"></span>`;
    row.querySelector('.pipeline-val').textContent = val;
    metaDiv.appendChild(row);
  };
  if (episode.title) metaRow('Episode', episode.title);
  metaRow('Language', ISO_NAMES[episode.audio_lang] || episode.audio_lang || '—');
  metaRow('Transcript', `${cues.length} cues${lastEnd ? ` · ~${Math.max(1, Math.round(lastEnd / 60))} min` : ''}`);
  const sorted = [...lessons].sort((a, b) => a.level.localeCompare(b.level, undefined, { numeric: true }));
  metaRow(sorted.length > 1 ? 'Quizzes' : 'Quiz', sorted.map((l) => `${l.level.toUpperCase()} (${l.items} items)`).join(', '));
  ui.appendChild(metaDiv);

  const note = document.createElement('div');
  note.className = 'pipeline-note';
  note.innerHTML = `Reload the page — the quiz runs automatically during playback. Browse words in <a id="open-opts-link">Extension Settings</a>.`;
  note.querySelector('#open-opts-link').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
  ui.appendChild(note);

  // Two-click confirm (native confirm() dialogs are unreliable in MV3 popups).
  const delLabel = lessons.length > 1 ? 'Delete lessons' : 'Delete lesson';
  const delBtn = document.createElement('button');
  delBtn.className = 'action-btn danger';
  delBtn.textContent = delLabel;
  let armed = false;
  delBtn.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      delBtn.textContent = `Really delete transcript, lesson${lessons.length > 1 ? 's' : ''} & quiz history?`;
      setTimeout(() => { armed = false; delBtn.textContent = delLabel; }, 4000);
      return;
    }
    delBtn.disabled = true;
    delBtn.textContent = 'Deleting…';
    try {
      await sw('DB_DELETE_EPISODE', { id: episode.id });
      renderPipeline(state);
    } catch (e) {
      delBtn.disabled = false;
      delBtn.textContent = 'Delete failed: ' + e.message.slice(0, 40);
    }
  });
  const delRow = document.createElement('div');
  delRow.style.cssText = 'margin-top:8px;text-align:right';
  delRow.appendChild(delBtn);
  ui.appendChild(delRow);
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
