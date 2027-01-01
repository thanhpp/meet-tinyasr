import { clearModelCache, fetchCachedModel, listCachedModels } from "./models.js";
import {
  attachTabPlayback,
  createAudioPipeline,
  getTabStreamId,
  openTabAudioStream,
  validateCapturableTab,
} from "./audio-capture.js";
import { clearTranscript, loadTranscript, saveTranscriptChanges } from "./transcript-store.js";
import { createWasmClient, mergeReplacement } from "./wasm-client.js";

const SAVE_DEBOUNCE_MS = 300;
const CMD_KEY = "meet_tinyasr:cmd";
const META_KEY = "meet_tinyasr:meta";
const ENTRIES_KEY = "meet_tinyasr:entries";
const REV_KEY = "meet_tinyasr:rev";

let wasm = null;
let catalog = null;

let worker = null;
let workerReady = false;
let pipeline = null;
let isBooting = true;
let isStarting = false;
let isRecording = false;
let isClearingCache = false;
let autoScroll = true;
let scrollPending = false;
let lastProgressAt = -Infinity;

let nextReqId = 1;
let nextSessionId = 1;
let activeSessionId = null;
let pendingStop = null;
let loadedModelFile = null;
let panelWindowId = null;
let capturedTabId = null;
let capturedWindowId = null;
let capturedIsMeet = false;
let startupAbortedReason = null;
let lastCapturedTabId = null;
let lastCapturedMeetingKey = null;
let remoteSessionStartMs = null;

// reqId -> { resolve, reject, file }
const pendingLoadResolvers = new Map();
let cachedFiles = new Set();

// Committed chronological entries: { id, sessionId, channel, speakerLabel, speakerIndex, time, text }
let entries = [];
let nextEntryId = 1;
let startedAt = null;
let saveTimer = null;
let transcriptWrite = Promise.resolve();
let clearPending = false;
const dirtyEntryIds = new Set();
const deletedEntryIds = new Set();

const partials = {
  remote: { open: "", tail: "" },
  mic: { open: "", tail: "" },
};

const view = {
  badge: { kind: "idle", label: "Idle" },
  status: "Initializing TinyASR WASM…",
  targetTab: "",
  progress: { visible: false, value: 0, max: 1, text: "" },
  modelIndex: 0,
  lang: "en",
  mic: true,
  lowCpu: true,
  settingsDisabled: true,
  toggle: { stop: false, disabled: true },
  partials: { remote: partialView("remote"), mic: partialView("mic") },
};

const originalSetItem = Storage.prototype.setItem;
let metaRev = 0;
let entriesRev = 0;
let lastMetaBody = "";
let lastEntriesBody = "";
let lastRevText = null;
let entriesStale = true;
let publishedEntries = [];
let stateWriteScheduled = false;

function speakerName(channel) {
  return channel === "mic" ? "You" : "Others";
}

function speakerClass(channel, speakerIndex) {
  const color =
    channel === "remote" && speakerIndex > 0 ? ` speaker-color-${((speakerIndex - 1) % 6) + 1}` : "";
  return `speaker ${channel}${color}`;
}

function partialView(channel, speaker = speakerName(channel), speakerIndex = 0, open = "", tail = "") {
  return {
    visible: Boolean(open || tail),
    speaker,
    speakerClass: speakerClass(channel, speakerIndex),
    open,
    tail: tail ? (open ? " " : "") + tail : "",
  };
}

function hasAnyPartial() {
  return Boolean(
    partials.remote.open || partials.remote.tail || partials.mic.open || partials.mic.tail
  );
}

function currentModel() {
  return catalog?.models[view.modelIndex];
}

function langLabel(code) {
  return catalog?.langLabels[code] || code;
}

function clearCacheDisabled() {
  return isBooting || isStarting || isRecording || pendingStop !== null || isClearingCache;
}

function buildMeta() {
  const hasContent = entries.length > 0;
  return {
    badge: view.badge,
    status: view.status,
    targetTab: view.targetTab,
    progress: view.progress,
    models: (catalog?.models ?? []).map((m, index) => ({
      value: String(index),
      label: `${m.name}${cachedFiles.has(m.file) ? " [cached]" : ` (~${m.mb.toFixed(0)} MB)`}`,
    })),
    model: String(view.modelIndex),
    langs: (currentModel()?.langs ?? []).map((code) => ({ value: code, label: langLabel(code) })),
    lang: view.lang,
    mic: view.mic,
    lowCpu: view.lowCpu,
    toggle: {
      label: view.toggle.stop ? "Stop" : "Start",
      stop: view.toggle.stop,
      disabled: view.toggle.disabled,
    },
    disabled: {
      settings: view.settingsDisabled,
      copy: !hasContent,
      exportMd: !hasContent,
      clear: !hasContent && !hasAnyPartial(),
      clearCache: clearCacheDisabled(),
    },
    emptyVisible: !hasContent && !hasAnyPartial(),
    partials: view.partials,
  };
}

function entryView(e) {
  return {
    id: e.id,
    speaker: e.speakerLabel || speakerName(e.channel),
    speakerClass: speakerClass(e.channel, e.speakerIndex),
    time: e.time,
    text: e.text,
  };
}

function writeState() {
  stateWriteScheduled = false;
  const metaBody = JSON.stringify(buildMeta());
  let entriesBody = lastEntriesBody;
  if (entriesStale) {
    entriesStale = false;
    publishedEntries = entries.map(entryView);
    entriesBody = JSON.stringify(publishedEntries);
  }
  let metaChanged = metaBody !== lastMetaBody;
  let entriesChanged = entriesBody !== lastEntriesBody;
  if (!metaChanged && !entriesChanged) return;
  // Panels in other windows share these keys; rewrite both halves over their state.
  if (localStorage.getItem(REV_KEY) !== lastRevText) metaChanged = entriesChanged = true;
  if (metaChanged) metaRev += 1;
  if (entriesChanged) entriesRev += 1;
  lastMetaBody = metaBody;
  for (;;) {
    lastEntriesBody = entriesBody;
    try {
      if (entriesChanged) {
        originalSetItem.call(localStorage, ENTRIES_KEY, `{"entriesRev":${entriesRev},"entries":${entriesBody}}`);
      }
      if (metaChanged) {
        originalSetItem.call(localStorage, META_KEY, `{"metaRev":${metaRev},${metaBody.slice(1)}`);
      }
      lastRevText = `${metaRev}:${entriesRev}`;
      originalSetItem.call(localStorage, REV_KEY, lastRevText);
      return;
    } catch (err) {
      if (!publishedEntries.length) {
        console.error("[TinyASR] Could not publish UI state:", err);
        return;
      }
      // localStorage quota: only the newest entries are rendered; the transcript stays complete.
      publishedEntries = publishedEntries.slice(Math.ceil(publishedEntries.length / 2));
      entriesBody = JSON.stringify(publishedEntries);
      if (!entriesChanged) {
        entriesRev += 1;
        entriesChanged = true;
      }
    }
  }
}

function touch() {
  if (stateWriteScheduled) return;
  stateWriteScheduled = true;
  queueMicrotask(writeState);
}

function setBadge(kind, label) {
  view.badge = { kind, label };
  touch();
}

function setStatus(text) {
  view.status = text;
  touch();
}

function describeTab(tab) {
  if (!tab) return "";
  const title = (tab.title || "").trim();
  if (title) return title;
  if (tab.url) {
    try {
      const parsed = new URL(tab.url);
      return parsed.hostname || tab.url;
    } catch {
      return tab.url;
    }
  }
  return "Active tab";
}

function setTargetTabDisplay(tab, recording = isRecording) {
  const label = describeTab(tab);
  view.targetTab = label ? `${recording ? "Recording" : "Tab"}: ${label}` : "";
  touch();
}

async function refreshTargetTab(tab = null) {
  try {
    let target = tab;
    if (!target) {
      const query = panelWindowId !== null ? { active: true, windowId: panelWindowId } : { active: true, currentWindow: true };
      [target] = await chrome.tabs.query(query);
    }
    setTargetTabDisplay(target);
  } catch {
    setTargetTabDisplay(null);
  }
}

function setProgress(received, total, force = false) {
  if (received === null) {
    view.progress = { visible: false, value: 0, max: 1, text: "" };
    lastProgressAt = -Infinity;
    touch();
    return;
  }
  const now = performance.now();
  if (received > 0 && !force && now - lastProgressAt < 100) return;
  lastProgressAt = now;
  const max = Math.max(total || 1, received);
  view.progress = {
    visible: true,
    value: received,
    max,
    text: `${(received / 1e6).toFixed(1)} / ${(max / 1e6).toFixed(1)} MB`,
  };
  touch();
}

function formatTime(date = new Date()) {
  return date.toTimeString().slice(0, 8);
}

function sendMeetHookMessage(tabId, type) {
  if (tabId === null) return;
  try {
    const result = chrome.tabs.sendMessage(tabId, { type });
    if (result && typeof result.catch === "function") {
      result.catch(() => {});
    }
  } catch {
    // Non-Meet or unrefreshed tabs do not host the content script.
  }
}

function meetingKeyForUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return url || "";
  }
}

function stopMeetHook() {
  if (capturedTabId === null) return;
  const tabId = capturedTabId;
  capturedTabId = null;
  sendMeetHookMessage(tabId, "MEET_HOOK_STOP");
}

function resetControlsToIdle() {
  view.toggle = { stop: false, disabled: !workerReady };
  view.settingsDisabled = false;
  touch();
}

function scrollToBottomIfNeeded() {
  if (!autoScroll || scrollPending) return;
  scrollPending = true;
  requestAnimationFrame(() => {
    scrollPending = false;
    const transcript = document.getElementById("transcript");
    if (autoScroll && transcript) transcript.scrollTop = transcript.scrollHeight;
  });
}

function renderPartial(channel) {
  const { open, tail } = partials[channel];
  let speaker = speakerName(channel);
  let speakerIndex = 0;
  if (channel === "remote" && (open || tail)) {
    if (capturedIsMeet) {
      ({ speakerLabel: speaker, speakerIndex } = wasm.currentSpeaker());
    } else {
      speaker = "Tab";
    }
  }
  view.partials[channel] = partialView(channel, speaker, speakerIndex, open, tail);
  touch();
}

function clearPartials() {
  partials.remote = { open: "", tail: "" };
  partials.mic = { open: "", tail: "" };
  renderPartial("remote");
  renderPartial("mic");
}

function appendEntry(sessionId, channel, text, speakerLabel = speakerName(channel), speakerIndex = 0) {
  if (!startedAt) startedAt = new Date().toISOString();
  const entry = {
    id: nextEntryId,
    sessionId,
    channel,
    speakerLabel,
    speakerIndex,
    time: formatTime(),
    text,
  };
  try {
    wasm.appendEntry(entry);
  } catch (err) {
    console.error("[TinyASR] transcript cache append failed:", err);
  }
  nextEntryId += 1;
  entries.push(entry);
  dirtyEntryIds.add(entry.id);
  entriesStale = true;
}

function replaceChannelSegments(sessionId, channel, segments) {
  const replacement = wasm.replaceChannel({ sessionId, channel, time: formatTime(), segments });
  const merged = mergeReplacement(entries, replacement);
  if (merged.appended && !startedAt) startedAt = new Date().toISOString();
  entries = merged.entries;
  entriesStale = true;
  nextEntryId = replacement.nextId;
  for (const { id } of replacement.upserts) dirtyEntryIds.add(id);
  for (const id of replacement.deleteIds) {
    dirtyEntryIds.delete(id);
    deletedEntryIds.add(id);
  }
}

function scheduleTranscriptSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushTranscriptSave, SAVE_DEBOUNCE_MS);
}

function flushTranscriptSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  transcriptWrite = transcriptWrite.then(persistTranscript).catch((err) => {
    setStatus(`Could not save transcript: ${err.message || err}`);
  });
  return transcriptWrite;
}

async function persistTranscript() {
  if (clearPending) {
    await clearTranscript();
    clearPending = false;
  }
  if (!dirtyEntryIds.size && !deletedEntryIds.size) return;
  const upsertEntries = entries.filter((entry) => dirtyEntryIds.has(entry.id));
  const deleteIds = [...deletedEntryIds];
  dirtyEntryIds.clear();
  deletedEntryIds.clear();
  try {
    await saveTranscriptChanges({ upsertEntries, deleteIds, startedAt });
  } catch (err) {
    if (!clearPending) {
      const present = new Set(entries.map((entry) => entry.id));
      for (const { id } of upsertEntries) {
        if (present.has(id)) dirtyEntryIds.add(id);
      }
      for (const id of deleteIds) deletedEntryIds.add(id);
    }
    throw err;
  }
}

function restoreTranscript(saved) {
  entries = saved.entries;
  startedAt = saved.startedAt || (entries.length ? new Date().toISOString() : null);
  for (const entry of entries) {
    nextEntryId = Math.max(nextEntryId, entry.id + 1);
    nextSessionId = Math.max(nextSessionId, entry.sessionId + 1);
  }
  wasm.invalidateTranscript();
  entriesStale = true;
  touch();
}

function selectLang(preferred) {
  const langs = currentModel().langs;
  view.lang = langs.includes(preferred) ? preferred : langs[0];
  touch();
}

async function savePreferences() {
  try {
    await chrome.storage.local.set({
      modelFile: currentModel().file,
      lang: view.lang,
      includeMic: view.mic,
      lowCpu: view.lowCpu,
    });
  } catch (err) {
    setStatus(`Could not save preferences: ${err.message || err}`);
  }
}

function applyPreferences(saved) {
  view.modelIndex = Math.max(0, catalog.models.findIndex((m) => m.file === saved.modelFile));
  selectLang(saved.lang || "en");
  if (typeof saved.includeMic === "boolean") view.mic = saved.includeMic;
  view.lowCpu = saved.lowCpu !== false;
}

async function compileWasmFile(path) {
  const response = fetch(chrome.runtime.getURL(path));
  try {
    return await WebAssembly.compileStreaming(response);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    const resp = await response;
    if (!resp.ok) throw new Error(`Could not load ${path}`);
    return WebAssembly.compile(await resp.arrayBuffer());
  }
}

async function compileWasmModule() {
  try {
    return await compileWasmFile("vendor/tinyasr-relaxed.wasm");
  } catch {
    return compileWasmFile("vendor/tinyasr.wasm");
  }
}

function rejectAllPendingLoads(err) {
  for (const pending of pendingLoadResolvers.values()) {
    pending.reject(err);
  }
  pendingLoadResolvers.clear();
}

function remoteSegments(words) {
  if (capturedIsMeet) {
    return wasm.attributeWords(words, remoteSessionStartMs).filter((seg) => seg.text);
  }
  return plainSegments(words, "Tab");
}

function plainSegments(words, speakerLabel) {
  const text = wasm.formatWords(words);
  return text ? [{ speakerLabel, speakerIndex: 0, text }] : [];
}

function handleWorkerEvents(sessionId, channel, evList, allowPartial) {
  if (channel !== "remote" && channel !== "mic") return;
  let committedChanged = false;
  let partialChanged = false;

  for (const ev of evList) {
    if (ev.type === "commit" || ev.type === "replace") {
      const words = ev.words || [];
      const segments = channel === "remote" ? remoteSegments(words) : plainSegments(words, "You");
      if (ev.type === "replace") {
        replaceChannelSegments(sessionId, channel, segments);
        committedChanged = true;
      } else {
        for (const seg of segments) {
          appendEntry(sessionId, channel, seg.text, seg.speakerLabel, seg.speakerIndex);
          committedChanged = true;
        }
      }
      partials[channel] = { open: "", tail: "" };
      partialChanged = true;
    } else if (ev.type === "partial" && allowPartial) {
      partials[channel] = {
        open: wasm.formatWords(ev.open || []),
        tail: wasm.formatWords(ev.tail || []),
      };
      partialChanged = true;
    }
  }

  if (partialChanged) renderPartial(channel);
  if (committedChanged) {
    touch();
    scheduleTranscriptSave();
  }
}

function haltRecordingOnError(statusText) {
  isRecording = false;
  activeSessionId = null;
  pendingStop = null;
  capturedWindowId = null;
  capturedIsMeet = false;
  remoteSessionStartMs = null;
  stopMeetHook();
  if (pipeline) {
    pipeline.stop();
    pipeline = null;
  }
  clearPartials();
  resetControlsToIdle();
  setBadge("idle", "Error");
  setStatus(statusText);
  refreshTargetTab();
}

function onWorkerMessage(event) {
  const msg = event.data;
  if (msg.type === "ready") {
    workerReady = true;
    isBooting = false;
    setBadge("idle", "Ready");
    setStatus("Ready. Click Start on any tab with audio.");
    setProgress(null);
    resetControlsToIdle();
  } else if (msg.type === "loaded") {
    loadedModelFile = msg.file;
    const pending = pendingLoadResolvers.get(msg.reqId);
    if (pending) {
      pendingLoadResolvers.delete(msg.reqId);
      pending.resolve();
    }
  } else if (msg.type === "unloaded") {
    loadedModelFile = null;
  } else if (msg.type === "events") {
    const matchesActive = activeSessionId !== null && msg.sessionId === activeSessionId;
    const matchesStopping = pendingStop && !pendingStop.cleared && msg.sessionId === pendingStop.sessionId;
    if (!matchesActive && !matchesStopping) return;
    try {
      handleWorkerEvents(msg.sessionId, msg.channel, msg.ev || [], matchesActive);
    } catch (err) {
      console.error("[TinyASR] transcript processing failed:", err);
      setStatus(`Transcript processing failed: ${err.message || err}`);
    }
  } else if (msg.type === "stopped") {
    if (!pendingStop || msg.sessionId !== pendingStop.sessionId) return;
    const { statusText } = pendingStop;
    pendingStop = null;
    capturedTabId = null;
    capturedWindowId = null;
    capturedIsMeet = false;
    remoteSessionStartMs = null;
    flushTranscriptSave();
    resetControlsToIdle();
    setBadge("idle", "Ready");
    setStatus(statusText);
    refreshTargetTab();
  } else if (msg.type === "error") {
    flushTranscriptSave();
    if (msg.reqId !== undefined && pendingLoadResolvers.has(msg.reqId)) {
      const pending = pendingLoadResolvers.get(msg.reqId);
      pendingLoadResolvers.delete(msg.reqId);
      loadedModelFile = null;
      pending.reject(new Error(msg.text));
      return;
    }
    if (
      msg.sessionId !== undefined &&
      msg.sessionId !== activeSessionId &&
      msg.sessionId !== pendingStop?.sessionId
    ) {
      return;
    }
    if (msg.reqId === undefined) {
      rejectAllPendingLoads(new Error(msg.text));
    }
    if (isRecording || pendingStop) {
      haltRecordingOnError(`ASR error: ${msg.text}`);
    } else {
      if (isBooting) {
        isBooting = false;
        setProgress(null);
      }
      setBadge("idle", "Error");
      setStatus(`ASR error: ${msg.text}`);
    }
  }
}

async function ensureModelLoaded(model) {
  if (loadedModelFile === model.file) return;

  setBadge("busy", "Downloading");
  setStatus(
    cachedFiles.has(model.file)
      ? `Loading cached ${model.name}…`
      : `Downloading ${model.name} from Hugging Face…`
  );

  const buf = await fetchCachedModel(model.file, model.mb, setProgress);
  if (!workerReady) throw new Error("ASR worker stopped while loading the model.");
  cachedFiles.add(model.file);

  setProgress(null);
  setStatus(`Initializing ${model.name} in WASM…`);

  const reqId = nextReqId++;
  const loaded = new Promise((resolve, reject) => {
    pendingLoadResolvers.set(reqId, { resolve, reject, file: model.file });
  });
  worker.postMessage({ type: "loadModel", reqId, file: model.file, buf }, [buf]);
  await loaded;
}

async function startTranscription() {
  if (!workerReady || isRecording || isStarting || pendingStop) return;

  const model = currentModel();
  const lang = view.lang;
  const includeMic = view.mic;

  isStarting = true;
  startupAbortedReason = null;
  view.toggle = { stop: false, disabled: true };
  view.settingsDisabled = true;
  touch();

  let tabStream = null;
  let playback = null;
  try {
    const query = panelWindowId !== null ? { active: true, windowId: panelWindowId } : { active: true, currentWindow: true };
    const [tab] = await chrome.tabs.query(query);
    validateCapturableTab(tab);

    capturedTabId = tab.id;
    capturedWindowId = typeof tab.windowId === "number" ? tab.windowId : panelWindowId;

    const assertStartupActive = async () => {
      if (startupAbortedReason) throw new Error(startupAbortedReason);
      const activeQuery = capturedWindowId !== null ? { active: true, windowId: capturedWindowId } : { active: true, currentWindow: true };
      const [activeTab] = await chrome.tabs.query(activeQuery);
      if (!activeTab || activeTab.id !== tab.id) {
        startupAbortedReason = activeTab ? "Switched tab — stopped." : "Tab closed — stopped.";
        throw new Error(startupAbortedReason);
      }
    };

    const streamId = await getTabStreamId(tab.id);
    tabStream = await openTabAudioStream(streamId);
    playback = await attachTabPlayback(tabStream);

    await ensureModelLoaded(model);
    await assertStartupActive();

    let micWarning = "";
    pipeline = await createAudioPipeline({
      playback,
      tabStream,
      includeMic,
      onChunk(channel, chunk) {
        if (!isRecording || activeSessionId === null) return;
        worker.postMessage(
          { type: "audio", sessionId: activeSessionId, channel, x: chunk },
          [chunk.buffer]
        );
      },
      onMicError(err) {
        micWarning = ` (mic unavailable: ${err.message})`;
      },
      onTrackEnded(channel) {
        if (!isRecording) return;
        if (channel === "remote") {
          stopTranscription("Tab audio ended — stopped.");
        } else if (channel === "mic") {
          setStatus("Microphone ended — continuing with tab audio.");
        }
      },
    });

    if (!workerReady) throw new Error("ASR worker stopped during audio setup.");
    await assertStartupActive();

    const sessionId = nextSessionId++;
    activeSessionId = sessionId;

    const isMeet = (tab.url || "").startsWith("https://meet.google.com/");
    const meetingKey = meetingKeyForUrl(tab.url || "");
    if (tab.id !== lastCapturedTabId || meetingKey !== lastCapturedMeetingKey || entries.length === 0) {
      wasm.resetTimeline();
    }
    capturedIsMeet = isMeet;
    lastCapturedTabId = tab.id;
    lastCapturedMeetingKey = meetingKey;
    remoteSessionStartMs = Date.now();

    const channels = pipeline.hasMic ? ["remote", "mic"] : ["remote"];
    worker.postMessage({
      type: "start",
      sessionId,
      file: model.file,
      lang,
      channels,
      lowCpu: view.lowCpu,
      preserveRemoteTimestamps: isMeet,
    });

    isRecording = true;
    if (isMeet) sendMeetHookMessage(tab.id, "MEET_HOOK_START");
    view.toggle = { stop: true, disabled: false };
    setBadge("live", "Live");
    setTargetTabDisplay(tab, true);

    const targetNote = isMeet ? "Google Meet" : describeTab(tab);
    setStatus(`Transcribing ${targetNote} (${langLabel(lang)})${micWarning}`);
  } catch (err) {
    const abortedReason = startupAbortedReason;
    startupAbortedReason = null;
    if (!abortedReason) {
      console.error("[TinyASR] startTranscription failed:", err, err?.cause ?? "");
    }
    isRecording = false;
    activeSessionId = null;
    capturedWindowId = null;
    capturedIsMeet = false;
    remoteSessionStartMs = null;
    stopMeetHook();
    if (pipeline) {
      pipeline.stop();
      pipeline = null;
    } else {
      playback?.stop();
      tabStream?.getTracks().forEach((t) => t.stop());
    }
    flushTranscriptSave();
    setBadge("idle", abortedReason ? "Ready" : "Error");
    setStatus(abortedReason || err.message || String(err));
    setProgress(null);
    resetControlsToIdle();
    refreshTargetTab();
  } finally {
    startupAbortedReason = null;
    isStarting = false;
    touch();
  }
}

function stopTranscription(statusText = "Stopped.") {
  if (!isRecording) return;
  const sessionId = activeSessionId;
  isRecording = false;
  pendingStop = { sessionId, statusText, cleared: false };
  activeSessionId = null;
  capturedWindowId = null;
  // capturedIsMeet stays set until "stopped" so trailing commit/replace events keep the right label.
  sendMeetHookMessage(capturedTabId, "MEET_HOOK_STOP");
  if (pipeline) {
    pipeline.stop();
    pipeline = null;
  }
  clearPartials();
  flushTranscriptSave();

  view.toggle = { stop: true, disabled: true };
  setBadge("busy", "Stopping");
  setStatus("Finishing transcript…");
  refreshTargetTab();
  worker.postMessage({ type: "stop", sessionId });
}

function markdownText() {
  const headerDate = startedAt ? new Date(startedAt) : new Date();
  const label = Number.isNaN(headerDate.getTime())
    ? new Date().toLocaleString()
    : headerDate.toLocaleString();
  return wasm.transcriptMarkdown(label);
}

async function copyMarkdown() {
  if (!entries.length) return;
  try {
    await navigator.clipboard.writeText(markdownText());
    setStatus("Copied transcript to clipboard.");
  } catch (err) {
    setStatus(`Clipboard copy failed: ${err.message || err}`);
  }
}

function exportMarkdown() {
  if (!entries.length) return;
  const blob = new Blob([markdownText()], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-");
  a.href = url;
  a.download = `transcript-${stamp}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function clearAllTranscript() {
  if (!entries.length && !hasAnyPartial()) return;
  entries = [];
  entriesStale = true;
  startedAt = null;
  try {
    wasm.resetTranscript(nextEntryId);
  } catch (err) {
    console.error("[TinyASR] transcript cache reset failed:", err);
  }
  if (pendingStop) pendingStop.cleared = true;
  wasm.resetTimeline();
  lastCapturedTabId = null;
  lastCapturedMeetingKey = null;
  dirtyEntryIds.clear();
  deletedEntryIds.clear();
  clearPending = true;
  clearPartials();
  flushTranscriptSave();
}

async function clearCache() {
  if (clearCacheDisabled()) return;
  isClearingCache = true;
  touch();
  try {
    await clearModelCache();
    cachedFiles = new Set();
    loadedModelFile = null;
    if (worker) worker.postMessage({ type: "unloadAll" });
    setStatus("Model cache cleared. Models will re-download on next use.");
  } catch (err) {
    setStatus(`Failed to clear cache: ${err.message || err}`);
  } finally {
    isClearingCache = false;
    touch();
  }
}

function changeSetting(apply) {
  if (view.settingsDisabled) return;
  apply();
  touch();
  savePreferences();
}

const commands = {
  select_model: (value) =>
    changeSetting(() => {
      if (!catalog.models[Number(value)]) return;
      view.modelIndex = Number(value);
      selectLang(view.lang);
    }),
  select_lang: (value) => changeSetting(() => selectLang(value)),
  toggle_mic: (value) =>
    changeSetting(() => {
      view.mic = typeof value === "boolean" ? value : !view.mic;
    }),
  toggle_low_cpu: (value) =>
    changeSetting(() => {
      view.lowCpu = typeof value === "boolean" ? value : !view.lowCpu;
    }),
  toggle_recording: () => {
    if (view.toggle.disabled) return;
    if (isRecording) stopTranscription();
    else startTranscription();
  },
  copy_markdown: copyMarkdown,
  export_markdown: exportMarkdown,
  clear_transcript: clearAllTranscript,
  clear_cache: clearCache,
};

async function runCommand(json) {
  try {
    const { type, value } = JSON.parse(json);
    if (Object.hasOwn(commands, type)) await commands[type](value);
  } catch (err) {
    console.error("[TinyASR] command failed:", json, err);
    setStatus(`Command failed: ${err.message || err}`);
  }
}

Storage.prototype.setItem = function setItem(key, value) {
  if (this === localStorage && key === CMD_KEY) {
    queueMicrotask(() => runCommand(value));
    return;
  }
  originalSetItem.call(this, key, value);
};

function bootFailed(err) {
  console.error("[TinyASR] boot failed:", err);
  isBooting = false;
  setBadge("idle", "Error");
  setStatus(`Boot failed: ${err.message || err}`);
  setProgress(null);
}

async function loadLocalState() {
  try {
    const win = await chrome.windows.getCurrent();
    panelWindowId = typeof win?.id === "number" ? win.id : null;
  } catch {
    panelWindowId = null;
  }
  refreshTargetTab();
  wasm = await createWasmClient(undefined, () => ({ entries, nextId: nextEntryId }));
  catalog = wasm.getCatalog();
  const [files, preferences] = await Promise.all([
    listCachedModels(),
    chrome.storage.local.get(["modelFile", "lang", "includeMic", "lowCpu"]),
    loadTranscript(wasm.normalizeLegacyEntries).then(restoreTranscript),
  ]);
  cachedFiles = files;
  applyPreferences(preferences);
}

async function startAsrWorker() {
  const { vad: vadFile, para: paraFile } = catalog.supportFiles;
  const [wasmModule, vad, para] = await Promise.all([
    compileWasmModule(),
    fetchCachedModel(vadFile.file, vadFile.mb, (got, total) => {
      if (isBooting) setProgress(got, total);
    }),
    fetchCachedModel(paraFile.file, paraFile.mb).catch(() => null),
  ]);

  worker = new Worker(chrome.runtime.getURL("asr-worker.js"));
  worker.onmessage = onWorkerMessage;
  worker.onerror = (err) => {
    const message = err && err.message ? err.message : "unknown error";
    workerReady = false;
    isBooting = false;
    loadedModelFile = null;
    setProgress(null);
    rejectAllPendingLoads(new Error(`Worker error: ${message}`));
    flushTranscriptSave();
    haltRecordingOnError(`Worker error: ${message}`);
  };

  worker.postMessage({ type: "init", wasmModule, vad, para }, para ? [vad, para] : [vad]);
}

// The UI mounts after the first state write, including when boot fails.
async function boot() {
  // The single-key state of an earlier version would hold quota forever.
  localStorage.removeItem("meet_tinyasr:state");
  setBadge("busy", "Loading");
  setStatus("Loading TinyASR WASM and VAD…");
  let loaded = false;
  try {
    await loadLocalState();
    loaded = true;
  } catch (err) {
    bootFailed(err);
  }
  writeState();
  const ui = import("./blood-boot-prod.min.js").catch((err) => {
    console.error("[TinyASR] UI failed to load:", err);
  });
  if (loaded) await startAsrWorker().catch(bootFailed);
  await ui;
}

document.addEventListener(
  "scroll",
  ({ target }) => {
    if (target.id !== "transcript") return;
    autoScroll = target.scrollTop + target.clientHeight >= target.scrollHeight - 40;
  },
  true
);

new MutationObserver(scrollToBottomIfNeeded).observe(document.body, {
  childList: true,
  characterData: true,
  subtree: true,
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  if (panelWindowId !== null && activeInfo.windowId !== panelWindowId) return;
  if (isRecording && capturedWindowId !== null && activeInfo.windowId !== capturedWindowId) return;
  const switchedAway =
    capturedTabId !== null &&
    activeInfo.tabId !== capturedTabId &&
    (capturedWindowId === null || activeInfo.windowId === capturedWindowId);
  if (switchedAway) {
    if (isRecording) {
      stopTranscription("Switched tab — stopped.");
    } else if (isStarting) {
      startupAbortedReason = "Switched tab — stopped.";
    }
  }
  chrome.tabs.get(activeInfo.tabId).then(
    (tab) => setTargetTabDisplay(tab),
    () => refreshTargetTab()
  );
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.title && !changeInfo.url) return;
  if (panelWindowId !== null && tab?.windowId !== panelWindowId) return;
  if (isRecording && capturedTabId !== null) {
    if (tabId === capturedTabId) setTargetTabDisplay(tab, true);
    return;
  }
  if (tab?.active) setTargetTabDisplay(tab, false);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== capturedTabId) return;
  if (isRecording) {
    stopTranscription("Tab closed — stopped.");
  } else if (isStarting) {
    startupAbortedReason = "Tab closed — stopped.";
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "MEET_SPEAKER") return;
  if (capturedTabId === null || sender?.tab?.id !== capturedTabId) return;
  if (!isRecording || !capturedIsMeet) return;
  wasm.recordSpeaker(msg.csrcId, msg.audioLevel, msg.ts);
});

window.addEventListener("pagehide", () => {
  stopMeetHook();
});

boot();
