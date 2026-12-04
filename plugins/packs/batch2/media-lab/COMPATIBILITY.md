# Compatibility matrix

| Component | Declared support | Verified here |
| --- | --- | --- |
| Maoqiu plugin manifest | `hostApi: 1`; Skill only | Matches the inspected SDK v1 shape; no production host import was run |
| Node.js backend | Node >=22 | Node v24.22.1 |
| FFmpeg / ffprobe | System PATH or explicitly configured executable | Installed FFmpeg/ffprobe 8.1.2, GPL enabled, Linux x64; WAV conversion, audio clipping/concatenation, image resizing/cropping/rotation, video frame extraction, unsafe HLS rejection, and in-flight cancellation tested |
| Tesseract OCR | Optional external executable and language data | Not installed; OCR success unverified |
| faster-whisper | Optional isolated Python environment and external model weights | Python 3 available; faster-whisper absent; ASR success unverified |
| Windows | Expected to work with Node and Windows builds of the selected tools | Not tested on Windows |

No GPU path is enabled. The Python bridge selects CPU/int8. Image/video codec support depends on the locally installed FFmpeg build.
