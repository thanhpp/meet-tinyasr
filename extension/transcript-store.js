const LEGACY_KEYS = ["transcriptEntries", "transcriptStartedAt"];
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  const pending = new Promise((resolve, reject) => {
    const req = indexedDB.open("meet-tinyasr-transcripts", 1);
    const reset = () => {
      if (dbPromise === pending) dbPromise = null;
    };
    req.onupgradeneeded = () => {
      req.result.createObjectStore("entries", { keyPath: "id" });
      req.result.createObjectStore("meta");
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = reset;
      db.onversionchange = db.onerror = () => {
        reset();
        db.close();
      };
      resolve(db);
    };
    req.onerror = () => {
      reset();
      reject(req.error);
    };
  });
  dbPromise = pending;
  return pending;
}

async function transaction(mode, run) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(["entries", "meta"], mode);
    tx.onabort = tx.onerror = (event) => {
      reject(tx.error || event.target.error || new Error("Transcript transaction aborted"));
    };
    try {
      const result = run(tx.objectStore("entries"), tx.objectStore("meta"));
      tx.oncomplete = () => resolve(result);
    } catch (err) {
      tx.abort();
      reject(err);
    }
  });
}

function legacyEntries(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = raw.filter((entry) =>
    entry && typeof entry.text === "string" && entry.text &&
    (entry.channel === "remote" || entry.channel === "mic")
  );
  let maxId = 0;
  for (const { id } of valid) {
    if (Number.isInteger(id) && id > maxId) maxId = id;
  }
  const seen = new Set();
  return valid.map(({ id, sessionId, channel, time, text }) => {
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) id = ++maxId;
    seen.add(id);
    return {
      id,
      sessionId: Number.isInteger(sessionId) ? sessionId : 0,
      channel,
      time: typeof time === "string" ? time : "",
      text,
    };
  });
}

export async function loadTranscript(normalizeLegacy = legacyEntries) {
  const [rows, start] = await transaction("readonly", (entries, meta) => [
    entries.getAll(),
    meta.get("startedAt"),
  ]);
  const current = { entries: rows.result, startedAt: start.result ?? null };
  if (current.entries.length) return current;

  const saved = await chrome.storage.local.get(LEGACY_KEYS);
  if (!LEGACY_KEYS.some((key) => key in saved)) return current;
  const entries = normalizeLegacy(saved.transcriptEntries);
  const startedAt = typeof saved.transcriptStartedAt === "string" && saved.transcriptStartedAt
    ? saved.transcriptStartedAt
    : current.startedAt;
  await saveTranscriptChanges({ upsertEntries: entries, startedAt });
  await chrome.storage.local.remove(LEGACY_KEYS);
  return { entries: entries.sort((a, b) => a.id - b.id), startedAt };
}

export async function saveTranscriptChanges({ upsertEntries = [], deleteIds = [], startedAt = null }) {
  await transaction("readwrite", (entries, meta) => {
    for (const entry of upsertEntries) entries.put(entry);
    for (const id of deleteIds) entries.delete(id);
    meta.put(startedAt, "startedAt");
  });
}

export async function clearTranscript() {
  await transaction("readwrite", (entries, meta) => {
    entries.clear();
    meta.clear();
  });
  await chrome.storage.local.remove(LEGACY_KEYS);
}
