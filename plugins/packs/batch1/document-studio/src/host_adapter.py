"""Read and write grants remain separate; no caller-selected Python or shell entry."""
import argparse
from pathlib import Path
import json
import signal
import sys
import threading
# -I excludes cwd/PYTHONPATH; add only this release-verified adapter directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from document_studio import Scope, OPERATIONS, DocumentError, verify


class GrantedScope(Scope):
    def __init__(self, read_root, write_root):
        super().__init__(write_root or read_root, write=bool(write_root))
        self.reader = Scope(read_root) if read_root else None

    def read(self, relative, *, cancel=None):
        if self.reader is None:
            raise DocumentError('READ_DENIED', 'A separate read grant is required')
        return self.reader.read(relative, cancel=cancel)

    def path(self, relative, *, output=False):
        if output:
            return super().path(relative, output=True)
        if self.reader is None:
            raise DocumentError('READ_DENIED', 'A separate read grant is required')
        return self.reader.path(relative)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--read-root')
    parser.add_argument('--write-root')
    parser.add_argument('operation', choices=sorted(OPERATIONS))
    args = parser.parse_args()
    cancel = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: cancel.set())
    signal.signal(signal.SIGINT, lambda *_: cancel.set())
    try:
        request = json.loads(sys.stdin.buffer.read(1024 * 1024 + 1))
        result = OPERATIONS[args.operation](GrantedScope(args.read_root, args.write_root), **request, cancel=cancel)
        outputs = request.get('outputs', []) + ([request['output']] if 'output' in request else [])
        checks = [verify(Scope(args.write_root), output, cancel=cancel) for output in outputs if output.endswith(('.pdf', '.docx', '.xlsx', '.pptx'))]
        print(json.dumps({'ok': True, 'result': result, 'verification': checks}, ensure_ascii=False, allow_nan=False))
        return 0
    except Exception as error:
        print(json.dumps({'ok': False, 'error': {'code': getattr(error, 'code', 'INVALID_INPUT'), 'message': str(error)[:500]}}))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
