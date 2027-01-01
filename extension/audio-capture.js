const RESTRICTED_URL_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "devtools://",
  "view-source:",
  "https://chrome.google.com/webstore",
  "https://chromewebstore.google.com",
];

export function validateCapturableTab(tab) {
  if (!tab || !tab.id) {
    throw new Error("No active tab found.");
  }
  const url = (tab.url || "").toLowerCase();
  if (RESTRICTED_URL_PREFIXES.some((prefix) => url.startsWith(prefix))) {
    throw new Error("Browser and restricted pages cannot be captured. Switch to a regular web page.");
  }
  return tab;
}

export function formatTabCaptureError(err) {
  const message = err?.message || String(err || "");
  if (/not been invoked|activeTab/i.test(message)) {
    return new Error(
      "Click the extension icon on this tab to grant audio capture, then click Start.",
      { cause: err }
    );
  }
  return err;
}

export function getTabStreamId(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      if (chrome.runtime.lastError) {
        const rawErr = new Error(chrome.runtime.lastError.message);
        console.error("[TinyASR] tabCapture.getMediaStreamId failed:", {
          tabId,
          message: rawErr.message,
        });
        reject(formatTabCaptureError(rawErr));
        return;
      }
      if (!streamId) {
        reject(new Error("Could not obtain tab capture stream ID."));
        return;
      }
      resolve(streamId);
    });
  });
}

export async function openTabAudioStream(streamId) {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });
}

export async function attachTabPlayback(tabStream) {
  const ctx = new AudioContext();
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    ctx.close().catch(() => {});
  }
  try {
    const tabSource = ctx.createMediaStreamSource(tabStream);
    tabSource.connect(ctx.destination);
    if (ctx.state === "suspended") await ctx.resume();
    return { ctx, tabSource, stop };
  } catch (err) {
    stop();
    throw err;
  }
}

export async function createAudioPipeline({
  playback,
  tabStream,
  includeMic,
  onChunk,
  onMicError,
  onTrackEnded,
}) {
  playback ??= await attachTabPlayback(tabStream);
  const { ctx, tabSource } = playback;
  let micStream = null;
  let micNode = null;
  let remoteNode = null;
  let stopped = false;
  const endedChannels = new Set();
  const trackListeners = [];

  const watchTracks = (stream, channel) => {
    for (const track of stream.getAudioTracks()) {
      const onEnded = () => {
        if (stopped || endedChannels.has(channel)) return;
        endedChannels.add(channel);
        if (onTrackEnded) onTrackEnded(channel);
      };
      track.addEventListener("ended", onEnded);
      trackListeners.push({ track, onEnded });
    }
  };

  const stopCapture = () => {
    if (stopped) return;
    stopped = true;
    for (const { track, onEnded } of trackListeners) {
      track.removeEventListener("ended", onEnded);
    }
    trackListeners.length = 0;
    if (remoteNode) remoteNode.port.onmessage = null;
    if (micNode) micNode.port.onmessage = null;
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    playback.stop();
  };

  try {
    await ctx.audioWorklet.addModule(chrome.runtime.getURL("pcm-worklet.js"));

    watchTracks(tabStream, "remote");

    remoteNode = new AudioWorkletNode(ctx, "pcm-resampler");
    remoteNode.port.onmessage = (ev) => onChunk("remote", ev.data);
    tabSource.connect(remoteNode);

    if (includeMic) {
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
        const micSource = ctx.createMediaStreamSource(micStream);
        micNode = new AudioWorkletNode(ctx, "pcm-resampler");
        micNode.port.onmessage = (ev) => onChunk("mic", ev.data);
        micSource.connect(micNode);
        watchTracks(micStream, "mic");
      } catch (err) {
        if (micNode) {
          micNode.port.onmessage = null;
          micNode = null;
        }
        if (micStream) {
          micStream.getTracks().forEach((t) => t.stop());
          micStream = null;
        }
        if (onMicError) onMicError(err);
      }
    }
    if (tabStream.getAudioTracks().some((track) => track.readyState === "ended")) {
      throw new Error("Tab audio ended during startup.");
    }
  } catch (err) {
    stopCapture();
    throw err;
  }

  return {
    hasMic: Boolean(micStream),
    stop() {
      if (stopped) return;
      stopCapture();
      tabStream.getTracks().forEach((t) => t.stop());
    },
  };
}
