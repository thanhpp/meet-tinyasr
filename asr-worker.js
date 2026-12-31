const BEAM = 1;
const SILENCE_GATE_CHUNKS = 40;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

let wasmExports = null;
let wasmMemory = null;
let pcmScratchPtr = 0;
let pcmScratchCap = 0;
let vadBytes = null;
let paraBytes = null;
let activeSessionId = null;
let preserveRemoteTimestamps = false;
const loadedModels = {};
const sessions = {};

function memU8() {
  return new Uint8Array(wasmMemory.buffer);
}

function readCString(ptr) {
  if (!ptr) return "";
  const u8 = memU8();
  if (ptr < 0 || ptr >= u8.length) return "";
  let end = ptr;
  while (end < u8.length && u8[end] !== 0) end++;
  return decoder.decode(u8.subarray(ptr, end));
}

function putBytes(bytes) {
  const ptr = wasmExports.tinyasr_alloc(bytes.length);
  if (!ptr && bytes.length > 0) throw new Error("WASM allocation failed");
  memU8().set(bytes, ptr);
  return [ptr, bytes.length];
}

function putCString(text) {
  return putBytes(encoder.encode(text + "\0"));
}

function freeBuf(buf) {
  if (buf && buf[0]) wasmExports.tinyasr_dealloc(buf[0], buf[1]);
}

function freePcmScratch() {
  if (pcmScratchPtr) wasmExports.tinyasr_dealloc(pcmScratchPtr, pcmScratchCap);
  pcmScratchPtr = 0;
  pcmScratchCap = 0;
}

function isSilent(samples) {
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] !== 0) return false;
  }
  return true;
}

function pushPcm(session, samples, skipSilenceGate = false) {
  if (!skipSilenceGate) {
    if (isSilent(samples)) {
      if (session.silentChunks >= SILENCE_GATE_CHUNKS) return 0;
      session.silentChunks++;
    } else {
      session.silentChunks = 0;
    }
  }

  const byteLen = samples.length * 4;
  if (byteLen > pcmScratchCap) {
    freePcmScratch();
    pcmScratchPtr = wasmExports.tinyasr_alloc(byteLen);
    if (!pcmScratchPtr) throw new Error("WASM allocation failed");
    pcmScratchCap = byteLen;
  }
  new Float32Array(wasmMemory.buffer, pcmScratchPtr, samples.length).set(samples);
  return wasmExports.tinyasr_session_push(session.ptr, pcmScratchPtr, samples.length);
}

function freeAllModels() {
  for (const [name, modelPtr] of Object.entries(loadedModels)) {
    delete loadedModels[name];
    if (modelPtr) wasmExports.tinyasr_free(modelPtr);
  }
}

function loadModel(file, buf) {
  if (loadedModels[file]) return;
  try {
    finishAllSessions();
  } finally {
    freeAllModels();
  }

  let modelBuf = null;
  let vadBuf = null;
  let errPtr = 0;
  let modelPtr = 0;
  try {
    modelBuf = putBytes(new Uint8Array(buf));
    vadBuf = putBytes(vadBytes);
    errPtr = wasmExports.tinyasr_alloc(256);
    if (!errPtr) throw new Error("WASM allocation failed");
    memU8()[errPtr] = 0;

    modelPtr = wasmExports.tinyasr_load(
      modelBuf[0],
      modelBuf[1],
      vadBuf[0],
      vadBuf[1],
      errPtr,
      256
    );
    const errMsg = readCString(errPtr);
    if (!modelPtr) throw new Error(errMsg || `Failed to load ${file}`);
  } finally {
    freeBuf(modelBuf);
    freeBuf(vadBuf);
    if (errPtr) wasmExports.tinyasr_dealloc(errPtr, 256);
  }

  if (paraBytes) {
    let pBuf = null;
    let pErr = 0;
    try {
      pBuf = putBytes(paraBytes);
      pErr = wasmExports.tinyasr_alloc(256);
      if (!pErr) throw new Error("WASM allocation failed");
      memU8()[pErr] = 0;
      wasmExports.tinyasr_set_para(modelPtr, pBuf[0], pBuf[1], pErr, 256);
      const pErrMsg = readCString(pErr);
      if (pErrMsg) throw new Error(pErrMsg);
    } catch (err) {
      wasmExports.tinyasr_free(modelPtr);
      throw err;
    } finally {
      freeBuf(pBuf);
      if (pErr) wasmExports.tinyasr_dealloc(pErr, 256);
    }
  }

  loadedModels[file] = modelPtr;
}

function createSession(modelPtr, lang, lowCpu = true) {
  let langBuf = null;
  let errPtr = 0;
  try {
    langBuf = putCString(lang);
    errPtr = wasmExports.tinyasr_alloc(512);
    if (!errPtr) throw new Error("WASM allocation failed");
    memU8()[errPtr] = 0;
    const sessionPtr = wasmExports.tinyasr_session_new(
      modelPtr,
      langBuf[0],
      wasmExports.tinyasr_clock(),
      BEAM,
      lowCpu ? 1 : 0,
      errPtr,
      512
    );
    const errMsg = readCString(errPtr);
    if (!sessionPtr) throw new Error(errMsg || `Failed to start session for ${lang}`);
    return sessionPtr;
  } finally {
    freeBuf(langBuf);
    if (errPtr) wasmExports.tinyasr_dealloc(errPtr, 512);
  }
}

function finishAllSessions(sessionId = activeSessionId) {
  const entries = Object.entries(sessions);
  for (const [channel] of entries) delete sessions[channel];
  activeSessionId = null;
  preserveRemoteTimestamps = false;

  let firstErr = null;
  for (const [channel, { ptr: sessionPtr }] of entries) {
    if (!sessionPtr) continue;
    try {
      const raw = readCString(wasmExports.tinyasr_session_finish(sessionPtr));
      if (raw) {
        const ev = JSON.parse(raw);
        if (ev.length) postMessage({ type: "events", sessionId, channel, ev });
      }
    } catch (err) {
      if (!firstErr) firstErr = err;
    } finally {
      wasmExports.tinyasr_session_free(sessionPtr);
    }
  }
  if (firstErr) throw firstErr;
}

onmessage = (event) => {
  const msg = event.data;
  const isLoadModel = Boolean(msg && msg.type === "loadModel");
  try {
    if (msg.type === "init") {
      vadBytes = new Uint8Array(msg.vad);
      paraBytes = msg.para ? new Uint8Array(msg.para) : null;
      const mod = msg.wasmModule ?? new WebAssembly.Module(msg.wasm);
      const inst = new WebAssembly.Instance(mod, {
        env: { now: () => performance.now() / 1000 },
      });
      wasmExports = inst.exports;
      wasmMemory = wasmExports.memory;
      postMessage({ type: "ready" });
    } else if (msg.type === "loadModel") {
      loadModel(msg.file, msg.buf);
      postMessage({ type: "loaded", reqId: msg.reqId, file: msg.file });
    } else if (msg.type === "unloadAll") {
      try {
        finishAllSessions();
      } finally {
        freePcmScratch();
        freeAllModels();
      }
      postMessage({ type: "unloaded" });
    } else if (msg.type === "start") {
      finishAllSessions();
      const modelPtr = loadedModels[msg.file];
      if (!modelPtr) throw new Error(`Model not loaded: ${msg.file}`);
      const created = [];
      try {
        for (const channel of msg.channels) {
          created.push([channel, createSession(modelPtr, msg.lang, msg.lowCpu)]);
        }
      } catch (err) {
        for (const [, sessionPtr] of created) {
          wasmExports.tinyasr_session_free(sessionPtr);
        }
        throw err;
      }
      for (const [channel, sessionPtr] of created) {
        sessions[channel] = { ptr: sessionPtr, silentChunks: 0 };
      }
      activeSessionId = msg.sessionId;
      preserveRemoteTimestamps = Boolean(msg.preserveRemoteTimestamps);
      postMessage({ type: "started", sessionId: msg.sessionId, channels: msg.channels });
    } else if (msg.type === "audio") {
      if (activeSessionId === null || msg.sessionId !== activeSessionId) return;
      const session = sessions[msg.channel];
      if (!session) return;
      const skipSilenceGate = msg.channel === "remote" && preserveRemoteTimestamps;
      const raw = readCString(pushPcm(session, msg.x, skipSilenceGate));
      if (raw) {
        const ev = JSON.parse(raw);
        if (ev.length) {
          postMessage({ type: "events", sessionId: msg.sessionId, channel: msg.channel, ev });
        }
      }
    } else if (msg.type === "stop") {
      if (activeSessionId === null || msg.sessionId !== activeSessionId) return;
      finishAllSessions(msg.sessionId);
      postMessage({ type: "stopped", sessionId: msg.sessionId });
    }
  } catch (err) {
    const text = String((err && err.message) || err);
    if (isLoadModel) {
      postMessage({ type: "error", reqId: msg.reqId, text });
    } else {
      const sessionId = msg && msg.sessionId !== undefined ? msg.sessionId : activeSessionId;
      postMessage({ type: "error", sessionId, text });
    }
  }
};
