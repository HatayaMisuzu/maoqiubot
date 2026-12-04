import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
import zipfile
import io

SPEC = importlib.util.spec_from_file_location('backend', Path(__file__).parents[1] / 'src/backend.py')
backend = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backend)
BASE = Path(os.environ.get('DATA_LAB_TEST_ROOT', str(Path(__file__).resolve().parents[1] / '.test-runs')))
BASE.mkdir(parents=True, exist_ok=True)


class BackendTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=BASE)
        self.root = Path(self.temp.name)
        (self.root/'items.csv').write_text('id,group_name,x,y\n1,a,1,2\n2,a,2,4\n3,b,3,6\n4,b,4,\n', encoding='utf8')
        (self.root/'groups.json').write_text('[{"group_name":"a","label":"Alpha"},{"group_name":"b","label":"Beta"}]',encoding='utf8')
        self.lab = backend.DataLab(self.root)

    def tearDown(self):
        self.lab.close()
        self.temp.cleanup()

    def load(self):
        self.lab.load('items','items.csv')
        self.lab.load('groups','groups.json')

    def test_join_stats_regression_time_series_and_dedup(self):
        self.load()
        result = self.lab.query('SELECT label, sum(x) AS total FROM items JOIN groups USING(group_name) GROUP BY label ORDER BY label')
        self.assertEqual(result['rows'],[['Alpha',3],['Beta',7]])
        result = self.lab.query('SELECT corr(x,y), regr_slope(y,x), regr_intercept(y,x), avg(y), median(y) FROM items')
        self.assertAlmostEqual(result['rows'][0][0],1)
        self.assertEqual(result['rows'][0][1:],[2.0,0.0,4.0,4.0])
        self.assertEqual(self.lab.query('SELECT DISTINCT group_name FROM items ORDER BY 1')['rows'],[['a'],['b']])
        self.assertEqual(self.lab.query("SELECT sum(x) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM items")['rows'],[[1],[3],[5],[7]])
        self.assertEqual(self.lab.query("SELECT sum(CASE WHEN group_name='a' THEN x ELSE 0 END) AS a, sum(CASE WHEN group_name='b' THEN x ELSE 0 END) AS b FROM items")['rows'],[[3,7]])
        self.assertEqual(len(result['reproducibility']['sources']['items']['sha256']),64)

    def test_dictionary_types_missing_and_polars(self):
        self.load()
        diagnosis = self.lab.diagnose('items')
        self.assertEqual(diagnosis['rows'],4)
        self.assertEqual(next(c['missing'] for c in diagnosis['dictionary'] if c['name']=='y'),1)
        summary = self.lab.polars_summary('SELECT * FROM items')
        self.assertEqual(summary['rows'],4)
        self.assertEqual(summary['nulls'][0]['y'],1)

    def test_parquet_xlsx_and_tsv_import(self):
        conn = self.lab.duckdb.connect()
        try:
            conn.execute("COPY (SELECT 7 AS x, 'p' AS label) TO ? (FORMAT PARQUET)",[str(self.root/'items.parquet')])
        finally:
            conn.close()
        library = backend.dependency('openpyxl')
        book = library.Workbook(); book.active.append(['x','label']);book.active.append([8,'xlsx']);book.save(self.root/'items.xlsx');book.close()
        (self.root/'items.tsv').write_text('x\tlabel\n9\ttsv\n',encoding='utf8')
        self.lab.load('pq','items.parquet');self.lab.load('xl','items.xlsx');self.lab.load('tsv','items.tsv')
        self.assertEqual(self.lab.query('SELECT x FROM pq UNION ALL SELECT x FROM xl UNION ALL SELECT x FROM tsv ORDER BY 1')['rows'],[[7],[8],[9]])

    def test_readonly_and_external_access_blocked(self):
        self.load()
        for sql in ['SELECT 1; SELECT 2','DELETE FROM items',"COPY items TO '/tmp/not-created'",'INSTALL httpfs','LOAD httpfs',"ATTACH 'x.db'",'SET enable_external_access=true','CREATE TABLE x(a INT)']:
            with self.assertRaises(backend.LabError,msg=sql):
                self.lab.query(sql)
        for sql in ["SELECT * FROM read_csv('/etc/passwd')","SELECT * FROM read_json('https://example.org/data')","SELECT * FROM glob('*')"]:
            with self.assertRaises(self.lab.duckdb.Error,msg=sql):
                self.lab.query(sql)
        self.assertEqual(self.lab.query("SELECT current_setting('enable_external_access'),current_setting('python_enable_replacements'),current_setting('lock_configuration')")['rows'],[[False,False,True]])
        with self.assertRaises(backend.LabError):self.lab.load('more','items.csv')

    def test_xlsx_encoded_external_relationship_dtd_and_macro_declaration(self):
        library = backend.dependency('openpyxl')
        book=library.Workbook();book.active.append(['x']);book.active.append([1]);book.save(self.root/'base.xlsx');book.close()
        raw=(self.root/'base.xlsx').read_bytes()
        for index,xml in enumerate([
            '<?xml version="1.0" encoding="UTF-16"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="test" Type="example" Target="https://example.invalid/never-fetched" TargetMode="External"/></Relationships>',
            '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE Relationships [<!ENTITY test "value">]><Relationships>&test;</Relationships>',
            '<?xml version="1.0" encoding="UTF-16"?><Types><Override PartName="/xl/payload.bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>',
        ]):
            output=io.BytesIO()
            with zipfile.ZipFile(io.BytesIO(raw)) as source, zipfile.ZipFile(output,'w') as dest:
                for item in source.infolist():dest.writestr(item,source.read(item))
                dest.writestr('xl/security-canary.xml',xml.encode('utf-16'))
            path=f'unsafe{index}.xlsx';(self.root/path).write_bytes(output.getvalue())
            with self.assertRaises(backend.LabError):self.lab.load(f'unsafe{index}',path)
            self.assertEqual(list(self.lab.scratch.iterdir()),[])

    def test_xlsx_rejects_sparse_oversized_cell_grid(self):
        library = backend.dependency('openpyxl')
        book=library.Workbook();book.active['A1']='x';book.save(self.root/'small.xlsx');book.close()
        output=io.BytesIO()
        with zipfile.ZipFile(self.root/'small.xlsx') as source, zipfile.ZipFile(output,'w') as dest:
            for item in source.infolist():
                data=source.read(item)
                if item.filename=='xl/worksheets/sheet1.xml':
                    data=data.replace(b'ref="A1:A1"',b'ref="A1:IV200000"')
                dest.writestr(item,data)
        (self.root/'sparse.xlsx').write_bytes(output.getvalue())
        with self.assertRaisesRegex(backend.LabError,'INPUT_LIMIT: XLSX shape'):
            self.lab.load('sparse','sparse.xlsx')
        self.assertEqual(list(self.lab.scratch.iterdir()),[])

    def test_cancels_dataset_import_and_reuses_connection(self):
        # A large but valid CSV keeps real DuckDB parsing active long enough for a timer-backed cancel.
        payload='id,value,note\n'+''.join(f'{index},{index},'+'x'*64+'\n' for index in range(200000))
        (self.root/'large.csv').write_text(payload,encoding='utf-8')
        self.assertLessEqual((self.root/'large.csv').stat().st_size,16*1024*1024)
        stop=threading.Event()
        timer=threading.Timer(0.01,stop.set);timer.start()
        try:
            with self.assertRaisesRegex(backend.LabError,'CANCELLED'):
                self.lab.load('large','large.csv',cancel=stop)
        finally:
            timer.join()
        self.assertTrue(stop.is_set())
        self.assertNotIn('large',self.lab.sources)
        self.assertEqual(list(self.lab.scratch.iterdir()),[])
        self.assertEqual(self.lab.query('SELECT 42')['rows'],[[42]])

    def test_python_api_rejects_invalid_scalar_limits(self):
        for name in (None, 1, []):
            with self.assertRaisesRegex(backend.LabError,'TABLE_DENIED'):
                self.lab.load(name,'items.csv')
        for options in ({'limit':True},{'limit':'2'},{'timeout':float('nan')},{'timeout':float('inf')},{'timeout':'3'}):
            with self.assertRaisesRegex(backend.LabError,'QUERY_LIMIT'):
                self.lab.query('SELECT 1',**options)

    def test_path_missing_format_and_shape(self):
        for path in ['../escape.csv','/etc/passwd','C:/Windows/file','..\\escape','CON.csv']:
            with self.assertRaises(backend.LabError):self.lab.load('bad',path)
        with self.assertRaises(backend.LabError):self.lab.load('bad','missing.csv')
        (self.root/'bad.bin').write_bytes(b'bad')
        with self.assertRaisesRegex(backend.LabError,'FORMAT'):self.lab.load('bad','bad.bin')
        self.assertEqual(list(self.lab.scratch.iterdir()), [])
        with self.assertRaises(backend.LabError):self.lab.load('sql;injection','items.csv')

    def test_path_link_rejected(self):
        try:
            (self.root/'alias.csv').symlink_to(self.root/'items.csv')
        except OSError as error:
            if getattr(error, 'winerror', None) == 1314:
                self.skipTest('Windows does not grant symlink creation in this session')
            raise
        with self.assertRaises(backend.LabError):self.lab.load('bad','alias.csv')

    def test_cancellation_timeout_and_connection_reuse(self):
        self.load()
        stop = threading.Event();stop.set()
        with self.assertRaisesRegex(backend.LabError,'CANCELLED'):self.lab.query('SELECT 1',cancel=stop)
        stop.clear()
        timer = threading.Timer(.04,stop.set);timer.start()
        try:
            with self.assertRaisesRegex(backend.LabError,'CANCELLED'):self.lab.query('SELECT sum(sin(i)) FROM range(1000000000) t(i)',cancel=stop)
        finally:timer.cancel();timer.join()
        with self.assertRaisesRegex(backend.LabError,'TIMEOUT'):self.lab.query('SELECT sum(sin(i)) FROM range(1000000000) t(i)',timeout=.03)
        self.assertEqual(self.lab.query('SELECT 42')['rows'],[[42]])

    def test_output_grant_conflict_and_limits(self):
        self.load();result=self.lab.query('SELECT * FROM items',limit=2)
        self.assertTrue(result['truncated'])
        with self.assertRaisesRegex(backend.LabError,'CONFIRM'):self.lab.export_json(result,'result.json')
        with self.assertRaises(backend.LabError):self.lab.export_json(result,'../result.json',confirmed=True)
        receipt=self.lab.export_json(result,'result.json',confirmed=True)
        self.assertEqual(json.loads((self.root/'result.json').read_text())['rows'],result['rows'])
        self.assertEqual(len(receipt['sha256']),64)
        with self.assertRaisesRegex(backend.LabError,'CONFLICT'):self.lab.export_json(result,'result.json',confirmed=True)
        with self.assertRaisesRegex(backend.LabError,'RESULT_LIMIT'):self.lab.query("SELECT repeat('a',600000)")
        with self.assertRaisesRegex(backend.LabError,'COLUMN_CONFLICT'):self.lab.query('SELECT 1 x,2 x')
        for invalid in [float('nan'), {'invalid': object()}]:
            with self.assertRaises((ValueError,TypeError)):self.lab.export_json(invalid,'invalid.json',confirmed=True)
            self.assertFalse((self.root/'invalid.json').exists())

    def test_close_releases_scratch_and_reopen(self):
        scratch=self.lab.scratch
        self.lab.close();self.lab.close();self.assertFalse(scratch.exists())
        with self.assertRaisesRegex(backend.LabError,'CLOSED'):self.lab.query('SELECT 1')
        with backend.DataLab(self.root) as again:
            again.load('items','items.csv')
            self.assertEqual(again.query('SELECT count(*) FROM items')['rows'],[[4]])

    def test_actual_missing_dependency_in_isolated_interpreter(self):
        # A real interpreter launched with -S cannot load the installed DuckDB wheel.
        import subprocess,sys
        code="import runpy; m=runpy.run_path("+repr(str(Path(__file__).parents[1]/'src/backend.py'))+");m['DataLab']("+repr(str(self.root))+")"
        result=subprocess.run([sys.executable,'-S','-c',code],capture_output=True,text=True,timeout=10)
        self.assertNotEqual(result.returncode,0);self.assertIn('DEPENDENCY_MISSING: duckdb',result.stderr)

    def test_inline_chart_svg_png_and_refusal(self):
        spec={'$schema':'https://vega.github.io/schema/vega-lite/v6.json','data':{'values':[{'label':'a','value':2},{'label':'b','value':3}]},'mark':'bar','encoding':{'x':{'field':'label','type':'nominal'},'y':{'field':'value','type':'quantitative'}}}
        svg=backend.render_chart(spec);self.assertIn('<svg',svg);self.assertIn('a',svg)
        png=backend.render_chart(spec,format='png');self.assertEqual(png[:8],b'\x89PNG\r\n\x1a\n')
        for extra in [{'data':{'url':'https://example.org/data'}},{'transform':[{'calculate':'fetch()'}]},{'encoding':{'href':{'field':'url'}}}]:
            with self.assertRaises(backend.LabError):backend.render_chart({**spec,**extra})


if __name__=='__main__':unittest.main()
