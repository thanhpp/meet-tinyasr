import {
  MODELS,
  SUPPORT_FILES,
  clearModelCache,
  fetchCachedModel,
  langLabel,
  listCachedModels,
} from "./models.js";
import {
  attachTabPlayback,
  createAudioPipeline,
  getTabStreamId,
  openTabAudioStream,
  validateCapturableTab,
} from "./audio-capture.js";
import { clearTranscript, loadTranscript, saveTranscriptChanges } from "./transcript-store.js";
import { createSpeakerTimeline } from "./speaker-timeline.js";

const SAVE_DEBOUNCE_MS = 300;
const $ = (id) => document.getElementById(id);

const ui = {
  badge: $("badge"),
  status: $("status"),
  targetTab: $("targetTab"),
  progressWrap: $("progressWrap"),
  progressBar: $("progressBar"),
  progressText: $("progressText"),
  modelSelect: $("modelSelect"),
  langSelect: $("langSelect"),
  micToggle: $("micToggle"),
  lowCpuToggle: $("lowCpuToggle"),
  toggleBtn: $("toggleBtn"),
  transcript: $("transcript"),
  emptyState: $("emptyState"),
  entriesList: $("entriesList"),
  partialRemote: $("partialRemote"),
  partialMic: $("partialMic"),
  copyBtn: $("copyBtn"),
  exportBtn: $("exportBtn"),
  clearBtn: $("clearBtn"),
  clearCacheBtn: $("clearCacheBtn"),
};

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
const speakerTimeline = createSpeakerTimeline();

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
const entryNodes = new Map();

const partials = {
  remote: { open: "", tail: "" },
  mic: { open: "", tail: "" },
};

function initPartialNode(root, channel) {
  const meta = document.createElement("div");
  meta.className = "entry-meta";

  const speaker = document.createElement("span");
  speaker.className = `speaker ${channel}`;
  speaker.textContent = speakerName(channel);

  const ts = document.createElement("span");
  ts.className = "time";
  ts.textContent = "live";

  meta.append(speaker, ts);

  const body = document.createElement("div");
  body.className = "entry-text";
  const openNode = document.createTextNode("");
  const tailEl = document.createElement("span");
  tailEl.className = "tail";
  body.append(openNode, tailEl);

  root.replaceChildren(meta, body);
  return { root, speakerEl: speaker, openNode, tailEl };
}

const partialEls = {
  remote: initPartialNode(ui.partialRemote, "remote"),
  mic: initPartialNode(ui.partialMic, "mic"),
};

function setBadge(kind, label) {
  ui.badge.className = `badge ${kind}`;
  ui.badge.textContent = label;
}

function setStatus(text) {
  ui.status.textContent = text;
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
  if (!label) {
    ui.targetTab.hidden = true;
    ui.targetTab.textContent = "";
    ui.targetTab.title = "";
    return;
  }
  const text = `${recording ? "Recording" : "Tab"}: ${label}`;
  ui.targetTab.textContent = text;
  ui.targetTab.title = text;
  ui.targetTab.hidden = false;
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
    ui.progressWrap.hidden = true;
    lastProgressAt = -Infinity;
    return;
  }
  const now = performance.now();
  if (received > 0 && !force && now - lastProgressAt < 100) return;
  lastProgressAt = now;
  ui.progressWrap.hidden = false;
  ui.progressBar.max = Math.max(total || 1, received);
  ui.progressBar.value = received;
  ui.progressText.textContent = `${(received / 1e6).toFixed(1)} / ${(ui.progressBar.max / 1e6).toFixed(1)} MB`;
}

function formatTime(date = new Date()) {
  return date.toTimeString().slice(0, 8);
}

function formatWords(words) {
  let out = "";
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.text === "\n" || w.text === "\n\n") {
      out += w.text;
    } else {
      if (out && !out.endsWith("\n") && !w.join) out += " ";
      out += w.text;
    }
  }
  return out.trim();
}

function speakerName(channel) {
  return channel === "mic" ? "You" : "Others";
}

function entrySpeakerLabel(entry) {
  return entry.speakerLabel || speakerName(entry.channel);
}

function applySpeakerBadge(el, channel, speakerLabel, speakerIndex) {
  let cls = `speaker ${channel}`;
  if (channel === "remote" && speakerIndex > 0) {
    cls += ` speaker-color-${((speakerIndex - 1) % 6) + 1}`;
  }
  el.className = cls;
  el.textContent = speakerLabel;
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

function syncClearCacheBtn() {
  ui.clearCacheBtn.disabled = isBooting || isStarting || isRecording || pendingStop !== null || isClearingCache;
}

function resetControlsToIdle() {
  ui.toggleBtn.textContent = "Start";
  ui.toggleBtn.classList.remove("stop");
  ui.toggleBtn.disabled = !workerReady;
  ui.modelSelect.disabled = false;
  ui.langSelect.disabled = false;
  ui.micToggle.disabled = false;
  ui.lowCpuToggle.disabled = false;
  syncClearCacheBtn();
}

function hasAnyPartial() {
  return Boolean(
    partials.remote.open || partials.remote.tail || partials.mic.open || partials.mic.tail
  );
}

function updateFooterButtons() {
  const hasContent = entries.length > 0;
  ui.copyBtn.disabled = !hasContent;
  ui.exportBtn.disabled = !hasContent;
  ui.clearBtn.disabled = !hasContent && !hasAnyPartial();
}

function syncTranscriptChrome() {
  ui.emptyState.hidden = entries.length > 0 || hasAnyPartial();
  updateFooterButtons();
}

function scrollToBottomIfNeeded() {
  if (!autoScroll || scrollPending) return;
  scrollPending = true;
  requestAnimationFrame(() => {
    scrollPending = false;
    if (autoScroll) ui.transcript.scrollTop = ui.transcript.scrollHeight;
  });
}

function createEntryNode(entry) {
  const div = document.createElement("div");
  div.className = "entry";
  div.dataset.entryId = String(entry.id);

  const meta = document.createElement("div");
  meta.className = "entry-meta";

  const speaker = document.createElement("span");
  applySpeakerBadge(speaker, entry.channel, entrySpeakerLabel(entry), entry.speakerIndex);

  const ts = document.createElement("span");
  ts.className = "time";
  ts.textContent = entry.time;

  meta.append(speaker, ts);

  const body = document.createElement("div");
  body.className = "entry-text";
  body.textContent = entry.text;

  div.append(meta, body);
  entryNodes.set(entry.id, { entry, node: div, speakerEl: speaker, body });
  return div;
}

function renderPartial(channel) {
  const p = partials[channel];
  const el = partialEls[channel];
  const hasText = Boolean(p.open || p.tail);
  el.root.hidden = !hasText;
  if (hasText) {
    if (channel === "remote") {
      const { speakerLabel, speakerIndex } = capturedIsMeet
        ? speakerTimeline.currentSpeaker()
        : { speakerLabel: "Tab", speakerIndex: 0 };
      applySpeakerBadge(el.speakerEl, "remote", speakerLabel, speakerIndex);
    }
    el.openNode.nodeValue = p.open;
    el.tailEl.textContent = p.tail ? (p.open ? " " : "") + p.tail : "";
  }
}

function clearPartials() {
  partials.remote = { open: "", tail: "" };
  partials.mic = { open: "", tail: "" };
  renderPartial("remote");
  renderPartial("mic");
}

function rebuildEntriesDom() {
  entryNodes.clear();
  const frag = document.createDocumentFragment();
  for (const entry of entries) {
    frag.append(createEntryNode(entry));
  }
  ui.entriesList.replaceChildren(frag);
  renderPartial("remote");
  renderPartial("mic");
  syncTranscriptChrome();
  scrollToBottomIfNeeded();
}

function appendEntry(sessionId, channel, text, speakerLabel = speakerName(channel), speakerIndex = 0) {
  if (!startedAt) startedAt = new Date().toISOString();
  const entry = {
    id: nextEntryId++,
    sessionId,
    channel,
    speakerLabel,
    speakerIndex,
    time: formatTime(),
    text,
  };
  entries.push(entry);
  dirtyEntryIds.add(entry.id);
  ui.entriesList.append(createEntryNode(entry));
}

function deleteEntryNode(entry) {
  const record = entryNodes.get(entry.id);
  if (record) {
    record.node.remove();
    entryNodes.delete(entry.id);
  }
  dirtyEntryIds.delete(entry.id);
  deletedEntryIds.add(entry.id);
}

function updateEntry(entry, text, speakerLabel, speakerIndex) {
  entry.text = text;
  entry.speakerLabel = speakerLabel;
  entry.speakerIndex = speakerIndex;
  const record = entryNodes.get(entry.id);
  if (record) {
    record.body.textContent = text;
    applySpeakerBadge(record.speakerEl, entry.channel, speakerLabel, speakerIndex);
  }
  dirtyEntryIds.add(entry.id);
}

function replaceChannelSegments(sessionId, channel, segments) {
  let segIdx = 0;
  entries = entries.filter((entry) => {
    if (entry.sessionId !== sessionId || entry.channel !== channel) return true;
    if (segIdx < segments.length) {
      const seg = segments[segIdx++];
      updateEntry(entry, seg.text, seg.speakerLabel, seg.speakerIndex);
      return true;
    }
    deleteEntryNode(entry);
    return false;
  });
  for (; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx];
    appendEntry(sessionId, channel, seg.text, seg.speakerLabel, seg.speakerIndex);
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
  const upsertEntries = Array.from(dirtyEntryIds, (id) => entryNodes.get(id).entry);
  const deleteIds = [...deletedEntryIds];
  dirtyEntryIds.clear();
  deletedEntryIds.clear();
  try {
    await saveTranscriptChanges({ upsertEntries, deleteIds, startedAt });
  } catch (err) {
    if (!clearPending) {
      for (const { id } of upsertEntries) {
        if (entryNodes.has(id)) dirtyEntryIds.add(id);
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
  rebuildEntriesDom();
}

function populateModels() {
  const prev = ui.modelSelect.value;
  ui.modelSelect.innerHTML = "";
  MODELS.forEach((m, idx) => {
    const opt = document.createElement("option");
    opt.value = String(idx);
    const tag = cachedFiles.has(m.file) ? " [cached]" : ` (~${m.mb.toFixed(0)} MB)`;
    opt.textContent = `${m.name}${tag}`;
    ui.modelSelect.append(opt);
  });
  if (prev !== "" && Number(prev) < MODELS.length) {
    ui.modelSelect.value = prev;
  }
}

function populateLangs(preferredLang = null) {
  const model = MODELS[Number(ui.modelSelect.value)] || MODELS[0];
  const prev = preferredLang || ui.langSelect.value;
  ui.langSelect.innerHTML = "";
  for (const code of model.langs) {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = langLabel(code);
    ui.langSelect.append(opt);
  }
  ui.langSelect.value = model.langs.includes(prev) ? prev : model.langs[0];
}

async function savePreferences() {
  const model = MODELS[Number(ui.modelSelect.value)] || MODELS[0];
  try {
    await chrome.storage.local.set({
      modelFile: model.file,
      lang: ui.langSelect.value,
      includeMic: ui.micToggle.checked,
      lowCpu: ui.lowCpuToggle.checked,
    });
  } catch (err) {
    setStatus(`Could not save preferences: ${err.message || err}`);
  }
}

function applyPreferences(saved) {
  const idx = MODELS.findIndex((m) => m.file === saved.modelFile);
  ui.modelSelect.value = String(idx >= 0 ? idx : 0);
  populateLangs(saved.lang || "en");
  if (typeof saved.includeMic === "boolean") {
    ui.micToggle.checked = saved.includeMic;
  }
  ui.lowCpuToggle.checked = saved.lowCpu !== false;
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

function handleWorkerEvents(sessionId, channel, evList, allowPartial) {
  if (channel !== "remote" && channel !== "mic") return;
  let committedChanged = false;
  let partialChanged = false;

  for (const ev of evList) {
    if (ev.type === "commit") {
      if (channel === "remote") {
        if (capturedIsMeet) {
          const segments = speakerTimeline.attributeWords(ev.words || [], remoteSessionStartMs);
          for (const seg of segments) {
            if (seg.text) {
              appendEntry(sessionId, "remote", seg.text, seg.speakerLabel, seg.speakerIndex);
              committedChanged = true;
            }
          }
        } else {
          const text = formatWords(ev.words || []);
          if (text) {
            appendEntry(sessionId, "remote", text, "Tab", 0);
            committedChanged = true;
          }
        }
      } else {
        const text = formatWords(ev.words || []);
        if (text) {
          appendEntry(sessionId, "mic", text, "You", 0);
          committedChanged = true;
        }
      }
      partials[channel] = { open: "", tail: "" };
      partialChanged = true;
    } else if (ev.type === "replace") {
      if (channel === "remote") {
        if (capturedIsMeet) {
          const segments = speakerTimeline.attributeWords(ev.words || [], remoteSessionStartMs);
          replaceChannelSegments(sessionId, "remote", segments.filter((seg) => seg.text));
        } else {
          const text = formatWords(ev.words || []);
          replaceChannelSegments(
            sessionId,
            "remote",
            text ? [{ speakerLabel: "Tab", speakerIndex: 0, text }] : []
          );
        }
      } else {
        const text = formatWords(ev.words || []);
        replaceChannelSegments(
          sessionId,
          "mic",
          text ? [{ speakerLabel: "You", speakerIndex: 0, text }] : []
        );
      }
      committedChanged = true;
      partials[channel] = { open: "", tail: "" };
      partialChanged = true;
    } else if (ev.type === "partial" && allowPartial) {
      partials[channel] = {
        open: formatWords(ev.open || []),
        tail: formatWords(ev.tail || []),
      };
      partialChanged = true;
    }
  }

  if (partialChanged) renderPartial(channel);
  if (committedChanged || partialChanged) {
    syncTranscriptChrome();
    scrollToBottomIfNeeded();
  }
  if (committedChanged) scheduleTranscriptSave();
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
  syncTranscriptChrome();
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
    handleWorkerEvents(msg.sessionId, msg.channel, msg.ev || [], matchesActive);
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
        syncClearCacheBtn();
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
  populateModels();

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

  const model = MODELS[Number(ui.modelSelect.value)] || MODELS[0];
  const lang = ui.langSelect.value;
  const includeMic = ui.micToggle.checked;

  isStarting = true;
  startupAbortedReason = null;
  ui.toggleBtn.disabled = true;
  ui.modelSelect.disabled = true;
  ui.langSelect.disabled = true;
  ui.micToggle.disabled = true;
  ui.lowCpuToggle.disabled = true;
  syncClearCacheBtn();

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
      speakerTimeline.reset();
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
      lowCpu: ui.lowCpuToggle.checked,
      preserveRemoteTimestamps: isMeet,
    });

    isRecording = true;
    if (isMeet) sendMeetHookMessage(tab.id, "MEET_HOOK_START");
    ui.toggleBtn.textContent = "Stop";
    ui.toggleBtn.classList.add("stop");
    ui.toggleBtn.disabled = false;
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
    syncClearCacheBtn();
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
  syncTranscriptChrome();
  flushTranscriptSave();

  ui.toggleBtn.disabled = true;
  syncClearCacheBtn();
  setBadge("busy", "Stopping");
  setStatus("Finishing transcript…");
  refreshTargetTab();
  worker.postMessage({ type: "stop", sessionId });
}

function buildMarkdownParts() {
  const headerDate = startedAt ? new Date(startedAt) : new Date();
  const label = Number.isNaN(headerDate.getTime())
    ? new Date().toLocaleString()
    : headerDate.toLocaleString();
  const parts = [`# Transcript (${label})\n\n`];
  for (const e of entries) {
    parts.push(`- **[${e.time}] ${entrySpeakerLabel(e)}:** ${e.text}\n`);
  }
  return parts;
}

function buildMarkdownText() {
  return buildMarkdownParts().join("");
}

async function boot() {
  isBooting = true;
  ui.micToggle.disabled = true;
  ui.lowCpuToggle.disabled = true;
  syncClearCacheBtn();
  try {
    try {
      const win = await chrome.windows.getCurrent();
      panelWindowId = typeof win?.id === "number" ? win.id : null;
    } catch {
      panelWindowId = null;
    }
    refreshTargetTab();
    setBadge("busy", "Loading");
    setStatus("Loading TinyASR WASM and VAD…");
    const [files, preferences, wasmModule, vad, para] = await Promise.all([
      listCachedModels(),
      chrome.storage.local.get(["modelFile", "lang", "includeMic", "lowCpu"]),
      compileWasmModule(),
      fetchCachedModel(SUPPORT_FILES.vad.file, SUPPORT_FILES.vad.mb, (got, total) => {
        if (isBooting) setProgress(got, total);
      }),
      fetchCachedModel(SUPPORT_FILES.para.file, SUPPORT_FILES.para.mb).catch(() => null),
      loadTranscript().then(restoreTranscript),
    ]);

    cachedFiles = files;
    cachedFiles.add(SUPPORT_FILES.vad.file);
    if (para) cachedFiles.add(SUPPORT_FILES.para.file);
    populateModels();
    applyPreferences(preferences);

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
      syncClearCacheBtn();
    };

    worker.postMessage({ type: "init", wasmModule, vad, para }, para ? [vad, para] : [vad]);
  } catch (err) {
    isBooting = false;
    setBadge("idle", "Error");
    setStatus(`Boot failed: ${err.message}`);
    setProgress(null);
    syncClearCacheBtn();
  }
}

ui.modelSelect.addEventListener("change", () => {
  populateLangs();
  savePreferences();
});

ui.langSelect.addEventListener("change", savePreferences);
ui.micToggle.addEventListener("change", savePreferences);
ui.lowCpuToggle.addEventListener("change", savePreferences);

ui.toggleBtn.addEventListener("click", () => {
  if (isRecording) stopTranscription();
  else startTranscription();
});

ui.copyBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(buildMarkdownText());
    setStatus("Copied transcript to clipboard.");
  } catch (err) {
    setStatus(`Clipboard copy failed: ${err.message || err}`);
  }
});

ui.exportBtn.addEventListener("click", () => {
  const parts = buildMarkdownParts();
  const blob = new Blob(parts, { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-");
  a.href = url;
  a.download = `transcript-${stamp}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

ui.clearBtn.addEventListener("click", () => {
  entries = [];
  startedAt = null;
  if (pendingStop) pendingStop.cleared = true;
  speakerTimeline.reset();
  lastCapturedTabId = null;
  lastCapturedMeetingKey = null;
  dirtyEntryIds.clear();
  deletedEntryIds.clear();
  clearPending = true;
  entryNodes.clear();
  ui.entriesList.replaceChildren();
  clearPartials();
  syncTranscriptChrome();
  flushTranscriptSave();
});

ui.clearCacheBtn.addEventListener("click", async () => {
  if (ui.clearCacheBtn.disabled) return;
  isClearingCache = true;
  syncClearCacheBtn();
  try {
    await clearModelCache();
    cachedFiles = new Set();
    loadedModelFile = null;
    if (worker) worker.postMessage({ type: "unloadAll" });
    populateModels();
    setStatus("Model cache cleared. Models will re-download on next use.");
  } catch (err) {
    setStatus(`Failed to clear cache: ${err.message || err}`);
  } finally {
    isClearingCache = false;
    syncClearCacheBtn();
  }
});

ui.transcript.addEventListener("scroll", () => {
  const el = ui.transcript;
  autoScroll = el.scrollTop + el.clientHeight >= el.scrollHeight - 40;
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
  speakerTimeline.recordSpeaker(msg.csrcId, msg.audioLevel, msg.ts);
});

window.addEventListener("pagehide", () => {
  stopMeetHook();
});

boot();
