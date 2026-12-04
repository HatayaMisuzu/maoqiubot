"""Narrow batch bridge. The host binds preview handles to caller, package and root."""
import argparse
from pathlib import Path
import json
import re
import signal
import sys
import threading
# -I excludes cwd/PYTHONPATH; add only this release-verified adapter directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from file_workbench import FileWorkbench, WorkbenchError


PROTECTED = re.compile(r'^(?:\.git|\.env(?:\..*)?|\.ssh|\.codex|\.dsh.*|node_modules|.*(?:secret|credential|token|auth|api[-_]?key|password|私钥|密钥).*|chat-model-keys\.json|project\.json)$', re.I)


class HostFileWorkbench(FileWorkbench):
    def _path(self, relative, **kwargs):
        if isinstance(relative, str) and any(PROTECTED.fullmatch(part) for part in relative.split('/')):
            raise WorkbenchError('PATH_DENIED', 'Protected credential or application path is not readable')
        return super()._path(relative, **kwargs)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('operation', choices=['manifest', 'preview', 'apply'])
    args = parser.parse_args()
    cancel = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: cancel.set())
    signal.signal(signal.SIGINT, lambda *_: cancel.set())
    try:
        request = json.loads(sys.stdin.buffer.read(1024 * 1024 + 1))
        with HostFileWorkbench(args.root, read_only=args.operation == 'manifest') as worker:
            if args.operation == 'manifest':
                result = {'files': worker.manifest(request.get('path'), signal=cancel), 'duplicates': worker.duplicates(request.get('path'), signal=cancel)}
            else:
                operations = request['operations']
                preview = worker.preview(operations, signal=cancel)
                snapshots = {op['source']: worker.hash(op['source'], signal=cancel) for op in operations}
                if request.get('expected') is not None and request['expected'] != snapshots:
                    raise WorkbenchError('STALE_SOURCE', 'Sources changed after preview; request a new plan')
                result = {'preview': preview, 'snapshots': snapshots}
                if args.operation == 'apply':
                    result['execution'] = worker.execute_plan(preview['planId'], confirmed=True, signal=cancel)
            print(json.dumps({'ok': True, 'result': result}, ensure_ascii=False))
        return 0
    except Exception as error:
        print(json.dumps({'ok': False, 'error': {'code': getattr(error, 'code', 'INVALID_INPUT'), 'message': str(error)[:500]},
                          'receipts': getattr(error, 'receipts', [])}))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
