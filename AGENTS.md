# AGENTS.md

- Zero-build unpacked Chrome MV3 extension: no bundler, no npm dependencies.
- `vendor/tinyasr.wasm` and `vendor/tinyasr-relaxed.wasm` are upstream prebuilt binaries from `dkaraush/tinyasr/web/`.
- English (`en`) is in `en-ru-uk.tzf`, not `en-es-it-pt.tzf`.
- Speaker hook security boundary: `meet-webrtc-hook.js` (`world: "MAIN"`) is untrusted; `meet-relay.js` (`world: "ISOLATED"`) validates payloads and never reads DOM/names; `sidepanel.js` scopes `MEET_SPEAKER` by `capturedTabId` and `isRecording`.
- Timestamp alignment invariant: `preserveRemoteTimestamps: true` disables remote silence gating on Meet so TinyASR `w.start`/`w.end` stay 1:1 with wall-clock time for `speaker-timeline.js`.
- Syntax check:

```bash
for f in asr-worker.js background.js meet-relay.js meet-webrtc-hook.js pcm-worklet.js; do node --check "$f"; done
for f in audio-capture.js models.js sidepanel.js speaker-timeline.js transcript-store.js; do node --input-type=module --check < "$f"; done
```
