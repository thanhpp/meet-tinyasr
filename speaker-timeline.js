const IGNORED_CSRC = 42;
const MIN_AUDIO_LEVEL = 0.01;
const MERGE_GAP_MS = 600;
const ACTIVE_HOLD_MS = 1200;
const MAX_INTERVALS = 20000;
const ATTRIBUTION_TOLERANCE_MS = 250;
const DEFAULT_WORD_DURATION_S = 0.2;
const OTHERS = Object.freeze({ speakerLabel: "Others", speakerIndex: 0 });

function isValidCsrc(csrcId) {
  return (
    csrcId === null ||
    (typeof csrcId === "number" && Number.isInteger(csrcId) && csrcId >= 0)
  );
}

function isNewlineToken(word) {
  return word.text === "\n" || word.text === "\n\n";
}

function overlapMs(aStart, aEnd, bStart, bEnd) {
  return Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
}

export function createSpeakerTimeline() {
  const csrcToSpeaker = new Map();
  let nextSpeakerIndex = 1;
  let intervals = [];
  let active = null;

  function reset() {
    csrcToSpeaker.clear();
    nextSpeakerIndex = 1;
    intervals = [];
    active = null;
  }

  function insertInterval(entry) {
    let i = intervals.length - 1;
    while (i >= 0 && intervals[i].startMs > entry.startMs) i -= 1;
    const prev = i >= 0 ? intervals[i] : null;
    if (
      prev &&
      prev.speakerIndex === entry.speakerIndex &&
      entry.startMs - prev.endMs <= MERGE_GAP_MS
    ) {
      if (entry.endMs > prev.endMs) prev.endMs = entry.endMs;
    } else {
      intervals.splice(i + 1, 0, entry);
    }
    if (intervals.length > MAX_INTERVALS) {
      intervals.splice(0, intervals.length - MAX_INTERVALS);
    }
  }

  function recordSpeaker(csrcId, audioLevel, ts) {
    if (
      !isValidCsrc(csrcId) ||
      typeof audioLevel !== "number" ||
      !Number.isFinite(audioLevel) ||
      audioLevel < 0 ||
      audioLevel > 1 ||
      typeof ts !== "number" ||
      !Number.isFinite(ts) ||
      ts <= 0
    ) {
      return;
    }

    if (csrcId === IGNORED_CSRC) return;

    if (csrcId === null || audioLevel <= MIN_AUDIO_LEVEL) {
      active = null;
      return;
    }

    let speaker = csrcToSpeaker.get(csrcId);
    if (!speaker) {
      speaker = {
        speakerLabel: `Speaker ${nextSpeakerIndex}`,
        speakerIndex: nextSpeakerIndex,
      };
      nextSpeakerIndex += 1;
      csrcToSpeaker.set(csrcId, speaker);
    }

    if (!active || ts >= active.lastTs) {
      active = {
        speakerLabel: speaker.speakerLabel,
        speakerIndex: speaker.speakerIndex,
        lastTs: ts,
      };
    }

    insertInterval({
      startMs: ts,
      endMs: ts,
      speakerLabel: speaker.speakerLabel,
      speakerIndex: speaker.speakerIndex,
    });
  }

  function currentSpeaker() {
    if (active && Date.now() - active.lastTs <= ACTIVE_HOLD_MS) {
      return {
        speakerLabel: active.speakerLabel,
        speakerIndex: active.speakerIndex,
      };
    }
    return { ...OTHERS };
  }

  function bestSpeakerInWindow(rangeStart, rangeEnd) {
    const totals = new Map();
    let best = null;
    let bestOverlap = -1;

    for (let i = 0; i < intervals.length; i += 1) {
      const iv = intervals[i];
      if (iv.endMs < rangeStart) continue;
      if (iv.startMs > rangeEnd) break;
      const ov = overlapMs(rangeStart, rangeEnd, iv.startMs, iv.endMs);
      if (ov < 0) continue;
      const total = (totals.get(iv.speakerIndex) ?? 0) + ov;
      totals.set(iv.speakerIndex, total);
      if (total > bestOverlap) {
        bestOverlap = total;
        best = iv;
      }
    }

    return best
      ? { speakerLabel: best.speakerLabel, speakerIndex: best.speakerIndex }
      : null;
  }

  function attributeWord(word, sessionStartMs) {
    if (
      !Number.isFinite(sessionStartMs) ||
      typeof word.start !== "number" ||
      !Number.isFinite(word.start)
    ) {
      return { ...OTHERS };
    }
    const wStartMs = sessionStartMs + word.start * 1000;
    const endSec =
      typeof word.end === "number" && Number.isFinite(word.end) && word.end >= word.start
        ? word.end
        : word.start + DEFAULT_WORD_DURATION_S;
    const wEndMs = sessionStartMs + endSec * 1000;

    return (
      bestSpeakerInWindow(wStartMs, wEndMs) ||
      bestSpeakerInWindow(
        wStartMs - ATTRIBUTION_TOLERANCE_MS,
        wEndMs + ATTRIBUTION_TOLERANCE_MS,
      ) ||
      { ...OTHERS }
    );
  }

  function smoothSingleWordGlitches(assigned) {
    const runs = [];
    for (let i = 0; i < assigned.length; i += 1) {
      const item = assigned[i];
      if (item.newline) continue;
      const last = runs[runs.length - 1];
      if (last && last.speaker.speakerLabel === item.speaker.speakerLabel) {
        last.indices.push(i);
      } else {
        runs.push({ speaker: item.speaker, indices: [i] });
      }
    }

    for (let r = 1; r < runs.length - 1; r += 1) {
      const run = runs[r];
      if (run.indices.length !== 1) continue;
      const prev = runs[r - 1].speaker;
      const next = runs[r + 1].speaker;
      if (prev.speakerLabel !== OTHERS.speakerLabel && prev.speakerLabel === next.speakerLabel) {
        assigned[run.indices[0]].speaker = { ...prev };
      }
    }
  }

  function attributeWords(words, sessionStartMs) {
    if (!Array.isArray(words) || words.length === 0) return [];

    const assigned = [];
    for (const word of words) {
      if (!word || typeof word.text !== "string") continue;
      if (isNewlineToken(word)) {
        assigned.push({ word, newline: true, speaker: null });
      } else {
        assigned.push({
          word,
          newline: false,
          speaker: attributeWord(word, sessionStartMs),
        });
      }
    }

    smoothSingleWordGlitches(assigned);

    const segments = [];
    let current = null;
    for (const item of assigned) {
      const speaker = item.newline
        ? current
          ? { speakerLabel: current.speakerLabel, speakerIndex: current.speakerIndex }
          : { ...OTHERS }
        : item.speaker;

      if (!current || current.speakerLabel !== speaker.speakerLabel) {
        if (current) {
          const text = current.out.trim();
          if (text) {
            segments.push({
              speakerLabel: current.speakerLabel,
              speakerIndex: current.speakerIndex,
              text,
            });
          }
        }
        current = {
          speakerLabel: speaker.speakerLabel,
          speakerIndex: speaker.speakerIndex,
          out: "",
        };
      }

      if (!item.newline && current.out && !current.out.endsWith("\n") && !item.word.join) {
        current.out += " ";
      }
      current.out += item.word.text;
    }

    if (current) {
      const text = current.out.trim();
      if (text) {
        segments.push({
          speakerLabel: current.speakerLabel,
          speakerIndex: current.speakerIndex,
          text,
        });
      }
    }

    return segments;
  }

  return { reset, recordSpeaker, currentSpeaker, attributeWords };
}
