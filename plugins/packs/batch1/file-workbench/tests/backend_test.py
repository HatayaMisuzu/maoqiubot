import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import zipfile

PKG=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(PKG/'backend'))
from file_workbench import FileWorkbench, WorkbenchError


class FileTests(unittest.TestCase):
    def setUp(self):
        base=Path(os.environ.get('FILE_WORKBENCH_TEST_ROOT',str(PKG.parents[1]/'.work'/'file')))
        base.mkdir(parents=True,exist_ok=True)
        self.temp=Path(tempfile.mkdtemp(prefix='case-',dir=base))
        self.root=self.temp/'grant'; self.root.mkdir()
        (self.root/'sub').mkdir()
        (self.root/'a.bin').write_bytes(b'\x00\x01\xff\n')
        (self.root/'sub'/'same.bin').write_bytes(b'\x00\x01\xff\n')
        (self.root/'different.txt').write_text('different',encoding='utf8')
        self.worker=FileWorkbench(self.root)

    def tearDown(self):
        self.worker.close()
        shutil.rmtree(self.temp)

    def error(self,code,fn):
        with self.assertRaises(WorkbenchError) as caught:
            fn()
        self.assertEqual(caught.exception.code,code,str(caught.exception))

    def archive(self,entries,compression=zipfile.ZIP_STORED):
        out=self.root/'incoming.zip'
        with zipfile.ZipFile(out,'w',compression=compression) as archive:
            for name,content in entries:
                archive.writestr(name,content)
        return out

    def test_binary_hash_manifest_metadata_duplicates_compare(self):
        result=self.worker.manifest()
        self.assertEqual(len(result),3)
        self.assertEqual(result[0]['sha256'],__import__('hashlib').sha256(b'\x00\x01\xff\n').hexdigest())
        self.assertEqual(self.worker.metadata('sub')['kind'],'directory')
        self.assertEqual(self.worker.metadata('a.bin')['size'],4)
        self.assertEqual(self.worker.tree()[0]['path'],'a.bin')
        self.assertEqual(self.worker.tree()[0]['kind'],'file')
        (self.root/'empty').mkdir()
        self.assertIn('empty',[row['path'] for row in self.worker.tree() if row['kind']=='directory'])
        self.assertEqual(self.worker.duplicates()[0]['paths'],['a.bin','sub/same.bin'])
        self.assertTrue(self.worker.compare('a.bin','sub/same.bin')['equal'])
        self.assertFalse(self.worker.compare('a.bin','different.txt')['equal'])

    def test_batch_preview_confirm_copy_move_rename_receipts(self):
        plan=self.worker.preview([{'op':'copy','source':'a.bin','target':'copy.bin'},{'op':'move','source':'different.txt','target':'sub/moved.txt'},{'op':'rename','source':'sub/same.bin','target':'sub/renamed.bin'}])
        self.assertFalse((self.root/'copy.bin').exists())
        self.error('CONFIRMATION_REQUIRED',lambda:self.worker.execute_plan(plan['planId']))
        result=self.worker.execute_plan(plan['planId'],confirmed=True)
        self.assertTrue(result['completed'])
        self.assertEqual(len(result['receipts']),3)
        self.assertTrue((self.root/'a.bin').exists())
        self.assertFalse((self.root/'different.txt').exists())
        self.assertTrue((self.root/'sub/renamed.bin').exists())
        self.error('PLAN_EXPIRED',lambda:self.worker.execute_plan(plan['planId'],confirmed=True))

    def test_batch_stale_source_and_destination_races(self):
        plan=self.worker.preview([{'op':'move','source':'a.bin','target':'new.bin'}])
        (self.root/'a.bin').write_bytes(b'changed')
        self.error('STALE_SOURCE',lambda:self.worker.execute_plan(plan['planId'],confirmed=True))
        self.assertFalse((self.root/'new.bin').exists())
        plan=self.worker.preview([{'op':'copy','source':'a.bin','target':'new.bin'}])
        (self.root/'new.bin').write_bytes(b'concurrent winner')
        self.error('CONFLICT',lambda:self.worker.execute_plan(plan['planId'],confirmed=True))
        self.assertEqual((self.root/'new.bin').read_bytes(),b'concurrent winner')
        self.assertTrue((self.root/'a.bin').exists())

    @unittest.skipUnless(sys.platform == 'linux','ctime-only metadata behavior checked on Linux')
    def test_metadata_only_change_does_not_stale_batch_plan(self):
        plan=self.worker.preview([{'op':'copy','source':'a.bin','target':'metadata-copy.bin'}])
        path=self.root/'a.bin'
        before=path.stat()
        original_mode=stat.S_IMODE(before.st_mode)
        try:
            path.chmod(original_mode ^ stat.S_IXUSR)
            changed=path.stat()
            self.assertEqual(before.st_mtime_ns,changed.st_mtime_ns)
            self.assertNotEqual(before.st_ctime_ns,changed.st_ctime_ns)
            result=self.worker.execute_plan(plan['planId'],confirmed=True)
            self.assertTrue(result['completed'])
            self.assertEqual((self.root/'metadata-copy.bin').read_bytes(),path.read_bytes())
        finally:
            path.chmod(original_mode)

    def test_batch_existing_duplicate_chained_targets_denied(self):
        for ops in ([{'op':'copy','source':'a.bin','target':'different.txt'}],[{'op':'copy','source':'a.bin','target':'new.bin'},{'op':'copy','source':'different.txt','target':'NEW.bin'}],[{'op':'move','source':'a.bin','target':'different.txt'},{'op':'move','source':'different.txt','target':'new.txt'}]):
            self.error('CONFLICT',lambda:self.worker.preview(ops))

    def test_path_traversal_windows_aliases_and_absolute_denied(self):
        (self.temp/'outside').write_text('outside')
        for path in ['../outside','/etc/passwd',r'C:\Windows\win.ini',r'\\server\share','sub/../a.bin','sub//same.bin','NUL.txt','COM1','name.','name ','a.bin:stream','sub\\same.bin','.file-workbench-recovery/x','sub/CON.txt']:
            self.error('PATH_DENIED',lambda:self.worker.hash(path))
        self.error('NOT_FOUND',lambda:self.worker.hash('missing.bin'))

    @unittest.skipUnless(hasattr(os,'symlink'),'symlink unavailable')
    def test_symlink_broken_symlink_and_linked_root_denied(self):
        (self.temp/'outside').write_text('outside')
        try:
            (self.root/'link').symlink_to(self.temp/'outside')
        except OSError as error:
            if getattr(error, 'winerror', None) == 1314:
                self.skipTest('Windows does not grant symlink creation in this session')
            raise
        (self.root/'broken').symlink_to(self.temp/'missing')
        for path in ('link','broken'):
            self.error('PATH_DENIED',lambda:self.worker.hash(path))
        self.error('PATH_DENIED',lambda:self.worker.manifest())
        (self.temp/'root-link').symlink_to(self.root,target_is_directory=True)
        self.error('ROOT_DENIED',lambda:FileWorkbench(self.temp/'root-link'))

    @unittest.skipUnless(hasattr(os,'link'),'hardlink unavailable')
    def test_hardlink_denied(self):
        os.link(self.root/'a.bin',self.root/'hardlink')
        self.error('TYPE_DENIED',lambda:self.worker.hash('hardlink'))

    @unittest.skipUnless(hasattr(os,'mkfifo'),'FIFO unavailable')
    def test_fifo_denied_without_blocking(self):
        os.mkfifo(self.root/'pipe')
        self.error('TYPE_DENIED',lambda:self.worker.hash('pipe'))

    def test_zip_roundtrip_no_overwrite_and_source_preserved(self):
        self.error('CONFIRMATION_REQUIRED',lambda:self.worker.archive(['a.bin'],'output.zip'))
        result=self.worker.archive(['a.bin','sub/same.bin'],'output.zip',confirmed=True)
        self.assertGreater(result['size'],0)
        self.error('CONFIRMATION_REQUIRED',lambda:self.worker.extract('output.zip','unpacked'))
        result=self.worker.extract('output.zip','unpacked',confirmed=True)
        self.assertEqual(result['files'],2)
        self.assertEqual((self.root/'unpacked/sub/same.bin').read_bytes(),(self.root/'a.bin').read_bytes())
        self.error('CONFLICT',lambda:self.worker.extract('output.zip','unpacked',confirmed=True))
        with self.assertRaises(FileExistsError):
            self.worker.archive(['a.bin'],'output.zip',confirmed=True)
        self.assertTrue((self.root/'a.bin').exists())

    def test_zip_slip_reserved_names_case_collisions_and_prefixes(self):
        for names in [['../escape'],['/escape'],[r'C:\escape'],['a:stream'],['NUL'],['a.'],['a','A'],['a','a/b'],['.file-workbench-recovery/x']]:
            self.archive([(name,b'bad') for name in names])
            with self.assertRaises(WorkbenchError):
                self.worker.extract('incoming.zip','unpacked',confirmed=True)
            self.assertFalse((self.root/'unpacked').exists())
        self.assertFalse((self.temp/'escape').exists())

    def test_zip_symlink_and_zip_bomb_denied(self):
        info=zipfile.ZipInfo('link'); info.create_system=3; info.external_attr=(stat.S_IFLNK|0o777)<<16
        with zipfile.ZipFile(self.root/'incoming.zip','w') as archive:
            archive.writestr(info,'../outside')
        self.error('ARCHIVE_DENIED',lambda:self.worker.extract('incoming.zip','unpacked',confirmed=True))
        self.archive([('bomb',b'A'*200000)],zipfile.ZIP_DEFLATED)
        self.error('LIMIT_EXCEEDED',lambda:self.worker.extract('incoming.zip','unpacked',confirmed=True))
        self.assertFalse((self.root/'unpacked').exists())

    def test_zip_file_count_total_size_corruption_and_cleanup(self):
        worker=FileWorkbench(self.root,max_entries=1,max_total_bytes=10)
        self.archive([('a',b'123456'),('b',b'123456')])
        self.error('LIMIT_EXCEEDED',lambda:worker.extract('incoming.zip','unpacked',confirmed=True))
        worker.close()
        self.archive([('a',b'content')])
        data=bytearray((self.root/'incoming.zip').read_bytes()); data[31]^=127
        (self.root/'incoming.zip').write_bytes(data)
        with self.assertRaises((zipfile.BadZipFile,UnicodeDecodeError)):
            self.worker.extract('incoming.zip','unpacked',confirmed=True)
        self.assertFalse((self.root/'unpacked').exists())

    def test_recoverable_delete_restore_conflict_and_integrity(self):
        self.error('CONFIRMATION_REQUIRED',lambda:self.worker.recoverable_delete('a.bin'))
        receipt=self.worker.recoverable_delete('a.bin',confirmed=True)
        self.assertFalse((self.root/'a.bin').exists())
        self.error('CONFIRMATION_REQUIRED',lambda:self.worker.restore(receipt['recoveryId']))
        (self.root/'a.bin').write_bytes(b'new original')
        with self.assertRaises(FileExistsError):
            self.worker.restore(receipt['recoveryId'],confirmed=True)
        self.assertEqual((self.root/'a.bin').read_bytes(),b'new original')
        (self.root/'a.bin').unlink()
        self.worker.restore(receipt['recoveryId'],confirmed=True)
        self.assertEqual((self.root/'a.bin').read_bytes(),b'\x00\x01\xff\n')
        receipt=self.worker.recoverable_delete('a.bin',confirmed=True)
        content=self.root/'.file-workbench-recovery'/receipt['recoveryId']/'content'
        content.write_bytes(b'tampered')
        self.error('RECOVERY_INVALID',lambda:self.worker.restore(receipt['recoveryId'],confirmed=True))
        self.error('RECOVERY_INVALID',lambda:self.worker.restore('../x',confirmed=True))

    def test_readonly_cancellation_limits_and_closed_resources(self):
        readonly=FileWorkbench(self.root,read_only=True)
        self.error('WRITE_DENIED',lambda:readonly.preview([{'op':'copy','source':'a.bin','target':'x'}]))
        signal=threading.Event(); signal.set()
        self.error('CANCELLED',lambda:self.worker.manifest(signal=signal))
        self.error('CANCELLED',lambda:self.worker.archive(['a.bin'],'cancelled.zip',confirmed=True,signal=signal))
        self.assertFalse((self.root/'cancelled.zip').exists())
        tiny=FileWorkbench(self.root,max_file_bytes=1)
        self.error('LIMIT_EXCEEDED',lambda:tiny.hash('a.bin'))
        tiny.close(); readonly.close(); self.worker.close()
        self.error('CLOSED',lambda:self.worker.hash('a.bin'))
        # No file handles remain: Windows permits these removals only after close.
        (self.root/'a.bin').unlink()

    def test_in_progress_extract_cancellation_removes_new_tree(self):
        payload=os.urandom(24*1024*1024)
        with zipfile.ZipFile(self.root/'large.zip','w',compression=zipfile.ZIP_STORED) as archive:
            archive.writestr('large.bin',payload)
        target=self.root/'cancelled-unpack'
        signal=threading.Event()
        def cancel_after_target_creation():
            deadline=time.monotonic()+5
            while time.monotonic()<deadline and not target.is_dir():
                time.sleep(0.001)
            if target.is_dir():
                signal.set()
        canceller=threading.Thread(target=cancel_after_target_creation)
        canceller.start()
        try:
            self.error('CANCELLED',lambda:self.worker.extract('large.zip','cancelled-unpack',confirmed=True,signal=signal))
        finally:
            canceller.join(timeout=5)
        self.assertTrue(signal.is_set(),'canceller must observe extraction directory creation')
        self.assertFalse(target.exists(),'cancelled extraction must remove its newly-created tree')

    def test_recovery_persists_across_backend_restart(self):
        receipt=self.worker.recoverable_delete('a.bin',confirmed=True)
        self.worker.close()
        self.worker=FileWorkbench(self.root)
        self.worker.restore(receipt['recoveryId'],confirmed=True)
        self.assertEqual((self.root/'a.bin').read_bytes(),b'\x00\x01\xff\n')
        self.assertEqual(len(self.worker.manifest()),3)

    def test_recovery_metadata_path_is_revalidated(self):
        receipt=self.worker.recoverable_delete('a.bin',confirmed=True)
        record=self.root/'.file-workbench-recovery'/receipt['recoveryId']
        metadata=json.loads((record/'metadata.json').read_text())
        metadata['path']='../escape.bin'
        (record/'metadata.json').write_text(json.dumps(metadata))
        self.error('PATH_DENIED',lambda:self.worker.restore(receipt['recoveryId'],confirmed=True))
        self.assertFalse((self.temp/'escape.bin').exists())
        self.assertTrue((record/'content').exists())

    def test_recovery_records_and_contents_reject_links(self):
        receipt=self.worker.recoverable_delete('a.bin',confirmed=True)
        recovery=self.root/'.file-workbench-recovery'
        folder=recovery/receipt['recoveryId']
        external=self.temp/'external'
        external.mkdir()
        (external/'content').write_bytes(b'outside')
        shutil.rmtree(folder)
        try:
            folder.symlink_to(external,target_is_directory=True)
        except OSError as error:
            if getattr(error, 'winerror', None) == 1314:
                self.skipTest('Windows does not grant symlink creation in this session')
            raise
        self.error('RECOVERY_INVALID',lambda:self.worker.restore(receipt['recoveryId'],confirmed=True))
        folder.unlink()
        folder.mkdir()
        (folder/'content').symlink_to(external/'content')
        (folder/'metadata.json').write_text(json.dumps({'path':'a.bin','size':4,'sha256':'0'*64}))
        self.error('RECOVERY_INVALID',lambda:self.worker.restore(receipt['recoveryId'],confirmed=True))

    def test_zip_unsupported_codec_and_unbounded_central_count_denied(self):
        self.archive([('data',b'payload')],zipfile.ZIP_BZIP2)
        self.error('ARCHIVE_DENIED',lambda:self.worker.extract('incoming.zip','unpacked',confirmed=True))
        data=bytearray((self.root/'incoming.zip').read_bytes())
        end=data.rfind(b'PK\x05\x06')
        import struct
        struct.pack_into('<HH',data,end+8,2000,2000)
        (self.root/'incoming.zip').write_bytes(data)
        self.error('LIMIT_EXCEEDED',lambda:self.worker.extract('incoming.zip','unpacked',confirmed=True))
        self.assertFalse((self.root/'unpacked').exists())

    def test_real_cli_read_only(self):
        command=[sys.executable,'-B',str(PKG/'backend/file_workbench.py'),'--root',str(self.root),'--action','hash','--path','a.bin']
        result=subprocess.run(command,capture_output=True,text=True,check=True)
        self.assertTrue(json.loads(result.stdout)['ok'])


if __name__=='__main__':
    unittest.main(verbosity=2)
