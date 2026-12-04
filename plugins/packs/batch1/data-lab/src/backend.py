"""Independent data core. The release-reviewed host_adapter.py receives actual host grants; standalone roots are not host authorization."""
from __future__ import annotations
import csv
import hashlib
import importlib
import io
import json
import math
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import tempfile
import threading
import time
import zipfile
import xml.etree.ElementTree as ET


class LabError(Exception):
    pass


def dependency(name):
    try:
        return importlib.import_module(name)
    except ImportError as exc:
        raise LabError(f"DEPENDENCY_MISSING: {name}; install the reviewed requirements lock in a separate environment") from exc


def checked_path(root, relative, *, output=False):
    if not isinstance(relative, str) or not relative or '\\' in relative or ':' in relative or '\x00' in relative:
        raise LabError('PATH_DENIED: use a relative portable path')
    parts = Path(relative).parts
    if Path(relative).is_absolute() or PureWindowsPath(relative).is_absolute() or any(p in ('..', '.') or p.endswith((' ', '.')) for p in parts):
        raise LabError('PATH_DENIED: path traversal')
    current = root
    for part in parts:
        if re.match(r'^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)', part, re.I):
            raise LabError('PATH_DENIED: Windows reserved name')
        current = current / part
        if current.is_symlink():
            raise LabError('PATH_DENIED: links are not allowed')
    if not current.resolve().is_relative_to(root):
        raise LabError('PATH_DENIED: outside root')
    if current.exists():
        if not current.is_file() or current.stat().st_nlink != 1:
            raise LabError('PATH_DENIED: expected an unlinked regular file')
        if output:
            raise LabError('CONFLICT: original files are never overwritten')
    elif not output:
        raise LabError('NOT_FOUND: dataset is missing')
    return current


def quote_identifier(name):
    return '"' + name.replace('"', '""') + '"'


def safe_value(value):
    if value is None or isinstance(value, (bool, str, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (list, tuple)):
        return [safe_value(x) for x in value]
    if isinstance(value, dict):
        return {str(k): safe_value(v) for k, v in value.items()}
    return str(value)


class DataLab:
    """Import through fixed library calls, then seal external access before user SQL."""
    def __init__(self, root):
        raw = Path(root)
        if raw.is_symlink() or not raw.is_dir():
            raise LabError('PATH_DENIED: root must be an explicit real directory')
        self.root = raw.resolve()
        self.duckdb = dependency('duckdb')
        self.conn = self.duckdb.connect(':memory:', config={
            'autoinstall_known_extensions': False, 'autoload_known_extensions': False,
            'allow_unsigned_extensions': False, 'python_enable_replacements': False,
            'memory_limit': '128MB', 'threads': 2, 'max_temp_directory_size': '0B',
        })
        self.scratch = Path(tempfile.mkdtemp(prefix='.data-lab-', dir=self.root))
        self.sealed = False
        self.closed = False
        self.sources = {}

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        if not self.closed:
            self.conn.close()
            shutil.rmtree(self.scratch)
            self.closed = True

    @staticmethod
    def cancelled(cancel):
        if cancel is not None and cancel.is_set():
            raise LabError('CANCELLED')

    def load(self, name, relative, *, cancel=None):
        self.cancelled(cancel)
        if self.closed or self.sealed:
            raise LabError('STATE: load datasets before querying; use a new session for more datasets')
        if not isinstance(name, str) or not re.fullmatch(r'[a-z][a-z0-9_]{0,39}', name) or name in self.sources:
            raise LabError('TABLE_DENIED: invalid or repeated table name')
        path = checked_path(self.root, relative)
        if path.stat().st_size > 16 * 1024 * 1024:
            raise LabError('INPUT_LIMIT: 16 MiB per dataset')
        raw = path.read_bytes()
        suffix = path.suffix.lower()
        readers = {'.csv': 'read_csv_auto(?, header=true)', '.tsv': "read_csv_auto(?, header=true, delim='\\t')", '.json': 'read_json_auto(?)', '.parquet': 'read_parquet(?)'}
        if suffix not in (*readers, '.xlsx'):
            raise LabError('FORMAT_UNSUPPORTED: csv/tsv/json/parquet/xlsx only')
        snapshot = self.scratch / (name + suffix)
        table = quote_identifier(name)
        try:
            if suffix == '.xlsx':
                snapshot = snapshot.with_suffix('.csv')
                self._xlsx_to_csv(raw, snapshot, cancel)
                suffix = '.csv'
            else:
                snapshot.write_bytes(raw)
            self.cancelled(cancel)

            def import_snapshot():
                self.conn.execute(f'CREATE TABLE {table} AS SELECT * FROM {readers[suffix]} LIMIT 200001', [str(snapshot)])
                count = self.conn.execute(f'SELECT count(*) FROM {table}').fetchone()[0]
                columns = len(self.conn.execute(f'DESCRIBE {table}').fetchall())
                return count, columns

            count, columns = self._interruptible(import_snapshot, cancel=cancel)
            if count > 200000 or columns > 256:
                self.conn.execute(f'DROP TABLE {table}')
                raise LabError('INPUT_LIMIT: 200000 rows / 256 columns')
            self.cancelled(cancel)
            self.sources[name] = {'path': relative, 'sha256': hashlib.sha256(raw).hexdigest(), 'bytes': len(raw), 'rows': count}
            return dict(self.sources[name])
        except Exception:
            if name not in self.sources:
                self.conn.execute(f'DROP TABLE IF EXISTS {table}')
            raise
        finally:
            snapshot.unlink(missing_ok=True)

    def _xlsx_to_csv(self, raw, destination, cancel):
        class NoDTD(ET.TreeBuilder):
            def doctype(self, *_):
                raise LabError('XML_DTD_DENIED')
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            if len(archive.infolist()) > 3000 or sum(x.file_size for x in archive.infolist()) > 64 * 1024 * 1024:
                raise LabError('INPUT_LIMIT: XLSX expansion')
            for item in archive.infolist():
                self.cancelled(cancel)
                if 'vbaproject' in item.filename.lower():
                    raise LabError('MACRO_DENIED')
                if item.filename.lower().endswith(('.xml', '.rels')):
                    tree = ET.fromstring(archive.read(item), parser=ET.XMLParser(target=NoDTD()))
                    for node in tree.iter():
                        attrs = {key.rsplit('}', 1)[-1].lower(): value for key, value in node.attrib.items()}
                        if attrs.get('targetmode', '').lower() == 'external':
                            raise LabError('EXTERNAL_LINK_DENIED')
                        if re.search(r'vba|activex|oleobject', attrs.get('contenttype', '') + ' ' + attrs.get('type', ''), re.I):
                            raise LabError('MACRO_DENIED')
        library = dependency('openpyxl')
        book = library.load_workbook(io.BytesIO(raw), read_only=True, data_only=True, keep_links=False)
        try:
            sheet = book.worksheets[0]
            if sheet.max_row > 200001 or sheet.max_column > 256 or sheet.max_row * sheet.max_column > 2_000_000:
                raise LabError('INPUT_LIMIT: XLSX shape')
            with destination.open('w', encoding='utf-8', newline='') as stream:
                writer = csv.writer(stream)
                for index, row in enumerate(sheet.iter_rows(values_only=True)):
                    if index % 256 == 0:
                        self.cancelled(cancel)
                    writer.writerow(row)
        finally:
            book.close()

    def _interruptible(self, work, *, cancel=None, timeout=None):
        """Run a DuckDB operation while forwarding cancellation and optional timeout."""
        done = threading.Event()
        interrupted = []
        deadline = time.monotonic() + timeout if timeout is not None else None

        def watch():
            while not done.wait(0.01):
                if cancel is not None and cancel.is_set():
                    interrupted.append('CANCELLED')
                    self.conn.interrupt()
                    return
                if deadline is not None and time.monotonic() >= deadline:
                    interrupted.append('TIMEOUT')
                    self.conn.interrupt()
                    return

        self.cancelled(cancel)
        watcher = threading.Thread(target=watch, daemon=True)
        watcher.start()
        try:
            result = work()
        except self.duckdb.InterruptException as exc:
            raise LabError(interrupted[0] if interrupted else 'INTERRUPTED') from exc
        finally:
            done.set()
            watcher.join()
        if interrupted:
            raise LabError(interrupted[0])
        self.cancelled(cancel)
        return result

    def _seal(self):
        if self.closed:
            raise LabError('CLOSED')
        if not self.sealed:
            self.conn.execute("SET enable_external_access=false")
            self.conn.execute("SET lock_configuration=true")
            self.sealed = True

    def query(self, sql, *, limit=200, timeout=3.0, cancel=None):
        self.cancelled(cancel)
        if (not isinstance(sql, str) or len(sql) > 16000 or isinstance(limit, bool) or not isinstance(limit, int)
                or not 1 <= limit <= 1000 or isinstance(timeout, bool) or not isinstance(timeout, (int, float))
                or not math.isfinite(timeout) or not 0 < timeout <= 30):
            raise LabError('QUERY_LIMIT')
        self._seal()
        statements = self.conn.extract_statements(sql)
        if len(statements) != 1 or statements[0].type != self.duckdb.StatementType.SELECT:
            raise LabError('READ_ONLY: exactly one SELECT statement is allowed')

        def fetch_result():
            cursor = self.conn.execute(sql)
            columns = [desc[0] for desc in cursor.description]
            if len(columns) != len(set(columns)):
                raise LabError('COLUMN_CONFLICT: alias duplicate output columns')
            rows = cursor.fetchmany(limit + 1)
            return columns, rows

        columns, rows = self._interruptible(fetch_result, cancel=cancel, timeout=timeout)
        result = {'columns': columns, 'rows': [[safe_value(v) for v in row] for row in rows[:limit]], 'truncated': len(rows) > limit,
                  'reproducibility': {'sql': sql, 'duckdb': self.duckdb.__version__, 'sources': dict(self.sources)}}
        if len(json.dumps(result, ensure_ascii=False).encode()) > 512 * 1024:
            raise LabError('RESULT_LIMIT: reduce columns/limit')
        return result

    def diagnose(self, name):
        if name not in self.sources:
            raise LabError('TABLE_DENIED')
        self._seal()
        schema = self.conn.execute('DESCRIBE ' + quote_identifier(name)).fetchall()
        columns = []
        for field, kind, *_ in schema:
            missing = self.query(f'SELECT count(*) FILTER (WHERE {quote_identifier(field)} IS NULL) FROM {quote_identifier(name)}')['rows'][0][0]
            columns.append({'name': field, 'type': kind, 'missing': missing})
        return {'rows': self.sources[name]['rows'], 'dictionary': columns}

    def polars_summary(self, sql):
        polars = dependency('polars')
        result = self.query(sql, limit=1000)
        if result['truncated']:
            raise LabError('RESULT_LIMIT: Polars subset would be incomplete')
        frame = polars.DataFrame(result['rows'], schema=result['columns'], orient='row')
        return {'rows': frame.height, 'nulls': frame.null_count().to_dicts(), 'backend': polars.__version__}

    def export_json(self, result, relative, *, confirmed=False):
        if confirmed is not True:
            raise LabError('CONFIRM_REQUIRED: authorize the output target')
        if self.closed:
            raise LabError('CLOSED')
        path = checked_path(self.root, relative, output=True)
        content = json.dumps(result, ensure_ascii=False, allow_nan=False, indent=2)
        created = False
        try:
            with path.open('x', encoding='utf-8') as stream:
                created = True
                stream.write(content)
        except Exception:
            if created:
                path.unlink(missing_ok=True)
            raise
        return {'path': relative, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}


def render_chart(spec, *, format='svg'):
    """Only inline data with a narrow grammar; no remote datasets, URLs, href or expressions."""
    if not isinstance(spec, dict) or set(spec) - {'$schema','data','mark','encoding','width','height'}:
        raise LabError('CHART_DENIED: use a simple inline specification')
    data, encoding = spec.get('data'), spec.get('encoding')
    if not isinstance(data, dict) or set(data) != {'values'} or not isinstance(data['values'], list) or len(data['values']) > 1000:
        raise LabError('CHART_DENIED: inline values only')
    if spec.get('mark') not in ('bar','line','point') or not isinstance(encoding, dict) or set(encoding) != {'x','y'}:
        raise LabError('CHART_DENIED: mark/encoding')
    for channel in encoding.values():
        if not isinstance(channel, dict) or set(channel) != {'field','type'} or channel['type'] not in ('nominal','quantitative','temporal','ordinal') or not isinstance(channel['field'], str):
            raise LabError('CHART_DENIED: field/type only')
    for key in ('width','height'):
        if key in spec and (type(spec[key]) is not int or not 1 <= spec[key] <= 2000):
            raise LabError('CHART_DENIED: dimensions')
    raw = json.dumps(spec, allow_nan=False)
    if len(raw.encode()) > 256 * 1024 or any(not isinstance(row, dict) or any(v is not None and type(v) not in (str,int,float,bool) for v in row.values()) for row in data['values']):
        raise LabError('CHART_DENIED: finite scalar data only')
    if format not in ('svg','png'):
        raise LabError('FORMAT_UNSUPPORTED')
    library = dependency('vl_convert')
    if format == 'svg':
        return library.vegalite_to_svg(spec, vl_version='6.4')
    return library.vegalite_to_png(spec, vl_version='6.4')
