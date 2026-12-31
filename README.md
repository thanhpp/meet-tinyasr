# TinyASR

Chrome (Manifest V3) extension for 100% local, on-device live transcription of audio playing on any visible tab using Telegram's [TinyASR](https://huggingface.co/TelegramMessenger/TinyASR) WebAssembly runtime, with automatic speaker tracking on Google Meet.

## Features

- Runs completely on-device in Chrome via WebAssembly (`vendor/tinyasr-relaxed.wasm` / `vendor/tinyasr.wasm`).
- Downloads quantized INT4 language models (~31–38 MB each) on demand from `TelegramMessenger/TinyASR` on Hugging Face and caches them in IndexedDB.
- Captures audio from the active tab while keeping it audible, plus optional local microphone capture (`You`).
- Labels non-Meet tab audio as `Tab`; on Google Meet, separates participants anonymously (`Speaker 1`, `Speaker 2`, … via WebRTC CSRC, falling back to `Others`).
- Automatically stops recording when you switch tabs in the same window or close the captured tab.
- **Low CPU** mode is enabled by default; disable it before starting a recording to use standard processing.
- Persists transcripts incrementally in IndexedDB so reopening the Side Panel resumes where you left off.
- Exports transcripts to the clipboard or as Markdown (`.md`).

## Installation

1. Clone this repository.
2. Open `chrome://extensions` in Chrome or Chromium.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the cloned `meet-tinyasr` directory.
5. Open any tab playing audio (such as a video, podcast, or Google Meet call), click the **TinyASR** toolbar icon to open the Side Panel, choose a model/language (defaults to English in `en-ru-uk.tzf`; Vietnamese is `vi.tzf`), and click **Start**.

> If a Google Meet tab was already open when you installed or reloaded the extension, refresh it once so the `document_start` WebRTC speaker hook attaches. Non-Meet tabs are labeled `Tab`; unattributed Meet audio falls back to `Others`.

## Notes

- Chrome requires clicking the extension icon on the target tab to grant `tabCapture` access. Browser/restricted pages (`chrome://`, `chrome-extension://`, `edge://`, `about:`, `devtools://`, `view-source:`, Chrome Web Store) cannot be captured.
- Opening the Side Panel for the first time downloads `silero_vad.onnx.gz` (~1.9 MB) and `tinypar.tpar.gz` (~0.7 MB); clicking **Start** downloads the selected language pack. All three are cached in IndexedDB.
- English (`en`) is included in `en-ru-uk.tzf` (not `en-es-it-pt.tzf`).

## Privacy

- All audio capture, speaker separation, speech recognition, and transcript storage stay local in your browser.
- The extension only makes network requests to Hugging Face (`huggingface.co` / `*.hf.co`) to download static model weights and caches them in IndexedDB.
- No tab audio, transcripts, or participant names are sent anywhere; Meet speaker labels use anonymous WebRTC CSRC IDs only.

## Credits & License

- Licensed under the [Apache License 2.0](LICENSE).
- Uses models from [TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR) and bundled WebAssembly runtime binaries (`vendor/tinyasr.wasm`, `vendor/tinyasr-relaxed.wasm`) from [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr).
