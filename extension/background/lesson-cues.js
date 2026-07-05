/**
 * lesson-cues.js — anchor lesson-plan vocab items to their real subtitle cues.
 * Direct port of the old server module (pure JS, unchanged logic).
 *
 * Claude's returned `timestamp` is an unreliable guess, but it copies the
 * `example` sentence verbatim from the transcript. So we locate each vocab
 * item's subtitle cue by matching example text against the cues, then derive
 * timing from the real cue.
 */

// Strip whitespace + JP/ASCII punctuation so Whisper spacing quirks don't break matching.
export function normalizeJa(s) {
  return (s || '').replace(/\s+/g, '').replace(/[、。「」『』（）()？！?!,.・…　]/g, '');
}

// Longest-common-substring length (DP, O(n·m)).
export function longestCommonSubstr(a, b) {
  let best = 0;
  const dp = new Array(b.length + 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    let prev = 0;
    for (let j = 0; j < b.length; j++) {
      const tmp = dp[j + 1];
      if (a[i] === b[j]) { dp[j + 1] = prev + 1; if (dp[j + 1] > best) best = dp[j + 1]; }
      else dp[j + 1] = 0;
      prev = tmp;
    }
  }
  return best;
}

// Returns the cue best matching item.example, or null if no cue clears the threshold.
export function matchCueByText(item, cues) {
  const ex = normalizeJa(item.example);
  if (!ex) return null;
  let best = null, bestScore = 0;
  for (const c of cues) {
    const score = longestCommonSubstr(ex, normalizeJa(c.text));
    if (score > bestScore) { bestScore = score; best = c; }
  }
  if (!best) return null;
  const need = Math.max(4, Math.ceil(0.5 * Math.min(ex.length, normalizeJa(best.text).length)));
  return bestScore >= need ? best : null;
}

// Annotate each plan item with its real cue's start/end times (and correct the
// timestamp), matching by example text. Re-sorts chronologically. Mutates and
// returns the plan array.
export function annotatePlanWithCues(plan, cues, tag = '[lesson]') {
  let unmatched = 0;
  for (const item of plan) {
    const cue = matchCueByText(item, cues);
    if (cue) {
      item.cue_start = cue.start;
      item.cue_end = cue.end;
      item.timestamp = cue.start;
    } else {
      unmatched++;
      console.warn(`${tag} no cue match for "${item.word}" (example: ${String(item.example).slice(0, 40)}) — keeping Claude timestamp ${item.timestamp}`);
    }
  }
  plan.sort((a, b) => a.timestamp - b.timestamp);
  if (unmatched) console.warn(`${tag} ${unmatched}/${plan.length} items had no confident cue match`);
  return plan;
}
