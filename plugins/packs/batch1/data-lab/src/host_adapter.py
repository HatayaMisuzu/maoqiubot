"""Fixed JSON bridge, invoked only by the release-reviewed MaoQiu host adapter."""
import argparse
import json
from pathlib import Path
import re
import shutil
import signal
import sys
import tempfile
import threading

# -I excludes cwd/PYTHONPATH; add only this release-verified adapter directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from backend import DataLab, LabError, checked_path, render_chart


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('--output-root')
    parser.add_argument('operation', choices=['query', 'export'])
    args = parser.parse_args()
    cancel = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: cancel.set())
    signal.signal(signal.SIGINT, lambda *_: cancel.set())
    created = []
    try:
        request = json.loads(sys.stdin.buffer.read(1024 * 1024 + 1))
        root = Path(args.root).resolve(strict=True)
        # DataLab's import scratch is private. Read authorization never writes into the input root.
        with tempfile.TemporaryDirectory(prefix='maoqiu-data-') as temporary:
            stage = Path(temporary)
            for item in request['datasets']:
                DataLab.cancelled(cancel)
                source = checked_path(root, item['path'])
                destination = stage / (item['name'] + source.suffix)
                if not re.fullmatch(r'[a-z][a-z0-9_]{0,39}', item['name']):
                    raise LabError('TABLE_DENIED: invalid dataset name')
                if source.stat().st_size > 16 * 1024 * 1024:
                    raise LabError('INPUT_LIMIT: 16 MiB per dataset')
                shutil.copyfile(source, destination)
            with DataLab(stage) as lab:
                for item in request['datasets']:
                    lab.load(item['name'], item['name'] + Path(item['path']).suffix, cancel=cancel)
                    lab.sources[item['name']]['path'] = item['path']
                result = lab.query(request['sql'], limit=request.get('limit', 200), cancel=cancel)
                if args.operation == 'export':
                    output_root = Path(args.output_root).resolve(strict=True)
                    DataLab.cancelled(cancel)
                    output = checked_path(output_root, request['output'], output=True)
                    with output.open('x', encoding='utf-8') as stream:
                        created.append(output)
                        json.dump(result, stream, ensure_ascii=False, allow_nan=False)
                    if request.get('chart'):
                        if result['truncated']:
                            raise LabError('RESULT_LIMIT: chart requires a complete query result')
                        chart = request['chart']
                        spec = {'data': {'values': [dict(zip(result['columns'], row)) for row in result['rows']]},
                                'mark': chart.get('mark', 'bar'), 'encoding': {
                                    'x': {'field': chart['x'], 'type': chart.get('xType', 'nominal')},
                                    'y': {'field': chart['y'], 'type': 'quantitative'}}}
                        if chart['x'] not in result['columns'] or chart['y'] not in result['columns']:
                            raise LabError('CHART_DENIED: unknown query column')
                        image = checked_path(output_root, chart['output'], output=True)
                        format = image.suffix[1:]
                        content = render_chart(spec, format=format)
                        DataLab.cancelled(cancel)
                        with image.open('xb') as stream:
                            created.append(image)
                            stream.write(content.encode('utf-8') if isinstance(content, str) else content)
        print(json.dumps({'ok': True, 'result': result}, ensure_ascii=False, allow_nan=False))
        return 0
    except Exception as error:
        for path in created:
            path.unlink(missing_ok=True)
        code = str(error).split(':', 1)[0]
        if not re.fullmatch(r'[A-Z_]{2,60}', code):
            code = 'INVALID_INPUT'
        print(json.dumps({'ok': False, 'error': {'code': code, 'message': str(error)[:500]}}))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
