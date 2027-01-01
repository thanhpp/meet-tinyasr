(() => {
  if (window.__meetTinyAsrRelayInstalled) return;
  window.__meetTinyAsrRelayInstalled = true;

  const RELAY_SOURCE = "meet-tinyasr-relay";
  const HOOK_SOURCE = "meet-tinyasr-hook";

  function isValidCsrc(csrcId) {
    return (
      csrcId === null ||
      (typeof csrcId === "number" && Number.isInteger(csrcId) && csrcId >= 0)
    );
  }

  function isValidSpeakerPayload(data) {
    return (
      data &&
      typeof data === "object" &&
      data.source === HOOK_SOURCE &&
      data.type === "SPEAKER" &&
      isValidCsrc(data.csrcId) &&
      typeof data.audioLevel === "number" &&
      Number.isFinite(data.audioLevel) &&
      data.audioLevel >= 0 &&
      data.audioLevel <= 1 &&
      typeof data.ts === "number" &&
      Number.isFinite(data.ts) &&
      data.ts > 0
    );
  }

  function sendToExtension(message) {
    try {
      const result = chrome.runtime.sendMessage(message, () => {
        void chrome.runtime.lastError;
      });
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // Side Panel closed or extension context invalidated.
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message !== "object") return false;
    if (message.type === "MEET_HOOK_START") {
      window.postMessage({ source: RELAY_SOURCE, type: "START" }, window.location.origin);
    } else if (message.type === "MEET_HOOK_STOP") {
      window.postMessage({ source: RELAY_SOURCE, type: "STOP" }, window.location.origin);
    }
    return false;
  });

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!isValidSpeakerPayload(data)) return;
    sendToExtension({
      type: "MEET_SPEAKER",
      csrcId: data.csrcId,
      audioLevel: data.audioLevel,
      ts: data.ts,
    });
  });
})();
