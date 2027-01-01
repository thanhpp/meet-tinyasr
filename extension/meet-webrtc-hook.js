(() => {
  if (window.__meetTinyAsrHookInstalled) return;
  const OrigRTCPeerConnection = window.RTCPeerConnection;
  if (typeof OrigRTCPeerConnection !== "function") return;
  window.__meetTinyAsrHookInstalled = true;

  const RELAY_SOURCE = "meet-tinyasr-relay";
  const HOOK_SOURCE = "meet-tinyasr-hook";
  const POLL_INTERVAL_MS = 75;
  const ACTIVE_WINDOW_MS = 500;
  const SILENCE_HOLD_MS = 200;
  const HEARTBEAT_MS = 250;
  const MIN_AUDIO_LEVEL = 0.01;
  const IGNORED_CSRC = 42;
  // Epoch ms timestamps exceed 1e12; smaller values are performance.now()-relative.
  const EPOCH_MS_THRESHOLD = 1e12;

  const peerConnections = new Set();
  let pollTimer = null;
  let lastSpokenCsrc = null;
  let lastSpokenAt = 0;
  let emittedCsrc = null;
  let lastEmitAt = 0;

  class RTCPeerConnection extends OrigRTCPeerConnection {
    constructor(...args) {
      super(...args);
      peerConnections.add(this);
      this.addEventListener("connectionstatechange", () => {
        if (this.connectionState === "closed") peerConnections.delete(this);
      });
    }
  }

  window.RTCPeerConnection = RTCPeerConnection;

  function isFreshTimestamp(ts, now, perfNow) {
    if (typeof ts !== "number" || !Number.isFinite(ts)) return false;
    const age = ts >= EPOCH_MS_THRESHOLD ? now - ts : perfNow - ts;
    return age <= ACTIVE_WINDOW_MS;
  }

  function emit(csrcId, audioLevel, ts) {
    emittedCsrc = csrcId;
    lastEmitAt = ts;
    window.postMessage(
      { source: HOOK_SOURCE, type: "SPEAKER", csrcId, audioLevel, ts },
      window.location.origin,
    );
  }

  function poll() {
    const now = Date.now();
    const perfNow = performance.now();
    let bestCsrc = null;
    let bestLevel = 0;

    for (const pc of peerConnections) {
      if (pc.connectionState === "closed") {
        peerConnections.delete(pc);
        continue;
      }
      let receivers;
      try {
        receivers = pc.getReceivers();
      } catch {
        continue;
      }
      for (const receiver of receivers) {
        if (!receiver.track || receiver.track.kind !== "audio" || receiver.track.readyState !== "live") {
          continue;
        }
        let sources;
        try {
          if (typeof receiver.getContributingSources !== "function") continue;
          sources = receiver.getContributingSources();
        } catch {
          continue;
        }
        for (const s of sources) {
          if (
            !s ||
            !Number.isInteger(s.source) ||
            s.source < 0 ||
            s.source === IGNORED_CSRC ||
            typeof s.audioLevel !== "number" ||
            !Number.isFinite(s.audioLevel) ||
            s.audioLevel <= MIN_AUDIO_LEVEL ||
            !isFreshTimestamp(s.timestamp, now, perfNow)
          ) {
            continue;
          }
          const level = Math.min(1, s.audioLevel);
          if (level > bestLevel) {
            bestLevel = level;
            bestCsrc = s.source;
          }
        }
      }
    }

    if (bestCsrc !== null) {
      lastSpokenCsrc = bestCsrc;
      lastSpokenAt = now;
      if (bestCsrc !== emittedCsrc || now - lastEmitAt >= HEARTBEAT_MS) {
        emit(bestCsrc, bestLevel, now);
      }
      return;
    }

    if (lastSpokenCsrc !== null && now - lastSpokenAt < SILENCE_HOLD_MS) return;

    lastSpokenCsrc = null;
    if (emittedCsrc !== null) emit(null, 0, now);
  }

  function start() {
    if (pollTimer !== null) return;
    pollTimer = window.setInterval(poll, POLL_INTERVAL_MS);
    poll();
  }

  function stop() {
    if (pollTimer === null) return;
    window.clearInterval(pollTimer);
    pollTimer = null;
    if (emittedCsrc !== null) emit(null, 0, Date.now());
    lastSpokenCsrc = null;
    lastSpokenAt = 0;
    emittedCsrc = null;
    lastEmitAt = 0;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.source !== RELAY_SOURCE) return;
    if (data.type === "START") start();
    else if (data.type === "STOP") stop();
  });

  window.addEventListener("pagehide", stop);
})();
