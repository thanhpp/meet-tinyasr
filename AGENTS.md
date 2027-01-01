# AGENTS.md

- Unpacked Chrome MV3 extension in `extension/`, built from `src/*.blood` with Blood `0.0.30` (`scripts/build.sh`); zero npm dependencies.
- `extension/vendor/tinyasr.wasm` and `extension/vendor/tinyasr-relaxed.wasm` are upstream prebuilt binaries from `dkaraush/tinyasr/web/`.
- `extension/blood-boot-prod.min.js`, `extension/blood-host.min.js`, and `extension/blood-net.min.js` are pinned `anomalyco/blood-web` runtime bundles (`js/`, rev `6584f92cfdea503d8c436a8d6c6c21040738aab4`).
- English (`en`) is in `en-ru-uk.tzf`, not `en-es-it-pt.tzf`.
- Speaker hook security boundary: `extension/meet-webrtc-hook.js` (`world: "MAIN"`) is untrusted; `extension/meet-relay.js` (`world: "ISOLATED"`) validates payloads and never reads DOM/names; `extension/sidepanel-bridge.js` scopes `MEET_SPEAKER` by `capturedTabId` and `isRecording`.
- Timestamp alignment invariant: `preserveRemoteTimestamps: true` disables remote silence gating on Meet so TinyASR `w.start`/`w.end` stay 1:1 with wall-clock time for `src/timeline.blood`.
- Build, test, and syntax check:

```bash
./scripts/build.sh
bun scripts/test-wasm.mjs
for f in extension/asr-worker.js extension/background.js extension/meet-relay.js extension/meet-webrtc-hook.js extension/pcm-worklet.js; do node --check "$f"; done
for f in extension/audio-capture.js extension/models.js extension/sidepanel-bridge.js extension/transcript-store.js extension/wasm-client.js; do node --input-type=module --check < "$f"; done
```
