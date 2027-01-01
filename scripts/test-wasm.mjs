import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const bytes = readFileSync(new URL("../extension/meet_tinyasr.wasm", import.meta.url));
const fixtures = JSON.parse(
  readFileSync(new URL("./fixtures/parity-fixtures.json", import.meta.url), "utf8")
);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const OP = { reset: 1, record: 2, current: 3, formatWords: 5 };

// Records the FFI transfer sizes and linear memory of every instance the client creates,
// and traps the export named by `stats.trap` once.
const stats = { maxIn: 0, maxOut: 0, memory: null, trap: null, calls: {} };
const RealInstance = WebAssembly.Instance;
// Argument positions of the input length in each buffer export.
const INPUT_LENGTH_AT = {
  mt_call: 2,
  mt_format_words_bin: 1,
  mt_attribute_words_bin: 3,
  mt_transcript_load_bin: 3,
  mt_transcript_append_bin: 2,
  mt_transcript_replace_bin: 2,
  mt_transcript_markdown_bin: 2,
};
WebAssembly.Instance = function (module, imports) {
  const real = new RealInstance(module, imports).exports;
  stats.memory = real.memory;
  const traced = { ...real };
  for (const [name, at] of Object.entries(INPUT_LENGTH_AT)) {
    traced[name] = (...args) => {
      if (stats.trap === name) {
        stats.trap = null;
        throw new WebAssembly.RuntimeError("injected trap");
      }
      stats.calls[name] = (stats.calls[name] ?? 0) + 1;
      const result = real[name](...args);
      stats.maxIn = Math.max(stats.maxIn, args[at]);
      if (name !== "mt_transcript_load_bin") stats.maxOut = Math.max(stats.maxOut, Number(result));
      return result;
    };
  }
  return { exports: traced };
};
const { createWasmClient, mergeReplacement } = await import("../extension/wasm-client.js");

const NEW_EXPORTS = [
  "mt_timeline_reset",
  "mt_record_speaker",
  "mt_current_speaker",
  "mt_format_words_bin",
  "mt_attribute_words_bin",
  "mt_transcript_reset",
  "mt_transcript_load_bin",
  "mt_transcript_append_bin",
  "mt_transcript_replace_bin",
  "mt_transcript_markdown_bin",
];

let mirror = { entries: [], nextId: 1 };
const snapshot = () => mirror;

function useMirror(client, entries, nextId) {
  mirror = { entries: structuredClone(entries), nextId };
  client.invalidateTranscript();
}

function markdownOf(label, entries) {
  const lines = entries.map(
    (e) => `- **[${e.time}] ${e.speakerLabel || (e.channel === "mic" ? "You" : "Others")}:** ${e.text}\n`
  );
  return `# Transcript (${label})\n\n${lines.join("")}`;
}

function replace(client, request) {
  const replacement = client.replaceChannel(request);
  const { entries } = mergeReplacement(mirror.entries, replacement);
  mirror = { entries, nextId: replacement.nextId };
  return {
    entries,
    upsertIds: replacement.upserts.map((u) => u.id),
    deleteIds: replacement.deleteIds,
    nextId: replacement.nextId,
  };
}

function testModuleShape() {
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), [], "wasm must have no imports");
  const names = WebAssembly.Module.exports(module).map((e) => e.name);
  for (const name of ["bw_call", "mt_call", "blood_alloc", "blood_free", "memory", ...NEW_EXPORTS]) {
    assert.ok(names.includes(name), `missing export ${name}`);
  }
}

function testRuntimeFiles() {
  for (const name of ["blood-boot-prod.min.js", "blood-host.min.js", "blood-net.min.js"]) {
    assert.ok(existsSync(new URL(`../extension/${name}`, import.meta.url)), `missing extension/${name}`);
  }
}

async function instantiateRaw() {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const exports = instance.exports;
  exports.__wasm_call_ctors?.();
  const put = (data) => {
    const ptr = exports.blood_alloc(Math.max(data.length, 1), 16) >>> 0;
    assert.ok(ptr, "allocation failed");
    new Uint8Array(exports.memory.buffer).set(data, ptr);
    return ptr;
  };
  const alloc = (cap) => put(new Uint8Array(cap));
  const read = (ptr, len) => new Uint8Array(exports.memory.buffer, ptr, len).slice();
  return { exports, put, alloc, read };
}

function testTimeline(client) {
  for (const { name, steps } of fixtures.timeline) {
    client.resetTimeline();
    for (const [index, step] of steps.entries()) {
      const where = `timeline "${name}" step ${index}`;
      if (step.op === "record") {
        client.recordSpeaker(step.csrcId, step.audioLevel, step.ts);
      } else if (step.op === "recordRange") {
        for (let i = 0; i < step.count; i++) {
          const csrc = step.csrcIds[i % step.csrcIds.length];
          client.recordSpeaker(csrc, step.audioLevel, step.startTs + i * step.stepMs);
        }
      } else if (step.op === "current") {
        assert.deepEqual(client.currentSpeaker(step.nowMs), step.expect, where);
      } else if (step.op === "attribute") {
        assert.deepEqual(client.attributeWords(step.words, step.sessionStartMs), step.expect, where);
      } else if (step.op === "reset") {
        client.resetTimeline();
      } else {
        assert.fail(`${where}: unknown op ${step.op}`);
      }
    }
  }
}

function testPureOps(client) {
  for (const t of fixtures.formatWords) {
    assert.equal(client.formatWords(t.words), t.expect, t.name);
  }
  for (const t of fixtures.replaceChannelSegments) {
    useMirror(client, t.input.entries, t.input.nextId);
    assert.deepEqual(replace(client, t.input), t.expect, t.name);
    assert.equal(client.transcriptMarkdown("x"), markdownOf("x", mirror.entries), `${t.name}: stored copy`);
  }
  for (const t of fixtures.buildMarkdown) {
    useMirror(client, t.input.entries, 1000);
    assert.equal(client.transcriptMarkdown(t.input.label), t.expect, t.name);
  }
  for (const t of fixtures.legacyEntries) {
    assert.deepEqual(client.normalizeLegacyEntries(t.raw), t.expect, t.name);
  }
}

function testCatalog(client) {
  const { langLabelCases, ...expected } = fixtures.catalog;
  const catalog = client.getCatalog();
  assert.deepEqual(catalog, expected);
  for (const { code, expect } of langLabelCases) {
    assert.equal(catalog.langLabels[code] || code, expect, `lang label ${code}`);
  }
  const english = catalog.models.filter((m) => m.langs.includes("en")).map((m) => m.file);
  assert.deepEqual(english, ["en-ru-uk.tzf"]);
}

function testGrowth(client) {
  const words = Array.from({ length: 4000 }, (_, i) => ({ text: `word${i}` }));
  assert.equal(client.formatWords(words), words.map((w) => w.text).join(" "));
  assert.ok(stats.maxIn > 4096 && stats.maxOut > 16384, "growth path was not exercised");
}

async function testRawContract() {
  const { exports, put, alloc, read } = await instantiateRaw();
  const out = alloc(256);
  const call = (op, data, cap = 256) =>
    Number(exports.mt_call(op, put(data), data.length, out, cap));
  const json = (value) => encoder.encode(JSON.stringify(value));

  const request = json({ words: [{ text: "a".repeat(40) }] });
  new Uint8Array(exports.memory.buffer, out, 256).fill(0x7a);
  const needed = call(OP.formatWords, request, 8);
  assert.ok(needed > 8, "short buffer must report the needed length");
  assert.ok(read(out, 256).every((b) => b === 0x7a), "short buffer must stay unwritten");
  assert.equal(call(OP.formatWords, request, needed), needed);
  assert.equal(JSON.parse(decoder.decode(read(out, needed))).text, "a".repeat(40));

  const invalid = [
    [OP.formatWords, encoder.encode("{not json")],
    [OP.formatWords, new Uint8Array([0x7b, 0xff, 0x7d])],
    [OP.formatWords, json([1, 2])],
    [OP.formatWords, new Uint8Array(0)],
    [99, json({})],
    [OP.current, json({ nowMs: 1 })],
    [OP.current, json({ handle: "123456789", nowMs: 1 })],
    [OP.record, json({ handle: "x" })],
  ];
  for (const [op, data] of invalid) {
    assert.equal(call(op, data), 0, `op ${op} must reject ${decoder.decode(data)}`);
  }
}

const SESSION_MS = 1_800_000_000_000;

const heard = (client, words) => client.attributeWords(words, SESSION_MS).map((s) => `${s.speakerIndex}:${s.text}`);
const said = (text, start, end = start + 0.1) => ({ text, start, end });

function testSpeakerEdges(client) {
  client.resetTimeline();
  client.recordSpeaker(0, 0.5, SESSION_MS);
  assert.equal(client.currentSpeaker(SESSION_MS).speakerIndex, 1, "CSRC 0 is a speaker");
  for (const ignored of [NaN, Infinity, -1, 1.5, 42, undefined, "7"]) {
    client.recordSpeaker(ignored, 0, SESSION_MS + 1);
    client.recordSpeaker(ignored, 0.5, SESSION_MS + 1);
  }
  client.recordSpeaker(5, "0.5", SESSION_MS + 1);
  client.recordSpeaker(5, 0.5, String(SESSION_MS + 1));
  assert.equal(client.currentSpeaker(SESSION_MS + 1).speakerIndex, 1, "invalid events change nothing");
  client.recordSpeaker(null, 0.5, SESSION_MS + 2);
  assert.equal(client.currentSpeaker(SESSION_MS + 2).speakerIndex, 0, "null clears the speaker");

  client.resetTimeline();
  client.recordSpeaker(1, 0.5, SESSION_MS + 5000);
  client.recordSpeaker(2, 0.5, SESSION_MS);
  client.recordSpeaker(3, 0.5, SESSION_MS);
  assert.deepEqual(heard(client, [said("early", 0), said("late", 5)]), ["2:early", "1:late"]);
  assert.deepEqual(heard(client, [said("tolerance", 0.25, 0.3)]), ["2:tolerance"]);
  assert.deepEqual(heard(client, [said("beyond", 0.251, 0.3)]), ["0:beyond"]);
  assert.deepEqual(heard(client, [said("ahead", 4.65, 4.75)]), ["1:ahead"]);
  assert.deepEqual(client.attributeWords([said("a", 0)], undefined), [
    { speakerLabel: "Others", speakerIndex: 0, text: "a" },
  ]);
  assert.deepEqual(client.attributeWords([], SESSION_MS), []);

  client.resetTimeline();
  for (let csrc = 100; csrc < 400; csrc++) client.recordSpeaker(csrc, 0.5, SESSION_MS + csrc * 1000);
  assert.deepEqual(heard(client, [said("many", 399)]), ["300:many"]);
}

function testText(client) {
  assert.equal(client.formatWords([]), "");
  assert.equal(client.formatWords(undefined), "");
  assert.equal(client.formatWords([{ text: "\n\n" }, { text: "\u3000" }]), "");
  const unicode = [{ text: "x\uFEFFy" }, { text: "Привіт 👋" }, { text: ",", join: 1 }, { text: "\n" }, { text: "中" }];
  assert.equal(client.formatWords(unicode), "x\uFEFFy Привіт 👋,\n中");
  assert.equal(client.formatWords([{ text: "\uD800" }]), "\uFFFD");
  client.resetTimeline();
  client.recordSpeaker(1, 0.5, SESSION_MS);
  assert.deepEqual(client.attributeWords([said("👋 Привіт", 0)], SESSION_MS), [
    { speakerLabel: "Speaker 1", speakerIndex: 1, text: "👋 Привіт" },
  ]);
}

const entry = (id, channel, text, sessionId = 1) => ({
  id,
  sessionId,
  channel,
  speakerLabel: channel === "mic" ? "You" : "Others",
  speakerIndex: 0,
  time: "10:00:00",
  text,
});

function append(client, next) {
  client.appendEntry(next);
  mirror = { entries: [...mirror.entries, next], nextId: next.id + 1 };
}

const assertStored = (client, message) =>
  assert.equal(client.transcriptMarkdown("d"), markdownOf("d", mirror.entries), message);

function testTranscript(client) {
  useMirror(client, [], 1);
  append(client, entry(1, "remote", "one"));
  append(client, entry(2, "mic", "two"));
  append(client, entry(3, "remote", "three"));
  assertStored(client, "appends");

  const grown = replace(client, {
    sessionId: 1,
    channel: "remote",
    time: "11:00:00",
    segments: [{ text: "\uFEFFсім 👋" }, { text: "b" }, { text: "c" }],
  });
  assert.deepEqual(grown.upsertIds, [1, 3, 4]);
  assert.deepEqual(grown.entries.map((e) => e.id), [1, 2, 3, 4]);
  assert.deepEqual(grown.entries[3], { ...entry(4, "remote", "c"), time: "11:00:00" });
  assert.ok(!("speakerLabel" in grown.entries[0]) && grown.entries[0].time === "10:00:00");
  assertStored(client, "growing replacement");

  const long = "x".repeat(40_000);
  const big = replace(client, { sessionId: 1, channel: "remote", time: "now", segments: [{ text: long }] });
  assert.deepEqual([big.upsertIds, big.deleteIds, big.nextId], [[1], [3, 4], 5], "retry applies the change once");
  assertStored(client, "replacement larger than the output buffer");
  assert.ok(stats.maxOut > 16384);

  mirror = { entries: [], nextId: 5 };
  client.resetTranscript(5);
  assertStored(client, "clear");
  const added = replace(client, { sessionId: 2, channel: "mic", time: "t", segments: [{ text: "after clear" }] });
  assert.deepEqual([added.upsertIds, added.nextId], [[5], 6], "clear keeps the next id");
  assertStored(client, "after clear");
}

function testTrapRecovery(client) {
  useMirror(client, [entry(1, "remote", "kept")], 2);
  assertStored(client);

  stats.trap = "mt_transcript_append_bin";
  const lost = entry(2, "mic", "during trap");
  assert.throws(() => client.appendEntry(lost), WebAssembly.RuntimeError);
  mirror = { entries: [...mirror.entries, lost], nextId: 3 };
  assertStored(client, "reload after a trapped append");

  stats.trap = "mt_transcript_replace_bin";
  const request = { sessionId: 1, channel: "remote", time: "t", segments: [{ text: "a" }, { text: "b" }] };
  assert.throws(() => client.replaceChannel(request), WebAssembly.RuntimeError);
  assert.deepEqual(replace(client, request).upsertIds, [1, 3]);
  assertStored(client, "reload after a trapped replacement");

  stats.trap = "mt_format_words_bin";
  assert.throws(() => client.formatWords([{ text: "a" }]), WebAssembly.RuntimeError);
  assert.equal(client.currentSpeaker(SESSION_MS).speakerLabel, "Others");
  assert.equal(client.formatWords([{ text: "a" }]), "a");
}

async function testBinaryContract() {
  const { exports, put, alloc, read } = await instantiateRaw();
  const out = alloc(256);
  const words = (texts) => {
    const parts = [];
    const u32 = (n) => Buffer.from(Uint32Array.of(n).buffer);
    parts.push(u32(texts.length));
    for (const text of texts) {
      const bytes = encoder.encode(text);
      parts.push(Buffer.alloc(17), u32(bytes.length), bytes);
    }
    return new Uint8Array(Buffer.concat(parts));
  };
  const format = (data, cap) => Number(exports.mt_format_words_bin(put(data), data.length, out, cap));

  assert.equal(format(words([]), 256), 1, "empty output is a success");
  const request = words(["a".repeat(40)]);
  new Uint8Array(exports.memory.buffer, out, 256).fill(0x7a);
  assert.equal(format(request, 8), 41);
  assert.ok(read(out, 256).every((b) => b === 0x7a), "short buffer must stay unwritten");
  assert.equal(format(request, 40), 41);
  assert.equal(decoder.decode(read(out, 40)), "a".repeat(40));
  assert.equal(format(request.subarray(0, 30), 256), 0, "truncated input is rejected");

  const empty = words([]);
  assert.equal(Number(exports.mt_attribute_words_bin(0n, 0, put(empty), empty.length, out, 256)), 0);
  assert.equal(Number(exports.mt_transcript_markdown_bin(0n, put(empty), 0, out, 256)), 0);
  assert.equal(exports.mt_record_speaker(0n, 1, 1, 0.5, 1), 0);
  assert.equal(exports.mt_transcript_load_bin(0n, 1, put(empty), empty.length), 0);
}
const INTERVALS = 20000;
const speakerAt = (second) => (Math.floor(second / 5) % 2) + 1;

function replayWords(from, count) {
  return Array.from({ length: count }, (_, i) => ({ text: `w${from + i}`, start: from + i, end: from + i + 0.1 }));
}

function expectedSegments(words) {
  const segments = [];
  for (const word of words) {
    const speaker = speakerAt(word.start);
    const last = segments.at(-1);
    if (last?.speakerIndex === speaker) last.text += ` ${word.text}`;
    else segments.push({ speakerLabel: `Speaker ${speaker}`, speakerIndex: speaker, text: word.text });
  }
  return segments;
}

function testReplay(client) {
  const runs = [];
  const windows = [0, 10000, INTERVALS - 20].map((from) => replayWords(from, 20));
  for (let run = 0; run < 3; run++) {
    client.resetTimeline();
    stats.maxIn = stats.maxOut = 0;
    const t0 = performance.now();
    for (let i = 0; i < INTERVALS; i++) {
      client.recordSpeaker(speakerAt(i), 0.5, SESSION_MS + i * 1000);
    }
    const t1 = performance.now();
    for (let i = 0; i < 600; i++) {
      const words = windows[i % windows.length];
      assert.deepEqual(client.attributeWords(words, SESSION_MS), expectedSegments(words));
      assert.equal(client.currentSpeaker(SESSION_MS + (INTERVALS - 1) * 1000).speakerIndex, speakerAt(INTERVALS - 1));
      client.formatWords(words);
    }
    const t2 = performance.now();
    assert.ok(stats.maxIn < 4096 && stats.maxOut < 4096, `history-sized transfer: ${stats.maxIn}/${stats.maxOut}`);
    assert.ok(stats.maxIn > 0 && stats.maxOut > 0, "transfers were not traced");
    runs.push({ recordMs: t1 - t0, partialMs: t2 - t1, memory: stats.memory.buffer.byteLength });
  }
  assert.equal(runs[2].memory, runs[1].memory, "WASM memory grows across repeated runs");
  for (const [i, r] of runs.entries()) {
    console.log(
      `replay run ${i + 1}: ${INTERVALS} records ${r.recordMs.toFixed(0)} ms, ` +
        `600 partials ${r.partialMs.toFixed(0)} ms, memory ${(r.memory / 1048576).toFixed(2)} MiB`
    );
  }
  console.log(`replay max FFI transfer: ${stats.maxIn} B in, ${stats.maxOut} B out`);
}

function testTranscriptReplay(client) {
  const history = Array.from({ length: 2000 }, (_, i) => entry(i + 1, i % 2 ? "mic" : "remote", `line ${i} `.repeat(8), 1));
  useMirror(client, history, 2001);
  append(client, entry(2001, "remote", "live", 2));
  stats.maxIn = stats.maxOut = 0;
  const t0 = performance.now();
  for (let i = 0; i < 300; i++) {
    replace(client, { sessionId: 2, channel: "remote", time: "t", segments: [{ text: `live ${i}` }] });
  }
  console.log(`300 replacements over 2001 entries ${(performance.now() - t0).toFixed(0)} ms`);
  assert.ok(stats.maxIn < 256 && stats.maxOut < 256, `history-sized transfer: ${stats.maxIn}/${stats.maxOut}`);
  assertStored(client, "replay");
}

// ── bw_call ──────────────────────────────────────────────────────────────────

const HOST = { init: 0, open: 1, event: 2, commit: 3 };
const IN_TIMER = 5;
const IN_HOST = 11;
const HK_STORAGE = 35;
const META_KEY = "meet_tinyasr:meta";
const ENTRIES_KEY = "meet_tinyasr:entries";
const REV_KEY = "meet_tinyasr:rev";
const TIMER_KEY = "4:poll";

function wire() {
  const parts = [];
  const fixed = (size, set) => {
    const b = new Uint8Array(size);
    set(new DataView(b.buffer));
    parts.push(b);
    return api;
  };
  const api = {
    u8: (v) => fixed(1, (d) => d.setUint8(0, v)),
    u32: (v) => fixed(4, (d) => d.setUint32(0, v, true)),
    u64: (v) => fixed(8, (d) => d.setBigUint64(0, BigInt(v), true)),
    bytes: (v) => (api.u32(v.length), parts.push(v), api),
    str: (v) => api.bytes(encoder.encode(v)),
    done: () => new Uint8Array(Buffer.concat(parts)),
  };
  return api;
}

async function mountPanel() {
  const { exports, put, alloc, read } = await instantiateRaw();
  const cap = 1 << 16;
  const out = alloc(cap);
  const handle = exports.bw_call(HOST.init, 0n, 0, 0, 0, 0, 0);
  const call = (op, input = new Uint8Array(0)) => {
    const len = Number(exports.bw_call(op, handle, 1, put(input), input.length, out, cap));
    assert.ok(len <= cap, "patch larger than the test buffer");
    return read(out, len);
  };
  const env = (w) => w.u64(Date.now()).u8(0).str("/sidepanel.html").str("").str("").u64(1).u64(2);
  call(HOST.open, env(wire().str("meet_tinyasr").u8(0).bytes(new Uint8Array(0))).done());
  const first = call(HOST.commit);
  return {
    first,
    tick: () => call(HOST.event, wire().u8(IN_TIMER).str(TIMER_KEY).done()),
    storage(key, value) {
      const payload = wire().u8(1).str(value).done();
      return call(HOST.event, wire().u8(IN_HOST).u8(HK_STORAGE).str(key).bytes(payload).done());
    },
  };
}

function assertPatch(frame) {
  assert.ok(frame.length >= 24, "empty patch");
  const header = new DataView(frame.buffer);
  assert.equal(decoder.decode(frame.subarray(0, 4)), "BWOP");
  assert.equal(header.getUint16(4, true), 4);
}

const has = (frame, text) => Buffer.from(frame).includes(text);

function sampleMeta(metaRev, open) {
  const partial = { visible: false, speaker: "Others", speakerClass: "speaker remote", open: "", tail: "" };
  return JSON.stringify({
    metaRev,
    badge: { kind: "live", label: "Live" },
    status: "Transcribing Google Meet (English)",
    targetTab: "Recording: Standup",
    progress: { visible: true, value: 1200000, max: 33400000, text: "1.2 / 33.4 MB" },
    models: [{ value: "0", label: "English / Russian / Ukrainian [cached]" }],
    model: "0",
    langs: [{ value: "en", label: "English" }],
    lang: "en",
    mic: true,
    lowCpu: false,
    toggle: { label: "Stop", stop: true, disabled: false },
    disabled: { settings: true, copy: false, exportMd: false, clear: false, clearCache: true },
    emptyVisible: false,
    partials: { remote: { ...partial, visible: true, open, tail: " tail words" }, mic: partial },
  });
}

function sampleEntries(entriesRev, text) {
  return JSON.stringify({
    entriesRev,
    entries: [{ id: 1, speaker: "Speaker 1", speakerClass: "speaker remote speaker-color-1", time: "10:00:00", text }],
  });
}

async function testPanel() {
  const panel = await mountPanel();
  assertPatch(panel.first);
  assert.ok(has(panel.first, META_KEY) && has(panel.first, ENTRIES_KEY), "mount must read both states");
  assert.ok(has(panel.first, TIMER_KEY), "mount must declare the poll timer");

  const committed = panel.storage(ENTRIES_KEY, sampleEntries(1, "first entry text"));
  assertPatch(committed);
  for (const text of ["first entry text", "speaker-color-1"]) {
    assert.ok(has(committed, text), `entries patch is missing "${text}"`);
  }
  const rendered = panel.storage(META_KEY, sampleMeta(1, "open words"));
  for (const text of ["open words", " tail words", "Recording: Standup"]) {
    assert.ok(has(rendered, text), `meta patch is missing "${text}"`);
  }

  const tick = panel.tick();
  assert.ok(has(tick, REV_KEY) && !has(tick, META_KEY) && !has(tick, ENTRIES_KEY), "poll must read only the revision");
  const same = panel.storage(REV_KEY, "1:1");
  assert.ok(!has(same, META_KEY) && !has(same, ENTRIES_KEY), "unchanged revision must not read state");
  assert.ok(!has(panel.storage(META_KEY, sampleMeta(1, "stale rewrite")), "stale rewrite"), "unchanged revision must not redraw");

  const partialOnly = panel.storage(REV_KEY, "2:1");
  assert.ok(has(partialOnly, META_KEY) && !has(partialOnly, ENTRIES_KEY), "a partial must not read the entries");
  const updated = panel.storage(META_KEY, sampleMeta(2, "newer words"));
  assert.ok(has(updated, "newer words") && !has(updated, "first entry text"));

  const committedOnly = panel.storage(REV_KEY, "2:2");
  assert.ok(has(committedOnly, ENTRIES_KEY) && !has(committedOnly, META_KEY));
  assert.ok(has(panel.storage(ENTRIES_KEY, sampleEntries(2, "second entry text")), "second entry text"));
}

testModuleShape();
testRuntimeFiles();
const client = await createWasmClient(bytes, snapshot);
testTimeline(client);
testSpeakerEdges(client);
testText(client);
testPureOps(client);
testTranscript(client);
testTrapRecovery(client);
testCatalog(client);
testGrowth(client);
await testRawContract();
await testBinaryContract();
testReplay(client);
testTranscriptReplay(client);
await testPanel();

const count = (key) => fixtures[key].length;
console.log(
  `ok: ${count("timeline")} timeline, ${count("formatWords")} formatWords, ` +
    `${count("replaceChannelSegments")} replace, ${count("buildMarkdown")} markdown, ` +
    `${count("legacyEntries")} legacy, catalog; edges; transcript; trap recovery; raw contract; replay; bw_call`
);
