const ALIGN = 16;
const IN_CAP = 4096;
const OUT_CAP = 16384;

const OP = {
  normalizeLegacyEntries: 8,
  getCatalog: 9,
};

const HAS_LABEL = 1;
const HAS_INDEX = 2;
const HAS_START = 1;
const HAS_END = 2;
const JOIN = 4;
const U32_MAX = 0xffffffff;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

async function fetchWasmBytes() {
  const response = await fetch(new URL("./meet_tinyasr.wasm", import.meta.url));
  if (!response.ok) throw new Error("Could not load meet_tinyasr.wasm");
  return response.arrayBuffer();
}

const asText = (value) => (typeof value === "string" ? value : String(value ?? ""));
const asNumber = (value) => (typeof value === "number" ? value : NaN);

// Upper bounds of the encoded sizes; one UTF-16 unit is at most 3 UTF-8 bytes.
const textBound = (text) => 4 + 3 * text.length;
const segmentBound = (s) => 5 + textBound(asText(s.speakerLabel)) + textBound(asText(s.text));
const wordBound = (w) => 17 + textBound(w.text);
const entryBound = (e) => 16 + textBound(asText(e.channel)) + textBound(asText(e.time)) + segmentBound(e);
const listBound = (items, itemBound) => items.reduce((sum, item) => sum + itemBound(item), 4);

function createWriter(buffer, ptr, cap) {
  const view = new DataView(buffer, ptr, cap);
  const bytes = new Uint8Array(buffer, ptr, cap);
  let at = 0;
  const writer = {
    u8(value) {
      view.setUint8(at, value);
      at += 1;
    },
    u32(value) {
      view.setUint32(at, value, true);
      at += 4;
    },
    f64(value) {
      view.setFloat64(at, value, true);
      at += 8;
    },
    raw(text) {
      at += encoder.encodeInto(text, bytes.subarray(at)).written;
    },
    text(text) {
      const { written } = encoder.encodeInto(text, bytes.subarray(at + 4));
      view.setUint32(at, written, true);
      at += 4 + written;
    },
    list(items, write) {
      writer.u32(items.length);
      for (const item of items) write(writer, item);
    },
    get length() {
      return at;
    },
  };
  return writer;
}

function createReader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const reader = {
    u8() {
      at += 1;
      return view.getUint8(at - 1);
    },
    u32() {
      at += 4;
      return view.getUint32(at - 4, true);
    },
    f64() {
      at += 8;
      return view.getFloat64(at - 8, true);
    },
    text() {
      const length = reader.u32();
      at += length;
      return decoder.decode(bytes.subarray(at - length, at));
    },
    list: (read) => Array.from({ length: reader.u32() }, () => read(reader)),
  };
  return reader;
}

function writeWord(writer, word) {
  const hasStart = typeof word.start === "number";
  const hasEnd = typeof word.end === "number";
  writer.u8((hasStart ? HAS_START : 0) | (hasEnd ? HAS_END : 0) | (word.join ? JOIN : 0));
  writer.f64(hasStart ? word.start : 0);
  writer.f64(hasEnd ? word.end : 0);
  writer.text(word.text);
}

function writeSegment(writer, segment) {
  const { speakerLabel, speakerIndex, text } = segment;
  const hasLabel = typeof speakerLabel === "string";
  const hasIndex = Number.isInteger(speakerIndex) && speakerIndex >= 0 && speakerIndex <= U32_MAX;
  writer.u8((hasLabel ? HAS_LABEL : 0) | (hasIndex ? HAS_INDEX : 0));
  writer.u32(hasIndex ? speakerIndex : 0);
  writer.text(hasLabel ? speakerLabel : "");
  writer.text(asText(text));
}

function writeEntry(writer, entry) {
  writer.f64(asNumber(entry.id));
  writer.f64(asNumber(entry.sessionId));
  writer.text(asText(entry.channel));
  writer.text(asText(entry.time));
  writeSegment(writer, entry);
}

function readSegment(reader) {
  const flags = reader.u8();
  const speakerIndex = reader.u32();
  const speakerLabel = reader.text();
  const segment = { text: reader.text() };
  if (flags & HAS_LABEL) segment.speakerLabel = speakerLabel;
  if (flags & HAS_INDEX) segment.speakerIndex = speakerIndex;
  return segment;
}

/** Applies a `replaceChannel` result to the entry list that it was computed from. */
export function mergeReplacement(entries, { sessionId, channel, time, upserts, deleteIds }) {
  const pending = new Map(upserts.map((upsert) => [upsert.id, upsert]));
  const removed = new Set(deleteIds);
  const kept = entries.flatMap((entry) => {
    if (removed.has(entry.id)) return [];
    const upsert = pending.get(entry.id);
    if (!upsert) return [entry];
    pending.delete(entry.id);
    const { speakerLabel, speakerIndex, ...rest } = entry;
    return [{ ...rest, ...upsert }];
  });
  const appended = [...pending.values()].map((upsert) => ({ sessionId, channel, time, ...upsert }));
  return { entries: [...kept, ...appended], appended: appended.length };
}

/**
 * `transcriptSnapshot` returns `{ entries, nextId }`, the authoritative copy of
 * the transcript. The WASM transcript is a cache that reloads from it.
 */
export async function createWasmClient(bytes, transcriptSnapshot = () => ({ entries: [], nextId: 1 })) {
  const module = await WebAssembly.compile(bytes ?? (await fetchWasmBytes()));
  if (WebAssembly.Module.imports(module).length !== 0) {
    throw new Error("meet_tinyasr.wasm must not import anything");
  }

  let exports = null;
  let input = null;
  let output = null;
  let timelineHandle = 0n;
  let transcriptHandle = 0n;
  let transcriptSynced = false;

  function alloc(cap) {
    const ptr = exports.blood_alloc(cap, ALIGN) >>> 0;
    if (!ptr) throw new Error("WASM allocation failed");
    return { ptr, cap };
  }

  function grow(buffer, needed) {
    const next = alloc(Math.max(needed, buffer.cap * 2));
    exports.blood_free(buffer.ptr, buffer.cap);
    return next;
  }

  function instantiate() {
    exports = new WebAssembly.Instance(module, {}).exports;
    exports.__wasm_call_ctors?.();
    input = alloc(IN_CAP);
    output = alloc(OUT_CAP);
  }

  // A trapped instance rejects re-entry, so it is dropped with its stored state.
  function discard() {
    exports = input = output = null;
    timelineHandle = transcriptHandle = 0n;
    transcriptSynced = false;
  }

  function guarded(body) {
    try {
      if (!exports) instantiate();
      return body();
    } catch (err) {
      if (!output || err instanceof WebAssembly.RuntimeError) discard();
      throw err;
    }
  }

  function accept(result, name) {
    if (!result) throw new Error(`meet_tinyasr.wasm rejected ${name}`);
    return result;
  }

  /** Returns the number of input bytes that `write` produced. */
  function send(bound, write) {
    if (bound > input.cap) input = grow(input, bound);
    const writer = createWriter(exports.memory.buffer, input.ptr, input.cap);
    write(writer);
    return writer.length;
  }

  /** `run` returns `len + 1`; the result views WASM memory until the next call. */
  function receive(name, run) {
    for (;;) {
      const length = accept(Number(run(output.ptr, output.cap)), name) - 1;
      if (length <= output.cap) return new Uint8Array(exports.memory.buffer, output.ptr, length);
      output = grow(output, length);
    }
  }

  function callJson(op, payload) {
    return guarded(() => {
      const request = encoder.encode(JSON.stringify(payload));
      if (request.length > input.cap) input = grow(input, request.length);
      new Uint8Array(exports.memory.buffer).set(request, input.ptr);
      for (;;) {
        const needed = accept(Number(exports.mt_call(op, input.ptr, request.length, output.ptr, output.cap)), `op ${op}`);
        if (needed <= output.cap) {
          return JSON.parse(decoder.decode(new Uint8Array(exports.memory.buffer, output.ptr, needed)));
        }
        output = grow(output, needed);
      }
    });
  }

  function resetTimeline() {
    guarded(() => {
      timelineHandle = accept(exports.mt_timeline_reset(timelineHandle), "timeline reset");
    });
  }

  function withTimeline(body) {
    return guarded(() => {
      if (!timelineHandle) resetTimeline();
      return body();
    });
  }

  function formatWords(words) {
    return guarded(() => {
      const valid = (Array.isArray(words) ? words : []).filter((w) => typeof w?.text === "string");
      const length = send(listBound(valid, wordBound), (w) => w.list(valid, writeWord));
      return decoder.decode(receive("words", (out, cap) => exports.mt_format_words_bin(input.ptr, length, out, cap)));
    });
  }

  function attributeWords(words, sessionStartMs) {
    return withTimeline(() => {
      const valid = (Array.isArray(words) ? words : []).filter((w) => typeof w?.text === "string");
      const length = send(listBound(valid, wordBound), (w) => w.list(valid, writeWord));
      const reply = receive("words", (out, cap) =>
        exports.mt_attribute_words_bin(timelineHandle, asNumber(sessionStartMs), input.ptr, length, out, cap)
      );
      return createReader(reply).list(readSegment);
    });
  }

  function resetStoredTranscript(nextId) {
    transcriptHandle = accept(exports.mt_transcript_reset(transcriptHandle, nextId), "transcript reset");
  }

  function syncTranscript() {
    if (transcriptSynced) return;
    const { entries, nextId } = transcriptSnapshot();
    resetStoredTranscript(nextId);
    const length = send(listBound(entries, entryBound), (w) => w.list(entries, writeEntry));
    accept(exports.mt_transcript_load_bin(transcriptHandle, nextId, input.ptr, length), "transcript load");
    transcriptSynced = true;
  }

  // Any failure leaves the cache in doubt, so the next call reloads it.
  function withTranscript(body) {
    try {
      return guarded(() => {
        syncTranscript();
        return body();
      });
    } catch (err) {
      transcriptSynced = false;
      throw err;
    }
  }

  function appendEntry(entry) {
    withTranscript(() => {
      const length = send(entryBound(entry), (w) => writeEntry(w, entry));
      receive("entry", (out, cap) => exports.mt_transcript_append_bin(transcriptHandle, input.ptr, length, out, cap));
    });
  }

  function replaceChannel({ sessionId, channel, time, segments }) {
    return withTranscript(() => {
      const bound = 8 + textBound(channel) + textBound(time) + listBound(segments, segmentBound);
      const length = send(bound, (w) => {
        w.f64(sessionId);
        w.text(channel);
        w.text(time);
        w.list(segments, writeSegment);
      });
      const reader = createReader(
        receive("replacement", (out, cap) =>
          exports.mt_transcript_replace_bin(transcriptHandle, input.ptr, length, out, cap)
        )
      );
      const nextId = reader.f64();
      const upserts = reader.list(() => ({ id: reader.f64(), ...readSegment(reader) }));
      const deleteIds = reader.list(() => reader.f64());
      return { sessionId, channel, time, upserts, deleteIds, nextId };
    });
  }

  function transcriptMarkdown(label) {
    return withTranscript(() => {
      const length = send(3 * label.length, (w) => w.raw(label));
      return decoder.decode(
        receive("markdown", (out, cap) => exports.mt_transcript_markdown_bin(transcriptHandle, input.ptr, length, out, cap))
      );
    });
  }

  instantiate();
  resetTimeline();

  return {
    resetTimeline,
    recordSpeaker(csrcId, audioLevel, ts) {
      if (csrcId !== null && typeof csrcId !== "number") return;
      if (typeof audioLevel !== "number" || typeof ts !== "number") return;
      withTimeline(() => {
        const hasCsrc = csrcId === null ? 0 : 1;
        accept(exports.mt_record_speaker(timelineHandle, hasCsrc, csrcId ?? 0, audioLevel, ts), "speaker event");
      });
    },
    currentSpeaker(nowMs = Date.now()) {
      const speakerIndex = withTimeline(() => exports.mt_current_speaker(timelineHandle, nowMs) >>> 0);
      return { speakerLabel: speakerIndex ? `Speaker ${speakerIndex}` : "Others", speakerIndex };
    },
    attributeWords,
    formatWords,
    appendEntry,
    replaceChannel,
    transcriptMarkdown,
    /** The snapshot was replaced as a whole. */
    invalidateTranscript() {
      transcriptSynced = false;
    },
    resetTranscript(nextId) {
      if (!transcriptSynced) return;
      try {
        guarded(() => resetStoredTranscript(nextId));
      } catch (err) {
        transcriptSynced = false;
        throw err;
      }
    },
    normalizeLegacyEntries: (raw) => callJson(OP.normalizeLegacyEntries, { raw }).entries,
    getCatalog: () => callJson(OP.getCatalog, {}),
    dispose: discard,
  };
}
