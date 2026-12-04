"""Optional faster-whisper bridge. Model weights are fetched only when explicitly invoked."""

import argparse
import json
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', required=True)
    parser.add_argument('--model', required=True, choices=['tiny', 'base', 'small', 'medium', 'large-v3'])
    parser.add_argument('--language', required=True)
    parser.add_argument('--cache-dir', required=True)
    args = parser.parse_args()
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        print('DEPENDENCY_MISSING: install faster-whisper in the selected Python environment.', file=sys.stderr)
        return 69
    model = WhisperModel(args.model, download_root=args.cache_dir, device='cpu', compute_type='int8')
    language = None if args.language == 'auto' else args.language
    segments, info = model.transcribe(args.input, language=language, vad_filter=True)
    text = ''.join(segment.text for segment in segments).strip()
    print(json.dumps({'text': text, 'language': info.language}, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
