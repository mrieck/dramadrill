/**
 * native.js — talks to the DramaDrill native helper (com.dramadrill.tutor) over a
 * long-lived chrome.runtime.connectNative port. The helper runs yt-dlp / ffmpeg
 * / Whisper (things a browser can't) and streams progress back.
 *
 * A live native port also keeps the MV3 service worker alive: each inbound
 * message resets its idle timer, and the helper heartbeats every ~8s.
 */
const HOST = 'com.dramadrill.tutor';

// Ping the helper to see if it's installed and which tools are present.
// Resolves { installed, tools?, error? } and never rejects.
export function probeTools(timeoutMs = 6000) {
  return new Promise((resolve) => {
    let port;
    try { port = chrome.runtime.connectNative(HOST); }
    catch (e) { return resolve({ installed: false, error: e.message }); }

    let settled = false;
    const finish = (val) => { if (settled) return; settled = true; try { port.disconnect(); } catch (_) {} resolve(val); };
    const timer = setTimeout(() => finish({ installed: true, tools: null, error: 'timeout' }), timeoutMs);

    port.onMessage.addListener((msg) => {
      if (msg && msg.type === 'pong') { clearTimeout(timer); finish({ installed: true, tools: msg.tools }); }
    });
    port.onDisconnect.addListener(() => {
      clearTimeout(timer);
      if (!settled) { settled = true; resolve({ installed: false, error: chrome.runtime.lastError?.message || 'not installed' }); }
    });

    try { port.postMessage({ action: 'ping' }); }
    catch (e) { finish({ installed: false, error: e.message }); }
  });
}

// Cancel hook for the transcription currently in flight (the helper only runs
// one at a time). Disconnecting the port closes the helper's stdin, which makes
// it SIGTERM yt-dlp/ffmpeg/whisper and exit.
let activeCancel = null;
export function cancelTranscribe() {
  if (activeCancel) activeCancel();
}

// Run a transcription. `params` = { hlsUrl, audioLang, openaiKey, englishSrtUrl? }
// (audioLang 'auto' = let Whisper detect). `onProgress({ stage, detail })` is
// called for each progress message. Resolves to { cues, detectedLang,
// englishCues, englishSrtRaw } or rejects with an Error.
export function transcribe(params, onProgress) {
  return new Promise((resolve, reject) => {
    let port;
    try { port = chrome.runtime.connectNative(HOST); }
    catch (e) { return reject(new Error('Native helper not installed — run install.sh. (' + e.message + ')')); }

    let done = false;
    const finish = (fn, arg) => { if (done) return; done = true; activeCancel = null; try { port.disconnect(); } catch (_) {} fn(arg); };
    activeCancel = () => finish(reject, new Error('cancelled'));

    port.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'progress') { if (msg.detail !== 'heartbeat') onProgress?.(msg); }
      else if (msg.type === 'result') finish(resolve, { cues: msg.cues, detectedLang: msg.detectedLang, englishCues: msg.englishCues, englishSrtRaw: msg.englishSrtRaw });
      else if (msg.type === 'error') finish(reject, new Error(msg.message || 'transcription failed'));
      else if (msg.type === 'cancelled') finish(reject, new Error('cancelled'));
    });
    port.onDisconnect.addListener(() => {
      if (!done) { done = true; activeCancel = null; reject(new Error(chrome.runtime.lastError?.message || 'native helper disconnected')); }
    });

    try { port.postMessage({ action: 'transcribe', ...params }); }
    catch (e) { finish(reject, new Error(e.message)); }
  });
}

// Persist a generated lesson to a JSON file under the helper's `../lessons/`
// (the browser can't write files itself). `payload` = { name, data }. Resolves
// { path } or rejects. Callers treat failure as a soft warning, never fatal.
export function saveLesson({ name, data }) {
  return new Promise((resolve, reject) => {
    let port;
    try { port = chrome.runtime.connectNative(HOST); }
    catch (e) { return reject(new Error('Native helper not installed (' + e.message + ')')); }

    let settled = false;
    const finish = (fn, arg) => { if (settled) return; settled = true; try { port.disconnect(); } catch (_) {} fn(arg); };

    port.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'saved') finish(resolve, { path: msg.path });
      else if (msg.type === 'error') finish(reject, new Error(msg.message || 'save failed'));
    });
    port.onDisconnect.addListener(() => {
      if (!settled) { settled = true; reject(new Error(chrome.runtime.lastError?.message || 'native helper disconnected')); }
    });

    try { port.postMessage({ action: 'save_lesson', name, data }); }
    catch (e) { finish(reject, new Error(e.message)); }
  });
}
