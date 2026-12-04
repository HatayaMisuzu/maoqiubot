# Media Lab (`media-lab`)

Media Lab separates the installable Skill from a standalone backend. The Skill is importable by the host SDK v1. The backend can be run by a separately authorized orchestrator against explicitly selected input and output roots.

## Delivery status

- **A — SDK v1 usable subset:** none. The current `ToolContext` has no authorized binary file handles, long-running job control, or host process service, so the package does not register a processing tool.
- **B — installable configuration/Skill:** the `media-lab` Skill is included in `plugin.json`. It guides use of an already available authorized backend and does not claim that one is connected.
- **C — independently testable backend:** `src/backend.mjs` wraps system FFmpeg/ffprobe, optional Tesseract, and an optional faster-whisper bridge. The caller must provide selected roots; the backend rejects traversal and symlinks that resolve outside them, refuses overwrite, passes argument arrays without a shell, and accepts cancellation signals.

The backend is not connected to Maoqiu and must not be represented as a production host tool. No model weights, Python environment, FFmpeg, Tesseract, or native image libraries are included in the ZIP.

## Supported operations

`probe`, `transcode` (WAV, FLAC, MP3, MP4, WebM, PNG, JPG, WebP), `resizeImage`, `cropImage`, `rotateImage`, `clip`, `concatAudio`, `extractFrame`, `ocr`, and `transcribe`. Input roots and output roots must already exist. Output files must not exist. The transcode formats map to fixed codecs; the API does not accept arbitrary FFmpeg flags or filter expressions.

- `cropImage(input, output, { x, y, width, height })` checks the real source dimensions and rejects any region extending outside the image. Pixel offsets and dimensions are bounded integers; output is PNG, JPG, or WebP.
- `rotateImage(input, output, { degrees })` accepts only 90, 180, or 270 degrees clockwise. It processes the first image frame and writes PNG, JPG, or WebP.
- `clip(input, output, { startSeconds, durationSeconds, format })` uses an explicit nonnegative start and positive duration, each capped at one week, and fixed WAV/FLAC/MP3/MP4/WebM output codecs. It transcodes the selected interval; it does not offer stream-copy flags or arbitrary filters.
- `concatAudio(inputs, output, { format })` joins 1–16 explicit authorized media inputs with audio tracks in the supplied order. It builds a fixed audio filter graph, normalizes to 48 kHz stereo, and writes WAV, FLAC, or MP3. It never uses the concat playlist demuxer.

Inputs are restricted to self-contained WAV, FLAC, MP3, AAC, Ogg, MP4/M4A/MOV, Matroska/WebM, PNG, JPEG, WebP, TIFF, BMP, and GIF files. The backend fixes the demuxer from the selected input extension, enables only FFmpeg's `file` input protocol, and disables external MOV data references. HLS, DASH, concat scripts, streaming URLs, devices, and playlist/manifest inputs are rejected. Renaming a playlist to an allowed extension does not enable automatic format detection. ASR first normalizes the authorized input to a temporary WAV through that same restricted FFmpeg path. OCR similarly normalizes the first image frame to PNG so Tesseract cannot interpret user content as a list of other file paths. Both remove their temporary files after the attempt and require FFmpeg in addition to the selected optional engine.

The OCR and ASR adapters require the caller to install system dependencies. faster-whisper is CPU-only in the included helper; an explicitly invoked transcription may download model weights. Construct the backend with an existing `cacheRoot` and pass an existing cache directory inside it to `transcribe`, so model downloads stay in an explicitly scoped location; symlink escapes are rejected. This workbench has not tested OCR or ASR because those dependencies and model weights are absent.

## Test

Version `0.1.1` waits for the native process to close before returning from cancellation or cleaning temporary files. It defaults to `python` on Windows and `python3` elsewhere. The `python` option still accepts an explicitly selected interpreter.

From this directory:

```sh
npm test
```

The tests create WAV, PNG, and MP4 inputs with the installed FFmpeg; probe and convert audio; resize, crop, and rotate images with pixel-level checks; extract a video frame; check clipped and concatenated audio duration and tone order; reject a real HLS playlist pointing to an existing media segment outside the selected input root; and check path and overwrite rejection. Cancellation is tested both before execution and while a real FFmpeg conversion is running after opening its output. They skip FFmpeg integration tests when FFmpeg or ffprobe is unavailable. They do not simulate OCR/ASR success.

The caller owns operation lifetime and result publication. FFmpeg errors or cancellation can leave an incomplete newly created output file; the adapter preserves it rather than risk deleting a path another process has replaced. Treat an output as usable only after the method resolves successfully. Use a dedicated output workspace per job, remove failed outputs there, and publish validated files through a future host attachment bridge. SDK v1 has no such bridge or persistent process/job manager.

## Host compatibility

| Host feature | Status |
| --- | --- |
| SDK `hostApi: 1` Skill import | Supported |
| Tool registration for media files | Not exposed; host lacks file handles and process lifecycle APIs |
| Attachment output registration | Not available in SDK v1 |
| Windows | Node adapter uses argument arrays and Windows builds of the selected tools; Windows execution not tested |

See [DEPENDENCIES.md](DEPENDENCIES.md), [COMPATIBILITY.md](COMPATIBILITY.md), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
