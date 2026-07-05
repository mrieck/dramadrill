/**
 * injected.js — runs in PAGE context (main world), not the extension isolated world.
 * Patches fetch + XHR to intercept subtitle file responses before the player sees them.
 * Dispatches CustomEvents that content.js can hear.
 */
(function () {
  if (window.__dramadrillInjected) return;
  window.__dramadrillInjected = true;

  const SUBTITLE_URL_PATTERNS = [
    /\.vtt(\?|$)/i,
    /\.srt(\?|$)/i,
    /subtitle/i,
    /caption/i,
    /timedtext/i,
    /transcript/i,
    /sub(title)?s?\//i,
  ];

  const SUBTITLE_CONTENT_TYPES = [
    'text/vtt',
    'text/srt',
    'application/x-subrip',
    'text/plain',
  ];

  // Video stream URL detection
  const VIDEO_URL_PATTERNS = [
    /\.m3u8(\?|$)/i,
    /\.mpd(\?|$)/i,
    /\.mp4(\?|$)/i,
    /\.ts(\?|$)/i,
    /manifest.*\.(json|mpd|m3u8)/i,
    /\/playlist\//i,
    /hls\//i,
    /dash\//i,
    /stream/i,
    /video\//i,
  ];
  const VIDEO_CONTENT_TYPES = [
    'application/vnd.apple.mpegurl',
    'application/x-mpegurl',
    'video/mp4',
    'video/mp2t',
    'application/dash+xml',
  ];

  // URLs that match a broad video pattern (e.g. `/videos/`, `/streams/`) but are
  // really subtitles, thumbnail sprites, or API metadata. Seen on Viki:
  //   …/videos/123v/timed_comments/all.json   (live comments)
  //   …/videos/123v/auth_subtitles/en.vtt     (subtitles — handled separately)
  //   …/streams/123v/preview.vtt              (scrubbing-thumbnail sprite track)
  const NON_VIDEO_URL_PATTERNS = [
    /\.(vtt|srt)(\?|$)/i,
    /timed_comments/i,
    /auth_subtitles/i,
    /\/subtitles?\//i,
    /\/captions?\//i,
    /\/preview\//i,
    /preview\.vtt/i,
  ];

  function looksLikeVideoUrl(url) {
    // Exclude obvious non-video hits (ads, tracking, thumbnails)
    if (/\.(png|jpg|jpeg|gif|webp|svg|ico|css|js)(\?|$)/i.test(url)) return false;
    if (/analytics|tracking|pixel|beacon|telemetry/i.test(url)) return false;
    if (NON_VIDEO_URL_PATTERNS.some((re) => re.test(url))) return false;
    return VIDEO_URL_PATTERNS.some((re) => re.test(url));
  }

  function looksLikeVideoContentType(ct) {
    if (!ct) return false;
    return VIDEO_CONTENT_TYPES.some((t) => ct.includes(t));
  }

  function looksLikeSubtitleUrl(url) {
    return SUBTITLE_URL_PATTERNS.some((re) => re.test(url));
  }

  function looksLikeSubtitleContentType(ct) {
    if (!ct) return false;
    return SUBTITLE_CONTENT_TYPES.some((t) => ct.includes(t));
  }

  function looksLikeSubtitleBody(text) {
    if (!text || text.length < 10) return false;
    return (
      text.startsWith('WEBVTT') ||
      /^\d+\r?\n\d{2}:\d{2}/.test(text) ||
      text.includes('-->') ||
      /<tt[\s>]/.test(text)
    );
  }

  function guessFormat(url, contentType, body) {
    if (body && body.startsWith('WEBVTT')) return 'VTT';
    if (body && /^\d+\r?\n\d{2}:\d{2}/.test(body)) return 'SRT';
    if (body && /<tt[\s>]/.test(body)) return 'TTML';
    if (contentType && contentType.includes('json')) return 'JSON';
    if (url && url.includes('.vtt')) return 'VTT';
    if (url && url.includes('.srt')) return 'SRT';
    if (url && url.includes('timedtext')) return 'YouTube-XML';
    return 'unknown';
  }

  function emit(type, detail) {
    document.dispatchEvent(new CustomEvent('dramadrill:detected', { detail: { type, ...detail } }));
  }

  // Detect JSON payloads that are subtitle track config arrays.
  // Handles kisskh.co pattern: [{"src":"...en.srt","label":"English","land":"en"}, ...]
  function tryExtractSubtitleConfig(url, text) {
    if (!text || text.length < 20) return false;
    if (!text.includes('.srt') && !text.includes('.vtt')) return false;
    try {
      const parsed = JSON.parse(text);
      const arr = Array.isArray(parsed)
        ? parsed
        : (parsed.subtitles || parsed.tracks || parsed.captions || parsed.subtitle || null);
      if (!Array.isArray(arr) || arr.length === 0) return false;
      const tracks = arr.filter((t) => {
        if (!t || typeof t !== 'object') return false;
        const src = t.src || t.url || t.file || '';
        return src.includes('.srt') || src.includes('.vtt');
      });
      if (tracks.length === 0) return false;
      emit('subtitle-config', {
        url,
        tracks: tracks.map((t) => ({
          src: t.src || t.url || t.file,
          label: t.label || t.language || t.lang || t.land || '',
          lang: t.lang || t.land || t.language || '',
          isDefault: !!(t.default || t.selected),
          format: (t.src || t.url || t.file || '').includes('.vtt') ? 'VTT' : 'SRT',
        })),
        format: 'subtitle-config',
        sample: text.slice(0, 500),
        fullLength: text.length,
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  function processResponse(method, url, ct, text) {
    const isSubUrl = looksLikeSubtitleUrl(url);
    const isSubCt = looksLikeSubtitleContentType(ct);
    const isVideoUrl = looksLikeVideoUrl(url);
    const isVideoCt = looksLikeVideoContentType(ct);
    const isJson = ct.includes('json') ||
      (text && (text.trimStart().startsWith('[') || text.trimStart().startsWith('{')));

    // Video stream URLs — emit first, separate from subtitle logic
    if (isVideoUrl || isVideoCt) {
      const isM3u8 = url.includes('.m3u8') || (ct && ct.includes('mpegurl'));
      const isMpd  = /\.mpd(\?|$)/i.test(url) || (ct && ct.includes('dash+xml'));
      emit('video-stream', {
        url,
        contentType: ct,
        format: isM3u8 ? 'HLS' : isMpd ? 'DASH' : url.includes('.mp4') ? 'MP4' : url.includes('.ts') ? 'TS-segment' : 'video',
        sample: text ? text.slice(0, 300) : '',
        isM3u8,
        // A playlist/manifest we can hand straight to yt-dlp (HLS or DASH),
        // as opposed to a single segment or progressive file.
        isManifest: isM3u8 || isMpd,
      });
    }

    // JSON subtitle config takes priority — emit once with all tracks
    if (isJson && tryExtractSubtitleConfig(url, text)) return;

    if (isSubUrl || isSubCt || looksLikeSubtitleBody(text)) {
      emit(method, {
        url,
        contentType: ct,
        format: guessFormat(url, ct, text),
        sample: text ? text.slice(0, 500) : '',
        fullLength: text ? text.length : 0,
        corsBlocked: !text && isSubUrl,
      });
    }
  }

  // ── Fetch interception ────────────────────────────────────────────────────
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const request = args[0];
    const url = typeof request === 'string' ? request : request instanceof Request ? request.url : '';

    const response = await originalFetch.apply(this, args);
    const ct = response.headers.get('content-type') || '';
    const isSubUrl = looksLikeSubtitleUrl(url);
    const isSubCt = looksLikeSubtitleContentType(ct);
    const isJson = ct.includes('json');

    if (isSubUrl || isSubCt || isJson) {
      try {
        const clone = response.clone();
        const text = await clone.text();
        processResponse('fetch', url, ct, text);
      } catch (_) {
        // CORS-opaque response — still record the URL so popup can fetch via background
        if (isSubUrl) processResponse('fetch', url, ct, '');
      }
    }

    return response;
  };

  // ── XHR interception ──────────────────────────────────────────────────────
  const XHROpen = XMLHttpRequest.prototype.open;
  const XHRSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__dramadrillUrl = url;
    return XHROpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', function () {
      const url = this.__dramadrillUrl || '';
      const ct = this.getResponseHeader('content-type') || '';
      const text = this.responseText || '';
      processResponse('xhr', url, ct, text);
    });
    return XHRSend.apply(this, args);
  };

  // ── HLS manifest scan ─────────────────────────────────────────────────────
  document.addEventListener('dramadrill:detected', (e) => {
    const d = e.detail;
    if (d.sample && d.sample.includes('#EXT-X-MEDIA') && d.sample.includes('SUBTITLES')) {
      const matches = d.sample.matchAll(/#EXT-X-MEDIA:TYPE=SUBTITLES[^\n]*/g);
      for (const m of matches) {
        const uriMatch = m[0].match(/URI="([^"]+)"/);
        const langMatch = m[0].match(/LANGUAGE="([^"]+)"/);
        emit('hls-manifest', {
          url: d.url,
          subtitleUri: uriMatch ? uriMatch[1] : null,
          language: langMatch ? langMatch[1] : null,
          format: 'HLS-VTT',
          sample: m[0],
          fullLength: m[0].length,
        });
      }
    }
  });
})();
