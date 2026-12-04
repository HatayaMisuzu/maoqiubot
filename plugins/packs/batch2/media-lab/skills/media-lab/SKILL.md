---
name: media-lab
description: Process user-authorized image, audio, and video files through an available, explicitly configured media backend. Use for metadata, resizing, format conversion, frame extraction, OCR, or transcription. Do not claim processing occurred unless a tool returns an output file or transcript.
---

# Media Lab

Use the media backend only with a file the user selected and an output directory the host authorized. Preserve the input. Confirm before replacing any file or sending media to an external service.

The package backend provides FFmpeg and ffprobe operations. Tesseract OCR and faster-whisper are optional system dependencies; neither is bundled. A transcription result is approximate and should be checked against the audio. Faster-whisper downloads model weights when the owner explicitly starts transcription.

If the host does not expose an authorized media backend, explain that the package is not connected. Do not invent command results, access arbitrary paths, or use cameras, microphones, screen capture, or unrelated local services.

For conversion, report the input and output format and link the produced file through the host's normal attachment flow. Never overwrite the original.
