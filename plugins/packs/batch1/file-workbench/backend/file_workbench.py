"""Independent local core. host_adapter.py is invoked through actual scoped host authorization; standalone roots alone are not SDK grants.

The root must be controlled by the caller (no hostile concurrent OS writers).
Python APIs cannot provide a portable handle-relative Windows security sandbox.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import ntpath
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import struct
import sys
import threading
import time
import zipfile


class WorkbenchError(Exception):
    def __init__(self, code, message, receipts=None):
        super().__init__(f"{code}: {message}")
        self.code, self.receipts = code, receipts or []


def check_cancel(signal):
    if signal is not None and signal.is_set():
        raise WorkbenchError('CANCELLED', 'operation cancelled')


def safe_relative(value):
    if not isinstance(value, str) or not value or len(value) > 220:
        raise WorkbenchError('PATH_DENIED', 'nonempty relative path required')
    if '\\' in value or ntpath.isabs(value) or value.startswith('/'):
        raise WorkbenchError('PATH_DENIED', 'absolute, UNC and backslash paths denied')
    parts = value.split('/')
    if any(not p or p in ('.', '..') or re.search(r'[<>:"|?*\x00-\x1f]', p) or p[-1] in '. ' or re.match(r'^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)', p, re.I) for p in parts):
        raise WorkbenchError('PATH_DENIED', 'unsafe path component')
    if any(p.casefold().startswith('.file-workbench-') for p in parts):
        raise WorkbenchError('PATH_DENIED', 'backend private namespace')
    return parts


def linked(path):
    if path.is_symlink() or (hasattr(path, 'is_junction') and path.is_junction()):
        return True
    try:
        attributes = getattr(path.lstat(), 'st_file_attributes', 0)
        return bool(attributes & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0))
    except FileNotFoundError:
        return False


class FileWorkbench:
    """Local explicit-root adapter with bounded data and non-overwriting writes.

    close() invalidates handles/plans; recovery files deliberately survive close.
    Whole batches are not transactions. Failures expose completed receipts.
    """
    def __init__(self, root, *, read_only=False, max_file_bytes=32*1024*1024,
                 max_total_bytes=64*1024*1024, max_entries=1000, max_ratio=200):
        if sys.version_info < (3,12):
            raise WorkbenchError("DEPENDENCY_UNSUPPORTED", "Python >=3.12 required")
        path = Path(root)
        if not path.is_absolute():
            raise WorkbenchError('ROOT_DENIED', 'root must be absolute')
        for part in [*reversed(path.parents), path]:
            if linked(part):
                raise WorkbenchError('ROOT_DENIED', 'linked root denied')
        if not path.is_dir():
            raise WorkbenchError('ROOT_DENIED', 'existing directory required')
        if min(max_file_bytes, max_total_bytes, max_entries, max_ratio) <= 0:
            raise WorkbenchError('LIMIT_INVALID', 'positive limits required')
        self.root = path.resolve()
        self.read_only = read_only
        self.max_file_bytes, self.max_total_bytes = max_file_bytes, max_total_bytes
        self.max_entries, self.max_ratio = max_entries, max_ratio
        self._plans, self._closed, self._lock = {}, False, threading.RLock()

    def _open(self, write=False):
        if self._closed:
            raise WorkbenchError('CLOSED', 'backend closed')
        if write and self.read_only:
            raise WorkbenchError('WRITE_DENIED', 'read-only grant')
        if linked(self.root) or not self.root.is_dir():
            raise WorkbenchError('ROOT_DENIED', 'root changed')

    def _path(self, rel, *, new=False):
        self._open()
        parts = safe_relative(rel)
        target = self.root
        for n, part in enumerate(parts):
            target = target / part
            if target.exists() or target.is_symlink():
                if linked(target):
                    raise WorkbenchError('PATH_DENIED', 'links and junctions denied')
                if n < len(parts)-1 and not target.is_dir():
                    raise WorkbenchError('PATH_DENIED', 'parent is not a directory')
            elif n < len(parts)-1 or not new:
                raise WorkbenchError('NOT_FOUND', 'path or parent does not exist')
        return target

    def _bytes(self, rel, signal=None):
        check_cancel(signal)
        path = self._path(rel)
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise WorkbenchError('TYPE_DENIED', 'single-link regular files only')
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NONBLOCK', 0)
        fd = os.open(path, flags)
        with os.fdopen(fd, 'rb') as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise WorkbenchError('TYPE_DENIED', 'regular files only')
            if info.st_size > self.max_file_bytes:
                raise WorkbenchError('LIMIT_EXCEEDED', 'file too large')
            chunks, size = [], 0
            while True:
                check_cancel(signal)
                data = file.read(min(65536, self.max_file_bytes+1-size))
                if not data:
                    break
                chunks.append(data)
                size += len(data)
                if size > self.max_file_bytes:
                    raise WorkbenchError('LIMIT_EXCEEDED', 'file grew beyond limit')
            if self._identity(info) != self._identity(os.fstat(file.fileno())):
                raise WorkbenchError('STALE_SOURCE', 'file changed while reading')
        return b''.join(chunks), info

    @staticmethod
    def _identity(info):
        # Some supported filesystem layers refresh ctime when reads update atime.
        # Content hash, inode, size and mtime detect ordinary source changes without
        # turning a read-only access into a false stale-source result.
        return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)

    def _snapshot(self, rel, signal=None):
        data, info = self._bytes(rel, signal)
        return {'path':rel, 'size':len(data), 'sha256':hashlib.sha256(data).hexdigest(),
                'identity':self._identity(info)}

    def metadata(self, rel):
        with self._lock:
            info = self._path(rel).lstat()
            if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
                raise WorkbenchError('TYPE_DENIED', 'regular files/directories only')
            return {'path':rel,'kind':'directory' if stat.S_ISDIR(info.st_mode) else 'file',
                    'size':info.st_size,'modifiedNs':info.st_mtime_ns}

    def manifest(self, prefix=None, signal=None):
        with self._lock:
            self._open()
            start = self.root if prefix is None else self._path(prefix)
            if not start.is_dir():
                raise WorkbenchError('TYPE_DENIED', 'directory required')
            result, total = [], 0
            for directory, dirs, files in os.walk(start, followlinks=False):
                check_cancel(signal)
                dirs[:] = sorted(d for d in dirs if not d.casefold().startswith('.file-workbench-'))
                for name in dirs + sorted(files):
                    path = Path(directory)/name
                    rel = path.relative_to(self.root).as_posix()
                    self._path(rel)  # reject links, including directory symlinks/junctions
                    if path.is_dir():
                        continue
                    snap = self._snapshot(rel, signal)
                    total += snap['size']
                    if len(result) >= self.max_entries or total > self.max_total_bytes:
                        raise WorkbenchError('LIMIT_EXCEEDED', 'manifest scan limit')
                    result.append({k:v for k,v in snap.items() if k != 'identity'})
            return sorted(result, key=lambda r:r['path'])

    def tree(self, prefix=None, signal=None):
        with self._lock:
            self._open()
            start = self.root if prefix is None else self._path(prefix)
            if not start.is_dir():
                raise WorkbenchError('TYPE_DENIED','directory required')
            result=[]
            for directory,dirs,files in os.walk(start,followlinks=False):
                check_cancel(signal)
                dirs[:] = sorted(d for d in dirs if not d.casefold().startswith('.file-workbench-'))
                for name in dirs+sorted(files):
                    check_cancel(signal)
                    rel=(Path(directory)/name).relative_to(self.root).as_posix()
                    result.append(self.metadata(rel))
                    if len(result)>self.max_entries:
                        raise WorkbenchError('LIMIT_EXCEEDED','tree entry limit')
            return sorted(result,key=lambda row:row['path'])

    def hash(self, rel, signal=None):
        with self._lock:
            snap = self._snapshot(rel, signal)
            return {k:v for k,v in snap.items() if k != 'identity'}

    def compare(self, left, right, signal=None):
        a, b = self.hash(left, signal), self.hash(right, signal)
        return {'equal':a['size']==b['size'] and a['sha256']==b['sha256'], 'left':a, 'right':b}

    def duplicates(self, prefix=None, signal=None):
        groups = {}
        for row in self.manifest(prefix, signal):
            groups.setdefault((row['size'],row['sha256']), []).append(row['path'])
        return [{'size':key[0],'sha256':key[1],'paths':paths} for key,paths in groups.items() if len(paths)>1]

    def preview(self, operations, signal=None):
        with self._lock:
            self._open(write=True)
            if not isinstance(operations,list) or not 1 <= len(operations) <= 100:
                raise WorkbenchError('PLAN_INVALID', '1..100 operations required')
            self._plans = {key:value for key,value in self._plans.items() if value['expires'] > time.monotonic()}
            if len(self._plans) >= 100:
                raise WorkbenchError('LIMIT_EXCEEDED','too many pending plans')
            rows, targets, sources, total = [], set(), set(), 0
            for op in operations:
                check_cancel(signal)
                if not isinstance(op,dict) or set(op) != {'op','source','target'} or op['op'] not in ('copy','move','rename'):
                    raise WorkbenchError('PLAN_INVALID', 'copy/move/rename with source and target only')
                source, target = op['source'], op['target']
                snap = self._snapshot(source, signal)
                destination = self._path(target, new=True)
                if destination.exists() or target.casefold() in targets or source.casefold() in sources:
                    raise WorkbenchError('CONFLICT', 'existing target or duplicate operation')
                targets.add(target.casefold()); sources.add(source.casefold())
                total += snap['size']
                if total > self.max_total_bytes:
                    raise WorkbenchError('LIMIT_EXCEEDED', 'batch data limit')
                rows.append({'op':op['op'],'source':source,'target':target,'snapshot':snap})
            if sources & targets:
                raise WorkbenchError('CONFLICT', 'chained/cyclic operations require separate previews')
            token = secrets.token_hex(16)
            self._plans[token] = {'expires':time.monotonic()+300,'rows':rows}
            return {'planId':token,'expiresInSeconds':300,'operations':[{k:v for k,v in r.items() if k!='snapshot'} for r in rows], 'bytes':total,'requiresConfirmation':True}

    def _write_new(self, rel, data, signal=None):
        check_cancel(signal)
        target = self._path(rel,new=True)
        created = False
        try:
            with target.open('xb') as file:
                created = True
                for offset in range(0,len(data),65536):
                    check_cancel(signal)
                    file.write(data[offset:offset+65536])
                file.flush(); os.fsync(file.fileno())
            return target
        except Exception:
            if created:
                target.unlink(missing_ok=True)
            raise

    def execute_plan(self, plan_id, *, confirmed=False, signal=None):
        with self._lock:
            self._open(write=True)
            if confirmed is not True:
                raise WorkbenchError('CONFIRMATION_REQUIRED', 'approve the exact preview handle')
            plan = self._plans.pop(plan_id,None)
            if not plan or time.monotonic() > plan['expires']:
                raise WorkbenchError('PLAN_EXPIRED', 'unknown, used or expired plan')
            for row in plan['rows']:
                check_cancel(signal)
                if self._snapshot(row['source'],signal) != row['snapshot']:
                    raise WorkbenchError('STALE_SOURCE', 'source changed since preview')
                if self._path(row['target'],new=True).exists():
                    raise WorkbenchError('CONFLICT', 'target appeared after preview')
            receipts = []
            try:
                for row in plan['rows']:
                    check_cancel(signal)
                    data, info = self._bytes(row['source'],signal)
                    if hashlib.sha256(data).hexdigest() != row['snapshot']['sha256'] or self._identity(info) != row['snapshot']['identity']:
                        raise WorkbenchError('STALE_SOURCE', 'source changed during batch')
                    self._write_new(row['target'],data,signal)
                    receipt = {'op':row['op'],'source':row['source'],'target':row['target'],'sha256':row['snapshot']['sha256'],'copied':True,'sourceRemoved':False}
                    receipts.append(receipt)
                    if row['op'] != 'copy':
                        current = self._path(row['source'])
                        if self._identity(current.lstat()) != self._identity(info):
                            raise WorkbenchError('STALE_SOURCE','source changed; target retained and source not removed')
                        current.unlink()
                        receipt['sourceRemoved'] = True
                return {'completed':True,'receipts':receipts}
            except Exception as error:
                raise WorkbenchError('BATCH_FAILED', f'{error}; completed receipts retained',receipts) from error

    def archive(self, paths, target, *, confirmed=False, signal=None):
        with self._lock:
            self._open(write=True)
            if confirmed is not True:
                raise WorkbenchError('CONFIRMATION_REQUIRED','archive output write requires confirmation')
            if not isinstance(paths,list) or not 1 <= len(paths) <= self.max_entries:
                raise WorkbenchError('LIMIT_EXCEEDED','archive entry count')
            if len(set(p.casefold() for p in paths)) != len(paths):
                raise WorkbenchError('CONFLICT','duplicate archive path')
            snapshots, total = [],0
            for rel in paths:
                snap = self._snapshot(rel,signal)
                total += snap['size']
                if total > self.max_total_bytes:
                    raise WorkbenchError('LIMIT_EXCEEDED','archive input total')
                snapshots.append(snap)
            destination = self._path(target,new=True)
            created = False
            try:
                with destination.open('xb') as output:
                    created = True
                    with zipfile.ZipFile(output,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as archive:
                        for snap in snapshots:
                            check_cancel(signal)
                            data,info = self._bytes(snap['path'],signal)
                            if self._identity(info)!=snap['identity'] or hashlib.sha256(data).hexdigest()!=snap['sha256']:
                                raise WorkbenchError('STALE_SOURCE','archive source changed')
                            archive.writestr(snap['path'],data)
                return self.hash(target,signal)
            except Exception:
                if created:
                    destination.unlink(missing_ok=True)
                raise

    def extract(self, archive_path, destination, *, confirmed=False, signal=None):
        with self._lock:
            self._open(write=True)
            if confirmed is not True:
                raise WorkbenchError('CONFIRMATION_REQUIRED','extraction requires confirmation')
            check_cancel(signal)
            data, _ = self._bytes(archive_path,signal)
            # Inspect the standard EOCD before ZipFile allocates its central-entry list.
            # Small bounded archives do not need ZIP64, multipart or executable prefixes.
            end = data.rfind(b'PK\x05\x06', max(0,len(data)-65557))
            if end < 0 or len(data)-end < 22:
                raise zipfile.BadZipFile('missing standard ZIP footer')
            _, disk, central_disk, local_count, count, central_size, central_offset, comment = struct.unpack_from('<4s4H2LH',data,end)
            if end+22+comment != len(data) or disk or central_disk or local_count != count or count == 65535 or central_size == 0xffffffff or central_offset == 0xffffffff:
                raise WorkbenchError('ARCHIVE_DENIED','ZIP64, multipart or malformed footer unsupported')
            if count > self.max_entries or central_size > max(1,count)*512:
                raise WorkbenchError('LIMIT_EXCEEDED','archive entry count or central metadata limit')
            if central_offset+central_size != end:
                raise WorkbenchError('ARCHIVE_DENIED','inconsistent central directory or executable prefix')
            import io
            target = self._path(destination,new=True)
            if target.exists():
                raise WorkbenchError('CONFLICT','extraction directory must be new')
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                entries = archive.infolist()
                if len(entries)>self.max_entries:
                    raise WorkbenchError('LIMIT_EXCEEDED','archive entry count')
                total, names, file_names = 0,set(),set()
                for info in entries:
                    check_cancel(signal)
                    name = info.filename[:-1] if info.is_dir() else info.filename
                    safe_relative(name)
                    normalized = name.casefold()
                    if normalized in names:
                        raise WorkbenchError('ARCHIVE_DENIED','case-insensitive duplicate entry')
                    names.add(normalized)
                    mode = info.external_attr >> 16
                    kind = stat.S_IFMT(mode)
                    if info.flag_bits & 1 or info.compress_type not in (zipfile.ZIP_STORED,zipfile.ZIP_DEFLATED) or kind not in (0,stat.S_IFREG,stat.S_IFDIR):
                        raise WorkbenchError('ARCHIVE_DENIED','encrypted, linked or unsupported entry')
                    if bool(info.is_dir()) != (kind == stat.S_IFDIR) and kind not in (0, stat.S_IFREG):
                        raise WorkbenchError('ARCHIVE_DENIED','entry type mismatch')
                    if info.file_size>self.max_file_bytes or info.file_size>max(1,info.compress_size)*self.max_ratio:
                        raise WorkbenchError('LIMIT_EXCEEDED','archive size or expansion ratio')
                    total += info.file_size
                    if total>self.max_total_bytes:
                        raise WorkbenchError('LIMIT_EXCEEDED','archive expanded total')
                    if not info.is_dir():
                        file_names.add(normalized)
                for name in names:
                    components = name.split('/')
                    if any('/'.join(components[:i]) in file_names for i in range(1,len(components))):
                        raise WorkbenchError('ARCHIVE_DENIED','file/directory prefix conflict')
                target.mkdir()  # exclusive directory creation, never merges existing files
                try:
                    actual = 0
                    for info in entries:
                        check_cancel(signal)
                        name = info.filename[:-1] if info.is_dir() else info.filename
                        out = target.joinpath(*safe_relative(name))
                        out.parent.mkdir(parents=True,exist_ok=True)
                        if info.is_dir():
                            out.mkdir(exist_ok=True)
                            continue
                        with archive.open(info) as source, out.open('xb') as sink:
                            size = 0
                            while True:
                                check_cancel(signal)
                                chunk = source.read(65536)
                                if not chunk:
                                    break
                                size += len(chunk); actual += len(chunk)
                                if size>self.max_file_bytes or actual>self.max_total_bytes or size>info.file_size:
                                    raise WorkbenchError('LIMIT_EXCEEDED','actual expansion beyond limits')
                                sink.write(chunk)
                    return {'directory':destination,'files':len(file_names),'bytes':actual}
                except Exception:
                    shutil.rmtree(target)
                    raise

    def _recovery_base(self, *, create=False):
        base = self.root/'.file-workbench-recovery'
        if linked(base):
            raise WorkbenchError('PATH_DENIED','recovery directory linked')
        if create:
            base.mkdir(exist_ok=True,mode=0o700)
        return base

    def recoverable_delete(self, rel, *, confirmed=False, signal=None):
        with self._lock:
            self._open(write=True)
            if confirmed is not True:
                raise WorkbenchError('CONFIRMATION_REQUIRED','recoverable deletion requires confirmation')
            data, info = self._bytes(rel,signal)
            base = self._recovery_base(create=True)
            token = secrets.token_hex(16)
            folder = base/token
            folder.mkdir(mode=0o700)
            try:
                check_cancel(signal)
                with (folder/'content').open('xb') as file:
                    file.write(data); file.flush(); os.fsync(file.fileno())
                meta={'path':rel,'sha256':hashlib.sha256(data).hexdigest(),'size':len(data)}
                with (folder/'metadata.json').open('x',encoding='utf8') as file:
                    json.dump(meta,file)
                source = self._path(rel)
                if self._identity(source.lstat()) != self._identity(info):
                    raise WorkbenchError('STALE_SOURCE','source changed before deletion')
                check_cancel(signal)
                source.unlink()
                return {'recoveryId':token,**meta,'deleted':True,'recoveryMethod':'private file copy; not OS recycle bin'}
            except Exception:
                shutil.rmtree(folder)
                raise

    def restore(self, recovery_id, *, confirmed=False, signal=None):
        with self._lock:
            self._open(write=True)
            if confirmed is not True:
                raise WorkbenchError('CONFIRMATION_REQUIRED','restoration requires confirmation')
            if not isinstance(recovery_id,str) or not re.fullmatch('[a-f0-9]{32}',recovery_id):
                raise WorkbenchError('RECOVERY_INVALID','invalid recovery ID')
            folder = self._recovery_base()/recovery_id
            if linked(folder) or not folder.is_dir():
                raise WorkbenchError('RECOVERY_INVALID','recovery record unavailable')
            for name in ('content','metadata.json'):
                if linked(folder/name) or not (folder/name).is_file():
                    raise WorkbenchError('RECOVERY_INVALID','linked or missing recovery file')
            if (folder/'metadata.json').stat().st_size>4096 or (folder/'content').stat().st_size>self.max_file_bytes:
                raise WorkbenchError('LIMIT_EXCEEDED','recovery file too large')
            meta=json.loads((folder/'metadata.json').read_text(encoding='utf8'))
            data=(folder/'content').read_bytes()
            if meta.get('size')!=len(data) or meta.get('sha256')!=hashlib.sha256(data).hexdigest():
                raise WorkbenchError('RECOVERY_INVALID','recovery integrity mismatch')
            self._write_new(meta.get('path'),data,signal)
            shutil.rmtree(folder)
            return {'restored':True,**meta}

    def close(self):
        with self._lock:
            self._plans.clear(); self._closed=True

    def __enter__(self):
        return self

    def __exit__(self,*_):
        self.close()


def main():
    parser=argparse.ArgumentParser(description='C-only explicit-root file backend; no host integration')
    parser.add_argument('--root',required=True)
    parser.add_argument('--action',choices=['manifest','duplicates','hash','metadata','compare'],required=True)
    parser.add_argument('--path'); parser.add_argument('--other')
    args=parser.parse_args()
    try:
        with FileWorkbench(args.root,read_only=True) as worker:
            method=getattr(worker,args.action)
            values=[] if args.action in ('manifest','duplicates') else [args.path]
            if args.action=='compare':
                values.append(args.other)
            print(json.dumps({'ok':True,'data':method(*values)},ensure_ascii=False))
    except (WorkbenchError,OSError,ValueError,zipfile.BadZipFile) as error:
        print(json.dumps({'ok':False,'code':getattr(error,'code',type(error).__name__),'message':str(error)}))
        raise SystemExit(1)


if __name__=='__main__':
    main()
