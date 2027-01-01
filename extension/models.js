export const HF_MODELS_BASE =
  "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/";

export const SUPPORT_FILES = {
  vad: { file: "silero_vad.onnx", mb: 1.9 },
  para: { file: "tinypar.tpar", mb: 0.7 },
};

export const MODELS = [
  { file: "en-ru-uk.tzf", name: "English / Russian / Ukrainian", langs: ["en", "ru", "uk"], mb: 33.4 },
  { file: "vi.tzf", name: "Vietnamese", langs: ["vi"], mb: 35.1 },
  { file: "en-es-it-pt.tzf", name: "Spanish / Italian / Portuguese", langs: ["es", "it", "pt"], mb: 32.2 },
  { file: "fr-de.tzf", name: "French / German", langs: ["fr", "de"], mb: 32.3 },
  { file: "zh.tzf", name: "Chinese (Simplified / Traditional)", langs: ["zh-Hans", "zh-Hant"], mb: 37.2 },
  { file: "ja.tzf", name: "Japanese", langs: ["ja", "ja-Hira", "ja-Kana"], mb: 37.0 },
  { file: "ko.tzf", name: "Korean", langs: ["ko"], mb: 36.0 },
  { file: "id-ms.tzf", name: "Indonesian / Malay", langs: ["id", "ms"], mb: 31.3 },
  { file: "th-lo.tzf", name: "Thai / Lao", langs: ["th", "lo"], mb: 35.1 },
  { file: "hi-mr-ur.tzf", name: "Hindi / Marathi / Urdu", langs: ["hi", "hi-Deva", "mr", "mr-Deva", "ur"], mb: 31.8 },
  { file: "ar.tzf", name: "Arabic", langs: ["ar", "ar-EG", "ar-Levantine", "ar-Gulf"], mb: 31.3 },
  { file: "nl-sv-no-da-is-af.tzf", name: "Dutch / Swedish / Norwegian / Danish", langs: ["nl", "sv", "no-Bokmål", "no-Nynorsk", "da", "is", "af"], mb: 36.5 },
  { file: "pl-cs-sk.tzf", name: "Polish / Czech / Slovak", langs: ["pl", "cs", "sk"], mb: 31.8 },
  { file: "tr-az.tzf", name: "Turkish / Azerbaijani", langs: ["tr", "az"], mb: 31.3 },
  { file: "yue.tzf", name: "Cantonese", langs: ["yue"], mb: 37.9 },
];

const LANG_LABELS = {
  en: "English",
  vi: "Vietnamese",
  ru: "Russian",
  uk: "Ukrainian",
  es: "Spanish",
  it: "Italian",
  pt: "Portuguese",
  fr: "French",
  de: "German",
  "zh-Hans": "Chinese (Simplified)",
  "zh-Hant": "Chinese (Traditional)",
  ja: "Japanese (Standard)",
  "ja-Hira": "Japanese (Hiragana)",
  "ja-Kana": "Japanese (Katakana)",
  ko: "Korean",
  id: "Indonesian",
  ms: "Malay",
  th: "Thai",
  lo: "Lao",
  hi: "Hindi",
  "hi-Deva": "Hindi (Devanagari)",
  mr: "Marathi",
  "mr-Deva": "Marathi (Devanagari)",
  ur: "Urdu",
  ar: "Arabic (Standard)",
  "ar-EG": "Arabic (Egypt)",
  "ar-Levantine": "Arabic (Levantine)",
  "ar-Gulf": "Arabic (Gulf)",
  nl: "Dutch",
  sv: "Swedish",
  "no-Bokmål": "Norwegian (Bokmål)",
  "no-Nynorsk": "Norwegian (Nynorsk)",
  da: "Danish",
  is: "Icelandic",
  af: "Afrikaans",
  pl: "Polish",
  cs: "Czech",
  sk: "Slovak",
  tr: "Turkish",
  az: "Azerbaijani",
  yue: "Cantonese",
};

export function langLabel(code) {
  return LANG_LABELS[code] || code;
}

const DB_NAME = "meet-tinyasr-models";
const STORE_NAME = "files";
const FETCH_TIMEOUT_MS = 5 * 60 * 1000;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  const pending = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE_NAME)) {
        req.result.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        if (dbPromise === pending) dbPromise = null;
      };
      db.onversionchange = () => {
        if (dbPromise === pending) dbPromise = null;
        db.close();
      };
      resolve(db);
    };
    req.onerror = () => {
      if (dbPromise === pending) dbPromise = null;
      reject(req.error);
    };
  });
  dbPromise = pending;
  return pending;
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function writeCache(write) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    write(tx.objectStore(STORE_NAME));
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = (event) => {
      reject(tx.error || event.target.error || new Error("Model cache transaction aborted"));
    };
  });
}

export async function listCachedModels() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAllKeys();
    req.onsuccess = () => resolve(new Set(req.result));
    req.onerror = () => reject(req.error);
  });
}

export async function clearModelCache() {
  await writeCache((store) => store.clear());
}

async function readModel(body, total, onProgress, signal) {
  onProgress?.(0, total);
  const reader = body.getReader();
  const head = new Uint8Array(2);
  let received = 0;
  let tail;
  try {
    while (received < head.length) {
      const { value, done } = await reader.read();
      if (done) break;
      const needed = head.length - received;
      head.set(value.subarray(0, needed), received);
      tail = value.subarray(needed);
      received += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const progress = new TransformStream({
    start(controller) {
      if (!received) return;
      controller.enqueue(head.subarray(0, received));
      if (tail.length) controller.enqueue(tail);
      onProgress?.(received, total);
    },
    transform(chunk, controller) {
      received += chunk.byteLength;
      onProgress?.(received, total);
      controller.enqueue(chunk);
    },
  });
  let stream = body.pipeThrough(progress, { signal });
  if (head[0] === 0x1f && head[1] === 0x8b) {
    stream = stream.pipeThrough(new DecompressionStream("gzip"));
  }
  return new Response(stream).arrayBuffer();
}

export async function fetchCachedModel(filename, expectedMb, onProgress, { signal } = {}) {
  const cached = await idbGet(filename);
  if (cached) return cached;

  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new Error(`Timed out downloading ${filename}`)),
    FETCH_TIMEOUT_MS
  );

  try {
    const url = `${HF_MODELS_BASE}${filename}.gz`;
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`Failed to download ${filename} (${resp.status} ${resp.statusText})`);
    }

    const total = Number(resp.headers.get("content-length")) || expectedMb * 1e6;
    const unpacked = await readModel(resp.body, total, onProgress, controller.signal);
    controller.signal.throwIfAborted();
    await writeCache((store) => store.put(unpacked, filename));
    return unpacked;
  } catch (err) {
    controller.abort(err);
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}
