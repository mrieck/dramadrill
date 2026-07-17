/**
 * content.js — isolated world content script.
 * Injects the page-context script, runs DOM detection, and answers popup queries.
 */

// ── State ─────────────────────────────────────────────────────────────────
const state = {
  networkHits: [],       // from injected.js via CustomEvent
  trackHits: [],         // from <track> / textTracks API
  domHits: [],           // from MutationObserver
  videoStreams: [],       // video stream URLs (m3u8, mp4, etc.)
  youtubeTimedtext: null,
};

// ── 1. Inject page-context script ─────────────────────────────────────────
(function injectScript() {
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('content/injected.js');
  script.onload = () => script.remove();
  (document.head || document.documentElement).appendChild(script);
})();

// ── 2. Listen for events from injected.js ────────────────────────────────
document.addEventListener('dramadrill:detected', (e) => {
  const hit = e.detail;
  hit.detectedAt = Date.now();

  if (hit.type === 'video-stream') {
    // Deduplicate — keep only unique URLs, prefer m3u8 master playlists
    const isDupe = state.videoStreams.some((v) => v.url === hit.url);
    if (!isDupe) state.videoStreams.push(hit);
    return;
  }

  if (hit.type === 'hls-manifest') {
    state.networkHits.push(hit);
    return;
  }

  if (hit.url && hit.url.includes('timedtext')) {
    state.youtubeTimedtext = hit;
  }

  state.networkHits.push(hit);
});

// ── 3. <track> element scan ───────────────────────────────────────────────
function scanTrackElements() {
  const videos = document.querySelectorAll('video');
  videos.forEach((video) => {
    const tracks = video.textTracks;
    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i];
      if (track.mode === 'disabled') track.mode = 'hidden'; // load cues
      const cues = track.cues ? Array.from(track.cues) : [];
      const hit = {
        type: 'track',
        kind: track.kind,
        label: track.label,
        language: track.language,
        src: video.querySelectorAll('track')[i]?.src || null,
        cueCount: cues.length,
        sample: cues.slice(0, 3).map((c) => `[${c.startTime.toFixed(1)}s] ${c.text}`).join('\n'),
        // Full cue data for SRT export — manageable even at 300+ cues
        cueData: cues.map((c) => ({ start: c.startTime, end: c.endTime, text: c.text })),
        detectedAt: Date.now(),
      };
      const existingIdx = state.trackHits.findIndex(
        (h) => h.language === hit.language && h.kind === hit.kind
      );
      // Replace if we now have more cues (track loaded after initial scan)
      if (existingIdx >= 0) {
        if (hit.cueCount > state.trackHits[existingIdx].cueCount) {
          state.trackHits[existingIdx] = hit;
        }
      } else {
        state.trackHits.push(hit);
      }
    }
  });
}

// ── 4. MutationObserver for rendered subtitle divs ────────────────────────
const subtitleSelectors = [
  '.caption-window',       // YouTube
  '.ytp-caption-segment',  // YouTube inner
  '.captions-text',
  '[class*="subtitle"]',
  '[class*="caption"]',
  '[id*="subtitle"]',
  '[id*="caption"]',
  '.sub-text',
  '.player-subtitles',
];

let lastDomSample = '';
let domSampleCount = 0;

const observer = new MutationObserver((mutations) => {
  for (const mutation of mutations) {
    const target = mutation.target;
    if (!target || !target.matches) continue;
    if (!subtitleSelectors.some((sel) => {
      try { return target.closest(sel) || target.matches(sel); } catch { return false; }
    })) continue;

    const text = target.textContent?.trim();
    if (!text || text === lastDomSample) continue;
    lastDomSample = text;

    if (domSampleCount < 20) {
      state.domHits.push({
        type: 'dom',
        selector: target.className || target.id || target.tagName,
        text,
        detectedAt: Date.now(),
      });
      domSampleCount++;
    }
  }
});

observer.observe(document.documentElement, {
  childList: true,
  subtree: true,
  characterData: true,
  characterDataOldValue: false,
});

// ── 5. Periodic <track> re-scan (tracks may load after page load) ─────────
scanTrackElements();
setTimeout(scanTrackElements, 3000);
setTimeout(scanTrackElements, 8000);

// ── 6. Video player controls ──────────────────────────────────────────────
function getVideo() {
  return document.querySelector('video');
}

// Pins a fixed-position overlay to the bottom-right of the <video>, using the
// same insets as the old viewport-fixed version (20px right / 80px bottom) but
// measured from the video's box instead of the window. Keeps it glued on
// scroll / resize / player-resize, and re-parents it into the fullscreen
// element so it stays visible in fullscreen. Returns a cleanup function.
function anchorOverlayToVideo(overlay) {
  const RIGHT_INSET = 20, BOTTOM_INSET = 80;

  function reposition() {
    overlay.style.left = 'auto';
    overlay.style.top = 'auto';
    const v = getVideo();
    const rect = v && v.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) {
      overlay.style.right = Math.max(0, (window.innerWidth - rect.right) + RIGHT_INSET) + 'px';
      overlay.style.bottom = Math.max(0, (window.innerHeight - rect.bottom) + BOTTOM_INSET) + 'px';
      overlay.style.width = Math.max(220, Math.min(320, rect.width - 2 * RIGHT_INSET)) + 'px';
    } else {
      // No usable video box — fall back to the original viewport corner.
      overlay.style.right = RIGHT_INSET + 'px';
      overlay.style.bottom = BOTTOM_INSET + 'px';
      overlay.style.width = '320px';
    }
  }

  function onFsChange() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement || null;
    // The overlay must be a descendant of the fullscreen element to paint in the
    // top layer. A raw <video> can't hold children, so fall back to its parent.
    let host = document.body;
    if (fsEl) host = (fsEl.tagName === 'VIDEO' ? fsEl.parentElement : fsEl) || document.body;
    if (overlay.parentElement !== host) host.appendChild(overlay);
    reposition();
  }

  const scrollOpts = { passive: true, capture: true };
  window.addEventListener('scroll', reposition, scrollOpts);
  window.addEventListener('resize', reposition);
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);

  let ro = null;
  const v = getVideo();
  if (v && 'ResizeObserver' in window) {
    ro = new ResizeObserver(reposition);
    ro.observe(v);
  }

  onFsChange();                         // place for current state (may already be fullscreen)
  requestAnimationFrame(reposition);    // re-measure once laid out

  return function cleanup() {
    window.removeEventListener('scroll', reposition, scrollOpts);
    window.removeEventListener('resize', reposition);
    document.removeEventListener('fullscreenchange', onFsChange);
    document.removeEventListener('webkitfullscreenchange', onFsChange);
    if (ro) ro.disconnect();
  };
}

function onBodyReady(fn) {
  if (document.body) { fn(); } else { document.addEventListener('DOMContentLoaded', fn); }
}

function showOverlay(text, durationMs = 2500) {
  const el = document.createElement('div');
  el.style.cssText = [
    'position:fixed', 'z-index:2147483647', 'top:72px', 'left:50%',
    'transform:translateX(-50%)', 'background:rgba(76,59,171,0.93)',
    'color:#fff', 'padding:7px 16px', 'border-radius:8px',
    'font-size:13px', 'font-family:sans-serif', 'pointer-events:none',
    'box-shadow:0 2px 12px rgba(0,0,0,0.4)',
  ].join(';');
  el.textContent = text;
  onBodyReady(() => {
    document.body.appendChild(el);
    if (durationMs > 0) setTimeout(() => el.remove(), durationMs);
  });
  return el;
}

function videoSeek(seconds) {
  const v = getVideo();
  if (!v) { showOverlay('No video element found'); return; }
  v.currentTime = Math.max(0, Math.min(v.duration || 0, seconds));
}

function videoPause() {
  const v = getVideo();
  if (v) v.pause();
}

function videoPlay() {
  const v = getVideo();
  if (v) v.play();
}

// Test: pause → show overlay → seek +10s → resume
function runVideoControlTest() {
  const v = getVideo();
  if (!v) { showOverlay('❌ No <video> element found on page'); return; }

  const wasPlaying = !v.paused;
  v.pause();
  showOverlay(`⏸ Paused at ${v.currentTime.toFixed(1)}s — seeking +10s…`);

  setTimeout(() => {
    v.currentTime += 10;
    showOverlay(`⏩ Seeked to ${v.currentTime.toFixed(1)}s`);
    if (wasPlaying) v.play();
  }, 1500);
}

// ── 7. Lesson Mode ────────────────────────────────────────────────────────

const lesson = {
  active: false,
  items: [],      // vocab items sorted by timestamp
  nextIdx: 0,     // index of next item to trigger
  showing: false, // quiz overlay is visible
  mode: 'minimal', // 'minimal' | 'classic'
  episodeId: null, // current episode (for attempt recording)
  level: null,     // JLPT level being quizzed
};

// Best-effort page title for naming episodes. Strips the trailing site name
// that most players append after a " - " / " | " / " — " separator.
function pageTitle() {
  const raw = (document.title || '').trim();
  if (!raw) return '';
  return raw.replace(/\s*[-|–—]\s*[^-|–—]*(kisskh|kiss kh|youtube)[^-|–—]*$/i, '').trim() || raw;
}

// Sites yt-dlp has a first-class extractor for — hand it the *page* URL instead
// of sniffing a raw HLS/DASH stream. Returns a canonical, key-stable URL for a
// recognised video page, else null. Duplicated verbatim in popup.js (vanilla
// content scripts can't import) — keep in sync; mirror in host.js:isExtractorSite.
function extractorSourceUrl(href) {
  let u;
  try { u = new URL(href); } catch (_) { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  const p = u.pathname;
  let m;

  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (p === '/watch' && u.searchParams.get('v')) return `https://www.youtube.com/watch?v=${u.searchParams.get('v')}`;
    if ((m = p.match(/^\/shorts\/([^/]+)/))) return `https://www.youtube.com/watch?v=${m[1]}`;
    return null;
  }
  if (host === 'youtu.be') { const id = p.slice(1).split('/')[0]; return id ? `https://www.youtube.com/watch?v=${id}` : null; }

  if (host === 'dailymotion.com' && (m = p.match(/^\/video\/([^/?#]+)/))) return `https://www.dailymotion.com/video/${m[1]}`;
  if (host === 'dai.ly') { const id = p.slice(1).split('/')[0]; return id ? `https://www.dailymotion.com/video/${id}` : null; }
  if (host === 'vimeo.com' && (m = p.match(/^\/(\d+)(?:\/([0-9a-z]+))?/i))) return `https://vimeo.com/${m[1]}${m[2] ? '/' + m[2] : ''}`;
  if (host === 'bilibili.com' && (m = p.match(/^\/video\/([^/?#]+)/))) return `https://www.bilibili.com/video/${m[1]}`;
  if (host === 'nicovideo.jp' && (m = p.match(/^\/watch\/([^/?#]+)/))) return `https://www.nicovideo.jp/watch/${m[1]}`;
  if ((host === 'ok.ru' || host === 'odnoklassniki.ru') && (m = p.match(/^\/video\/([^/?#]+)/))) return `https://ok.ru/video/${m[1]}`;
  if ((host === 'vk.com' || host === 'vkvideo.ru') && (m = p.match(/^\/(video-?\d+_\d+)/))) return `https://vk.com/${m[1]}`;

  return null;
}

// The DB keys episodes by URL, and the same page must resolve to the same key at
// lesson-generation time (popup) and playback (lesson mode). Extractor sites churn
// their URLs (YouTube's History-API &t=/&list=, tracking params), so collapse them
// to the canonical form; every other site is keyed by its raw href unchanged.
function canonicalUrl(href) {
  return extractorSourceUrl(href) || href;
}

// Fire-and-forget: record one quiz answer so the review page can show accuracy.
function recordAttempt(item, correct) {
  if (!lesson.level) return;
  sw('DB_RECORD_ATTEMPT', {
    url: canonicalUrl(location.href),
    level: lesson.level,
    word: item.word,
    reading: item.reading,
    correct,
  }).catch((e) => console.warn('[DramaDrill] attempt record failed:', e.message));
}

// Send a message to the service worker (which owns the database + Claude) and
// resolve to its `data` payload. Rejects on transport or handler errors.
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

// ISO audio-language → language name, and per-language default level. The
// episode's own language (from its Whisper audio_lang) decides which level to use,
// so watching a Korean show uses your TOPIK level even if Japanese is the active one.
const ISO_TO_NAME = { ja: 'japanese', ko: 'korean', zh: 'chinese' };
const LEVEL_DEFAULTS = { japanese: 'n3', korean: 'topik3', chinese: 'hsk3' };

async function initLessonMode() {
  const stored = await chrome.storage.local.get(['dramadrill_language', 'dramadrill_levels', 'dramadrill_level', 'dramadrill_quiz_mode']);
  lesson.mode = stored.dramadrill_quiz_mode || 'minimal';
  const levels = stored.dramadrill_levels || (stored.dramadrill_level ? { japanese: stored.dramadrill_level } : {});

  const url = canonicalUrl(location.href);
  console.log('[DramaDrill] initLessonMode — url:', url);

  try {
    const episode = await sw('DB_GET_EPISODE', { url });
    if (!episode) {
      console.log('[DramaDrill] no episode record for this page — transcribe it first');
      return;
    }
    console.log('[DramaDrill] episode:', episode.id, 'status:', episode.status, 'lang:', episode.audio_lang);
    if (episode.status !== 'ready') {
      console.log('[DramaDrill] episode not ready — status is', episode.status);
      return;
    }

    const epLang = ISO_TO_NAME[episode.audio_lang] || stored.dramadrill_language || 'japanese';
    const level = levels[epLang] || LEVEL_DEFAULTS[epLang];
    if (!level) {
      console.log('[DramaDrill] no level set for', epLang, '— open extension settings');
      return;
    }

    // Backfill the episode title from the page if the DB doesn't have one yet.
    if (!episode.title) {
      const t = pageTitle();
      if (t) sw('DB_UPDATE_EPISODE', { url, patch: { title: t } }).catch(() => {});
    }

    const data = await sw('DB_GET_LESSON', { episodeId: episode.id, level });
    if (!data?.plan) {
      console.log('[DramaDrill] no lesson plan for level', level, '— generate one first');
      return;
    }

    lesson.items     = data.plan.sort((a, b) => a.timestamp - b.timestamp);
    lesson.nextIdx   = 0;
    lesson.active    = true;
    lesson.episodeId = episode.id;
    lesson.level     = level;

    console.log('[DramaDrill] lesson loaded —', lesson.items.length, 'items. First trigger at', lesson.items[0]?.timestamp, '+5s');
    showOverlay(`📚 Lesson loaded — ${lesson.items.length} vocab items`, 3000);
    waitForVideoAndAttach();
  } catch (e) {
    console.error('[DramaDrill] lesson init failed:', e.message);
  }
}

function episodeUrlMatches(current, stored) {
  // Exact match first; fall back to origin+pathname (handles extra query params like timestamps)
  if (current === stored) return true;
  try {
    const norm = (u) => { const x = new URL(u); return x.origin + x.pathname; };
    return norm(current) === norm(stored);
  } catch { return false; }
}

function waitForVideoAndAttach() {
  const video = document.querySelector('video');
  if (video) {
    video.addEventListener('timeupdate', () => onLessonTimeUpdate(video));
    return;
  }
  setTimeout(waitForVideoAndAttach, 1500);
}

function onLessonTimeUpdate(video) {
  if (!lesson.active || lesson.showing || video.paused) return;

  const item = lesson.items[lesson.nextIdx];
  if (!item) {
    lesson.active = false;
    return;
  }

  const ct = video.currentTime;
  // Pause after the sentence containing the word finishes.
  // cue_end is the end of the Japanese subtitle cue; fall back to timestamp + 3s.
  const pauseAt = item.cue_end || (item.timestamp + 5);

  // Skip if we seeked past this item
  if (ct > pauseAt + 5) {
    lesson.nextIdx++;
    return;
  }

  if (ct >= pauseAt) {
    lesson.showing = true;
    if (lesson.mode === 'minimal') {
      showMinimalOverlay(item, () => {
        lesson.nextIdx++;
        lesson.showing = false;
      });
    } else {
      video.pause();
      showQuizOverlay(item, () => {
        lesson.nextIdx++;
        lesson.showing = false;
        video.play();
      });
    }
  }
}

function showQuizOverlay(item, onDone) {
  const overlay = document.createElement('div');
  overlay.id = 'dramadrill-quiz';
  Object.assign(overlay.style, {
    position: 'fixed', inset: '0', zIndex: '2147483646',
    background: 'rgba(0,0,0,0.84)',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontFamily: 'system-ui,-apple-system,sans-serif',
  });

  const card = document.createElement('div');
  Object.assign(card.style, {
    background: '#1a1a2e', border: '1px solid #2a2a40', borderRadius: '14px',
    padding: '26px 30px', width: '480px', maxWidth: '92vw', color: '#e0e0e0',
    boxShadow: '0 24px 80px rgba(0,0,0,0.7)',
  });

  // ── Header ─────────────────────────────────────────────────────────────
  const header = document.createElement('div');
  Object.assign(header.style, { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '18px' });

  const logoEl = document.createElement('img');
  logoEl.src = chrome.runtime.getURL('icons/icon-drill.png');
  logoEl.alt = 'DramaDrill';
  Object.assign(logoEl.style, { width: '18px', height: '18px', display: 'block' });

  const titleEl = document.createElement('span');
  Object.assign(titleEl.style, {
    fontSize: '11px', fontWeight: '700', color: '#a78bfa',
    textTransform: 'uppercase', letterSpacing: '0.07em',
  });
  titleEl.textContent = 'Vocab Quiz';

  const progress = document.createElement('span');
  Object.assign(progress.style, { fontSize: '11px', color: '#3a3a5a', marginLeft: '6px' });
  progress.textContent = `${lesson.nextIdx + 1} / ${lesson.items.length}`;

  const skipBtn = document.createElement('button');
  skipBtn.textContent = 'Skip';
  Object.assign(skipBtn.style, {
    marginLeft: 'auto', background: 'none', border: '1px solid #2a2a40',
    color: '#555', borderRadius: '4px', padding: '3px 10px',
    fontSize: '11px', cursor: 'pointer',
  });

  header.append(logoEl, titleEl, progress, skipBtn);
  card.appendChild(header);

  // ── Prompt ─────────────────────────────────────────────────────────────
  const promptEl = document.createElement('div');
  Object.assign(promptEl.style, { fontSize: '16px', fontWeight: '500', color: '#fff', marginBottom: '16px' });
  promptEl.textContent = item.engagement?.prompt || 'Which word did you just hear?';
  card.appendChild(promptEl);

  // ── Options ─────────────────────────────────────────────────────────────
  const options = item.engagement?.options || [];
  const optsWrap = document.createElement('div');
  Object.assign(optsWrap.style, { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '4px' });

  let answered = false;
  let onKey = null;

  function dismiss() {
    if (onKey) document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    onDone();
  }
  skipBtn.addEventListener('click', dismiss);

  // ── Hint — reveals the English translation of the sentence the word is in ─
  let hintBtn = null, hintText = null;
  if (item.example_meaning) {
    hintText = document.createElement('div');
    Object.assign(hintText.style, {
      fontSize: '13px', color: '#c0c0d0', fontStyle: 'italic',
      marginTop: '12px', display: 'none', padding: '9px 12px',
      background: 'rgba(76,59,171,0.12)', border: '1px solid rgba(76,59,171,0.3)',
      borderRadius: '8px',
    });
    hintText.textContent = `💡 “${item.example_meaning}”`;

    hintBtn = document.createElement('button');
    Object.assign(hintBtn.style, {
      marginTop: '12px', background: 'none', border: '1px solid #2a2a40',
      color: '#a78bfa', borderRadius: '8px', padding: '8px 14px',
      fontSize: '13px', fontWeight: '500', cursor: 'pointer', width: '100%',
    });
    hintBtn.textContent = '💡 Show hint';
    hintBtn.addEventListener('click', () => {
      hintText.style.display = '';
      hintBtn.style.display = 'none';
    });
  }

  options.forEach((opt, idx) => {
    const btn = document.createElement('button');
    Object.assign(btn.style, {
      background: '#111120', border: '1.5px solid #2a2a40',
      borderRadius: '8px', padding: '10px 14px',
      textAlign: 'left', cursor: 'pointer', color: '#e0e0e0',
      display: 'flex', alignItems: 'baseline', gap: '8px',
    });

    const numEl = document.createElement('span');
    Object.assign(numEl.style, {
      fontSize: '11px', fontWeight: '700', color: '#4c3bab',
      background: 'rgba(76,59,171,0.18)', borderRadius: '4px',
      padding: '1px 5px', marginRight: '2px', flexShrink: '0',
    });
    numEl.textContent = String(idx + 1);

    const wordEl = document.createElement('span');
    Object.assign(wordEl.style, { fontSize: '17px', fontWeight: '700', color: '#fff' });
    wordEl.textContent = opt.word;

    const readingEl = document.createElement('span');
    Object.assign(readingEl.style, { fontSize: '13px', color: '#a78bfa' });
    readingEl.textContent = opt.reading;

    const meaningEl = document.createElement('span');
    Object.assign(meaningEl.style, { fontSize: '12px', color: '#666', marginLeft: 'auto' });
    meaningEl.textContent = opt.meaning;

    btn.append(numEl, wordEl, readingEl, meaningEl);

    btn.addEventListener('mouseenter', () => { if (!answered) btn.style.borderColor = '#4c3bab'; });
    btn.addEventListener('mouseleave', () => { if (!answered) btn.style.borderColor = '#2a2a40'; });

    btn.addEventListener('click', () => {
      if (answered) return;
      answered = true;
      optsWrap.querySelectorAll('button').forEach((b) => { b.style.cursor = 'default'; });
      if (hintBtn) hintBtn.style.display = 'none';

      if (opt.correct) {
        btn.style.borderColor = '#16a34a';
        btn.style.background = '#052e16';
      } else {
        btn.style.borderColor = '#dc2626';
        btn.style.background = '#2d0a0a';
        // Highlight correct option
        optsWrap.querySelectorAll('button').forEach((b, i) => {
          if (options[i]?.correct) { b.style.borderColor = '#16a34a'; b.style.background = '#052e16'; }
        });
      }

      recordAttempt(item, opt.correct);
      appendWordDetails(card, item, opt.correct, dismiss);
    });

    optsWrap.appendChild(btn);
  });

  onKey = function(e) {
    const n = parseInt(e.key, 10);
    if (n >= 1 && n <= options.length) {
      e.stopPropagation();
      e.preventDefault();
      const btns = optsWrap.querySelectorAll('button');
      if (btns[n - 1]) btns[n - 1].click();
    }
  };
  document.addEventListener('keydown', onKey, true);

  card.appendChild(optsWrap);
  if (hintBtn) card.append(hintBtn, hintText);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
}

function appendWordDetails(card, item, wasCorrect, onContinue) {
  // Result banner
  const result = document.createElement('div');
  Object.assign(result.style, {
    marginTop: '14px', padding: '8px 12px', borderRadius: '6px',
    fontSize: '13px', fontWeight: '600',
    background: wasCorrect ? '#052e16' : '#2d0a0a',
    color: wasCorrect ? '#4ade80' : '#f87171',
  });
  result.textContent = wasCorrect ? '✓ Correct!' : '✗ Not quite — correct answer highlighted above';
  card.appendChild(result);

  // Word details block
  const details = document.createElement('div');
  Object.assign(details.style, {
    background: '#0f0f1a', border: '1px solid #1e1e35',
    borderRadius: '8px', padding: '12px 14px',
    marginTop: '12px', marginBottom: '14px',
  });

  const wordLine = document.createElement('div');
  Object.assign(wordLine.style, { display: 'flex', alignItems: 'baseline', gap: '10px', marginBottom: '6px' });

  const w = document.createElement('span');
  Object.assign(w.style, { fontSize: '22px', fontWeight: '700', color: '#fff' });
  w.textContent = item.word;

  const r = document.createElement('span');
  Object.assign(r.style, { fontSize: '14px', color: '#a78bfa' });
  r.textContent = item.reading;

  const m = document.createElement('span');
  Object.assign(m.style, { fontSize: '13px', color: '#888' });
  m.textContent = item.meaning;

  wordLine.append(w, r, m);
  details.appendChild(wordLine);

  if (item.example) {
    const ex = document.createElement('div');
    Object.assign(ex.style, { fontSize: '13px', color: '#d4d4d8', fontStyle: 'italic', marginBottom: '3px' });
    ex.textContent = `「${item.example}」`;
    details.appendChild(ex);

    if (item.example_meaning) {
      const exm = document.createElement('div');
      Object.assign(exm.style, { fontSize: '12px', color: '#555' });
      exm.textContent = item.example_meaning;
      details.appendChild(exm);
    }
  }

  if (item.why) {
    const why = document.createElement('div');
    Object.assign(why.style, {
      fontSize: '11px', color: '#3a3a5a', marginTop: '8px',
      borderTop: '1px solid #1e1e35', paddingTop: '8px',
    });
    why.textContent = item.why;
    details.appendChild(why);
  }

  card.appendChild(details);

  // Continue button
  const cont = document.createElement('button');
  Object.assign(cont.style, {
    background: '#4c3bab', color: '#fff', border: 'none',
    borderRadius: '8px', padding: '10px 20px',
    fontSize: '14px', fontWeight: '500', cursor: 'pointer', width: '100%',
  });
  cont.textContent = lesson.nextIdx + 1 < lesson.items.length
    ? 'Continue watching →'
    : 'Finish lesson ✓';
  cont.addEventListener('click', onContinue);
  card.appendChild(cont);
}

function showMinimalOverlay(item, onDone) {
  const overlay = document.createElement('div');
  overlay.id = 'dramadrill-quiz';
  Object.assign(overlay.style, {
    position: 'fixed', width: '320px',  // bottom/right set by anchorOverlayToVideo
    zIndex: '2147483645',
    background: 'rgba(10,10,20,0.82)',
    borderRadius: '12px', border: '1px solid rgba(255,255,255,0.08)',
    backdropFilter: 'blur(6px)',
    fontFamily: 'system-ui,-apple-system,sans-serif', color: '#e0e0e0',
    overflow: 'hidden',
  });

  // ── Phase 1: question ─────────────────────────────────────────────────────
  const questionView = document.createElement('div');
  Object.assign(questionView.style, { padding: '14px 16px' });

  const header = document.createElement('div');
  Object.assign(header.style, { display: 'flex', alignItems: 'center', marginBottom: '10px' });

  const progressEl = document.createElement('span');
  Object.assign(progressEl.style, {
    fontSize: '10px', color: '#4c3bab', fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: '0.06em',
  });
  progressEl.textContent = `${lesson.nextIdx + 1} / ${lesson.items.length}`;

  const dismissBtn = document.createElement('button');
  dismissBtn.textContent = '×';
  Object.assign(dismissBtn.style, {
    marginLeft: 'auto', background: 'none', border: 'none',
    color: '#555', fontSize: '18px', cursor: 'pointer', lineHeight: '1', padding: '0 2px',
  });

  let answered = false;
  let onKey = null;
  let anchorCleanup = null;
  let pendingResult = null;
  function dismiss() {
    if (onKey) document.removeEventListener('keydown', onKey, true);
    if (pendingResult) clearTimeout(pendingResult);
    if (anchorCleanup) anchorCleanup();
    overlay.remove();
    onDone();
  }
  dismissBtn.addEventListener('click', dismiss);

  header.append(progressEl, dismissBtn);
  questionView.appendChild(header);

  const promptEl = document.createElement('div');
  Object.assign(promptEl.style, {
    fontSize: '13px', fontWeight: '500', color: '#c0c0d8', marginBottom: '10px',
  });
  promptEl.textContent = item.engagement?.prompt || 'Which word did you just hear?';
  questionView.appendChild(promptEl);

  const options = item.engagement?.options || [];
  const optsWrap = document.createElement('div');
  Object.assign(optsWrap.style, { display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '10px' });

  const meaningEls = [];  // English of each option, revealed only after answering

  options.forEach((opt, idx) => {
    const btn = document.createElement('button');
    Object.assign(btn.style, {
      background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.1)',
      borderRadius: '7px', padding: '8px 12px',
      textAlign: 'left', cursor: 'pointer', color: '#e0e0e0',
      display: 'flex', alignItems: 'baseline', gap: '8px', width: '100%',
    });

    const numEl = document.createElement('span');
    Object.assign(numEl.style, {
      fontSize: '10px', fontWeight: '700', color: '#4c3bab',
      background: 'rgba(76,59,171,0.18)', borderRadius: '3px',
      padding: '1px 4px', marginRight: '2px', flexShrink: '0',
    });
    numEl.textContent = String(idx + 1);

    const wordEl = document.createElement('span');
    Object.assign(wordEl.style, { fontSize: '15px', fontWeight: '700', color: '#fff' });
    wordEl.textContent = opt.word;

    // Furigana — shown during the question so the user can choose by reading.
    const readingEl = document.createElement('span');
    Object.assign(readingEl.style, { fontSize: '12px', color: '#a78bfa' });
    readingEl.textContent = opt.reading || '';

    // English meaning — hidden until the user answers (revealed in state 2).
    const meaningEl = document.createElement('span');
    Object.assign(meaningEl.style, { fontSize: '11px', color: '#888', marginLeft: 'auto', display: 'none' });
    meaningEl.textContent = opt.meaning;
    meaningEls.push(meaningEl);

    btn.append(numEl, wordEl, readingEl, meaningEl);

    btn.addEventListener('mouseenter', () => { if (!answered) btn.style.borderColor = 'rgba(124,58,237,0.6)'; });
    btn.addEventListener('mouseleave', () => { if (!answered) btn.style.borderColor = 'rgba(255,255,255,0.1)'; });

    btn.addEventListener('click', () => {
      if (answered) return;
      answered = true;
      optsWrap.querySelectorAll('button').forEach((b) => { b.style.cursor = 'default'; });

      // State 2: reveal the English of every option so the user can compare all four.
      meaningEls.forEach((m) => { m.style.display = ''; });

      if (opt.correct) {
        btn.style.borderColor = '#16a34a';
        btn.style.background = 'rgba(5,46,22,0.7)';
      } else {
        btn.style.borderColor = '#dc2626';
        btn.style.background = 'rgba(45,10,10,0.7)';
        optsWrap.querySelectorAll('button').forEach((b, i) => {
          if (options[i]?.correct) {
            b.style.borderColor = '#16a34a';
            b.style.background = 'rgba(5,46,22,0.7)';
          }
        });
      }

      recordAttempt(item, opt.correct);

      // Hold the revealed options briefly so the user can read all meanings,
      // then transition to the result detail view (state 3).
      pendingResult = setTimeout(() => showResult(opt.correct), 1500);
    });

    optsWrap.appendChild(btn);
  });

  onKey = function(e) {
    const n = parseInt(e.key, 10);
    if (n >= 1 && n <= options.length) {
      e.stopPropagation();
      e.preventDefault();
      const btns = optsWrap.querySelectorAll('button');
      if (btns[n - 1]) btns[n - 1].click();
    }
  };
  document.addEventListener('keydown', onKey, true);

  questionView.appendChild(optsWrap);

  // ── Hint — reveals the English translation of the sentence the word is in ─
  const hintText = document.createElement('div');
  Object.assign(hintText.style, {
    fontSize: '12px', color: '#c0c0d0', fontStyle: 'italic',
    marginBottom: '10px', display: 'none', padding: '7px 10px',
    background: 'rgba(76,59,171,0.12)', border: '1px solid rgba(76,59,171,0.3)',
    borderRadius: '7px',
  });
  if (item.example_meaning) {
    hintText.textContent = `💡 “${item.example_meaning}”`;
    questionView.appendChild(hintText);
  }

  const btnRow = document.createElement('div');
  Object.assign(btnRow.style, { display: 'flex', gap: '6px' });

  const hintBtn = document.createElement('button');
  Object.assign(hintBtn.style, {
    flex: '1', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
    background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.12)',
    borderRadius: '7px', padding: '7px 10px',
    color: '#c0c0d0', fontSize: '12px', fontWeight: '600', cursor: 'pointer',
  });
  hintBtn.textContent = '💡 Hint';
  hintBtn.addEventListener('click', () => {
    hintText.style.display = '';
    hintBtn.style.display = 'none';
  });

  const rewindBtn = document.createElement('button');
  Object.assign(rewindBtn.style, {
    flex: '1', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px',
    background: 'rgba(76,59,171,0.25)', border: '1px solid rgba(76,59,171,0.5)',
    borderRadius: '7px', padding: '7px 14px',
    color: '#a78bfa', fontSize: '12px', fontWeight: '600', cursor: 'pointer',
  });
  rewindBtn.textContent = '↺ Replay';
  rewindBtn.addEventListener('click', () => { videoSeek(item.cue_start ?? item.timestamp); });

  if (item.example_meaning) btnRow.appendChild(hintBtn);
  btnRow.appendChild(rewindBtn);
  questionView.appendChild(btnRow);

  overlay.appendChild(questionView);

  // ── Phase 2: result (auto-dismiss after 4.5s) ─────────────────────────────
  function showResult(wasCorrect) {
    questionView.remove();

    const resultView = document.createElement('div');
    Object.assign(resultView.style, { padding: '14px 16px' });

    const banner = document.createElement('div');
    Object.assign(banner.style, {
      fontSize: '13px', fontWeight: '600', marginBottom: '10px',
      padding: '6px 10px', borderRadius: '6px',
      background: wasCorrect ? 'rgba(5,46,22,0.8)' : 'rgba(45,10,10,0.8)',
      color: wasCorrect ? '#4ade80' : '#f87171',
    });
    banner.textContent = wasCorrect ? '✓ Correct!' : '✗ Incorrect — correct answer highlighted above';
    resultView.appendChild(banner);

    const wordLine = document.createElement('div');
    Object.assign(wordLine.style, { display: 'flex', alignItems: 'baseline', gap: '8px', marginBottom: '6px' });

    const w = document.createElement('span');
    Object.assign(w.style, { fontSize: '18px', fontWeight: '700', color: '#fff' });
    w.textContent = item.word;

    const r = document.createElement('span');
    Object.assign(r.style, { fontSize: '13px', color: '#a78bfa' });
    r.textContent = item.reading;

    const m = document.createElement('span');
    Object.assign(m.style, { fontSize: '12px', color: '#888' });
    m.textContent = item.meaning;

    wordLine.append(w, r, m);
    resultView.appendChild(wordLine);

    if (item.example) {
      const ex = document.createElement('div');
      Object.assign(ex.style, { fontSize: '12px', color: '#c0c0d0', fontStyle: 'italic', marginBottom: '2px' });
      ex.textContent = `「${item.example}」`;
      resultView.appendChild(ex);

      if (item.example_meaning) {
        const exm = document.createElement('div');
        Object.assign(exm.style, { fontSize: '11px', color: '#555' });
        exm.textContent = item.example_meaning;
        resultView.appendChild(exm);
      }
    }

    const timerBar = document.createElement('div');
    Object.assign(timerBar.style, {
      height: '2px', background: '#1e1e35', borderRadius: '1px',
      marginTop: '12px', overflow: 'hidden',
    });
    const timerFill = document.createElement('div');
    Object.assign(timerFill.style, {
      height: '100%', background: '#4c3bab', width: '100%',
      transition: 'width 4.5s linear',
    });
    timerBar.appendChild(timerFill);
    resultView.appendChild(timerBar);

    overlay.appendChild(resultView);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => { timerFill.style.width = '0%'; });
    });

    setTimeout(() => { if (onKey) document.removeEventListener('keydown', onKey, true); if (anchorCleanup) anchorCleanup(); overlay.remove(); onDone(); }, 4500);
  }

  document.body.appendChild(overlay);
  anchorCleanup = anchorOverlayToVideo(overlay);
}

// ── 7b. SPA navigation handling ───────────────────────────────────────────
// kisskh.co (and similar) route between episodes via history.pushState without
// a full page reload, so this content script keeps running. Detected stream /
// subtitle URLs would otherwise accumulate across episodes, and the popup picks
// the *first* match — meaning episode N could be transcribed using episode N-1's
// stale HLS/SRT URLs. We can't reliably patch the page's history API from the
// isolated world, so poll location.href and reset on change.
let lastSeenUrl = location.href;

function resetDetectionState() {
  state.networkHits.length = 0;
  state.trackHits.length = 0;
  state.domHits.length = 0;
  state.videoStreams.length = 0;
  state.youtubeTimedtext = null;
  lastDomSample = '';
  domSampleCount = 0;
}

function onSpaNavigation() {
  console.log('[DramaDrill] SPA navigation detected →', location.href);
  resetDetectionState();

  // Tear down the previous episode's lesson so we don't quiz with stale items.
  lesson.active = false;
  lesson.items = [];
  lesson.nextIdx = 0;
  lesson.showing = false;
  document.getElementById('dramadrill-quiz')?.remove();

  // Re-scan for the new episode's <track> elements and reload the lesson plan.
  scanTrackElements();
  setTimeout(scanTrackElements, 3000);
  setTimeout(scanTrackElements, 8000);
  initLessonMode();
}

setInterval(() => {
  if (location.href !== lastSeenUrl) {
    lastSeenUrl = location.href;
    onSpaNavigation();
  }
}, 1000);

// Kick off lesson mode
initLessonMode();

// ── 6. Respond to popup queries ───────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'GET_STATE') {
    sendResponse({
      networkHits: state.networkHits,
      trackHits: state.trackHits,
      domHits: state.domHits,
      videoStreams: state.videoStreams,
      youtubeTimedtext: state.youtubeTimedtext,
      url: canonicalUrl(location.href),
      title: pageTitle(),
      timestamp: Date.now(),
    });
  }
  if (message.type === 'VIDEO_SEEK') { videoSeek(message.seconds); sendResponse({ ok: true }); }
  if (message.type === 'VIDEO_PAUSE') { videoPause(); sendResponse({ ok: true }); }
  if (message.type === 'VIDEO_PLAY')  { videoPlay();  sendResponse({ ok: true }); }
  if (message.type === 'VIDEO_TEST')  { runVideoControlTest(); sendResponse({ ok: true }); }
  if (message.type === 'SHOW_OVERLAY') { showOverlay(message.text, message.duration); sendResponse({ ok: true }); }
  return true;
});
