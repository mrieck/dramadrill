/**
 * vtt.js — subtitle parsers, ported from the old server (pipeline.js parseSrt +
 * server.js parseVtt). Turn raw .srt / .vtt text into [{start, end, text}] cues.
 */

// Parse an SRT file. Timestamps look like `00:01:02,500`.
export function parseSrt(text) {
  const cues = [];
  const blocks = (text || '').trim().split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.trim().split('\n');
    if (lines.length < 2) continue;
    const timeLine = lines.find((l) => l.includes('-->'));
    if (!timeLine) continue;
    const [rawStart, rawEnd] = timeLine.split('-->').map((s) => s.trim());
    const textLines = lines.slice(lines.indexOf(timeLine) + 1).filter(Boolean);
    const txt = textLines.join(' ').trim();
    if (txt) cues.push({ start: parseSrtTs(rawStart), end: parseSrtTs(rawEnd), text: txt });
  }
  return cues;
}

function parseSrtTs(t) {
  const [hms, ms] = t.replace(',', '.').split('.');
  const [h, m, s] = hms.split(':').map(Number);
  return h * 3600 + m * 60 + s + Number('0.' + (ms || '0'));
}

// Parse a WEBVTT file. Timestamps look like `01:02.500` or `00:01:02.500`.
export function parseVtt(text) {
  const cues = [];
  const blocks = (text || '').replace(/^WEBVTT[^\n]*\n/, '').trim().split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.trim().split('\n');
    const timeLine = lines.find((l) => l.includes('-->'));
    if (!timeLine) continue;
    const [rawStart, rawEnd] = timeLine.split('-->').map((s) => s.trim().split(' ')[0]);
    const txt = lines.slice(lines.indexOf(timeLine) + 1).join(' ').trim();
    if (txt) cues.push({ start: parseVttTs(rawStart), end: parseVttTs(rawEnd), text: txt });
  }
  return cues;
}

function parseVttTs(t) {
  const parts = t.split(':').map(Number);
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

// Best-effort auto-detect: WEBVTT header or `-->` with `.` fractional seconds
// means VTT; otherwise fall back to SRT. Both share enough structure that this
// is only used when the source format is unknown.
export function parseSubtitles(text, format) {
  const f = (format || '').toLowerCase();
  if (f.includes('vtt')) return parseVtt(text);
  if (f.includes('srt')) return parseSrt(text);
  if (/^﻿?WEBVTT/.test(text || '')) return parseVtt(text);
  return parseSrt(text);
}
