# Dependency lock and review

The Node package has no npm runtime or development dependencies. `package-lock.json` records this empty dependency graph. It requires Node.js 22 or newer; tested in this workspace with Node v24.22.1.

`runtime-lock.json` records the exact observed system executable versions and SHA-256 digests used for the real tests. These Linux binaries are not bundled; this is a test provenance record, not an installer or a promise to reproduce an operator's system build on another OS.

Optional system dependencies are deliberately not vendored or auto-installed:

| Component | Selection | Use | Included |
| --- | --- | --- | --- |
| FFmpeg / ffprobe | System installation; observed 8.1.2 with `--enable-gpl` in this test environment | Media metadata and transforms | No |
| Tesseract | System installation plus language data | OCR | No |
| faster-whisper | Owner-managed Python environment; choose a compatible release and lock it there | Local ASR | Only the small adapter source; no Python package or model |

FFmpeg is maintained upstream at <https://github.com/FFmpeg/FFmpeg>. Its license depends on build options: LGPL builds and GPL-enabled builds have different obligations. The actual system build enables GPL and was inspected using `ffmpeg -version`; this package ships no FFmpeg binary. A distributor must review the exact build's license and corresponding source obligations. On 2026-12-04 the public GitHub API reported the FFmpeg mirror unarchived, pushed at 2026-12-04T05:53:22Z, and no published repository advisories. A missing advisory is not a vulnerability scan or a clean bill of health. FFmpeg publishes releases outside GitHub; its GitHub latest-release endpoint returned 404.

Tesseract is Apache-2.0 upstream; faster-whisper is MIT upstream and depends on CTranslate2 and model weights whose terms must be checked for the selected release/model. GitHub API requests for current Tesseract/faster-whisper metadata returned HTTP 403 (rate limit); they were not retried. Their current maintenance, latest release, and advisories remain unverified. No optional dependency was installed for this task and no binary vulnerability scan was run. External executable versions must be pinned in the operator's deployment; the empty npm lock does not pin system tools. Windows execution and model terms remain deployment prerequisites.
