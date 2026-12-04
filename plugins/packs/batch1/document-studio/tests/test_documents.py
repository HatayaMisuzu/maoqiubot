import io
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import zipfile
import zlib

PACKAGE = Path(__file__).resolve().parents[1]
WORKSPACE = PACKAGE.parents[1]
sys.path.insert(0, str(PACKAGE / "src"))
import document_studio as ds
from pypdf import PdfReader, PdfWriter
from pypdf.generic import DictionaryObject, NameObject, TextStringObject
from docx import Document
from openpyxl import Workbook, load_workbook
from pptx import Presentation


class DocumentsTest(unittest.TestCase):
    def setUp(self):
        (WORKSPACE / ".document-studio").mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="test-", dir=WORKSPACE / ".document-studio")
        self.root = Path(self.temp.name)
        self.scope = ds.Scope(self.root, write=True)
        writer = PdfWriter()
        writer.add_blank_page(width=240, height=320)
        writer.add_blank_page(width=360, height=400)
        writer.write(self.root / "source.pdf")
        document = Document()
        paragraph = document.add_paragraph()
        paragraph.add_run("Report {{na").bold = True
        paragraph.add_run("me}} completed")
        table = document.add_table(rows=1, cols=1)
        table.cell(0, 0).text = "{{name}} in table"
        document.save(self.root / "source.docx")
        book = Workbook()
        sheet = book.active
        sheet.title = "Data"
        sheet.append(["Category", "Value"])
        sheet.append(["A", 2])
        sheet.append(["B", 4])
        book.save(self.root / "source.xlsx")
        book.close()

    def tearDown(self):
        self.temp.cleanup()

    def error(self, code, fn, *args, **kwargs):
        with self.assertRaises(ds.DocumentError) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)

    def test_pdf_page_extract_merge_split_annotation(self):
        ds.pdf_extract(self.scope, "source.pdf", "extract.pdf", [2, 1])
        extracted = PdfReader(self.root / "extract.pdf")
        self.assertEqual(float(extracted.pages[0].mediabox.width), 360)
        ds.pdf_merge(self.scope, ["source.pdf", "extract.pdf"], "merged.pdf")
        self.assertEqual(ds.verify(self.scope, "merged.pdf")["pages"], 4)
        ds.pdf_split(self.scope, "source.pdf", ["page1.pdf", "page2.pdf"])
        self.assertEqual(ds.verify(self.scope, "page2.pdf")["pages"], 1)
        ds.pdf_annotate(self.scope, "source.pdf", "annotated.pdf", 1, "Verified note")
        annotated = PdfReader(self.root / "annotated.pdf")
        self.assertEqual(annotated.pages[0]["/Annots"][0].get_object()["/Contents"], "Verified note")
        self.assertEqual(ds.verify(self.scope, "annotated.pdf")["annotations"], 1)

    def test_docx_cross_run_template_preserves_other_run_styles(self):
        result = ds.docx_template(self.scope, "source.docx", "report.docx", {"{{name}}": "MaoQiu"})
        self.assertEqual(result["replacements"], 2)
        document = Document(self.root / "report.docx")
        self.assertEqual(document.paragraphs[0].text, "Report MaoQiu completed")
        self.assertTrue(document.paragraphs[0].runs[0].bold)
        self.assertEqual(document.tables[0].cell(0, 0).text, "MaoQiu in table")
        self.assertIn("MaoQiu", ds.verify(self.scope, "report.docx")["text"])

    def test_xlsx_styles_formulas_tables_and_verify(self):
        ds.xlsx_update(self.scope, "source.xlsx", "report.xlsx", "Data", [
            {"cell": "B4", "value": "=SUM(B2:B3)", "numberFormat": "0.00", "bold": True}
        ], {"name": "Results", "ref": "A1:B3"})
        book = load_workbook(self.root / "report.xlsx", data_only=False)
        self.assertEqual(book["Data"]["B4"].value, "=SUM(B2:B3)")
        self.assertTrue(book["Data"]["B4"].font.bold)
        self.assertEqual(book["Data"]["B4"].number_format, "0.00")
        self.assertIn("Results", book["Data"].tables)
        book.close()
        report = ds.verify(self.scope, "report.xlsx")
        self.assertEqual(report["sheets"][0]["rows"], 4)
        self.assertEqual(report["formulaEvaluation"], "not-performed")
        self.error("UNSAFE_DOCUMENT", ds.xlsx_update, self.scope, "source.xlsx", "bad.xlsx", "Data", [{"cell": "A1", "value": '=WEBSERVICE("https://example.org")'}])
        self.assertFalse((self.root / "bad.xlsx").exists())

    def test_pptx_true_generation_and_local_edit(self):
        ds.pptx_create(self.scope, "deck.pptx", [{"title": "Original", "body": "Evidence\nSources"}, {"title": "Second", "body": "Result"}])
        ds.pptx_edit(self.scope, "deck.pptx", "edited.pptx", 1, "Updated", "Actual content")
        deck = Presentation(self.root / "edited.pptx")
        self.assertEqual(len(deck.slides), 2)
        self.assertEqual(deck.slides[0].shapes.title.text, "Updated")
        self.assertEqual(Presentation(self.root / "deck.pptx").slides[0].shapes.title.text, "Original")
        report = ds.verify(self.scope, "edited.pptx")
        self.assertEqual(report["slides"], 2)
        self.assertIn("Actual content", report["text"])

    def test_path_traversal_symlinks_and_write_refusal(self):
        for target in ("../outside.pdf", "/etc/passwd", "C:/windows/test.pdf", "folder\\file.pdf", "aux.pdf", "a:stream", "missing/out.pdf"):
            self.error("PATH_DENIED", self.scope.path, target, output=True)
        readonly = ds.Scope(self.root)
        self.error("WRITE_DENIED", ds.pdf_extract, readonly, "source.pdf", "out.pdf", [1])
        if os.name != "nt":
            (self.root / "linked.pdf").symlink_to(self.root / "source.pdf")
            self.error("PATH_DENIED", ds.verify, self.scope, "linked.pdf")
        self.error("CONFLICT", ds.pdf_extract, self.scope, "source.pdf", "source.pdf", [1])
        self.assertEqual(len(PdfReader(self.root / "source.pdf").pages), 2)

    def test_generated_files_are_bounded_and_malformed_rows_are_rejected(self):
        oversized = self.root / "oversized-output.pdf"
        with oversized.open("wb") as stream:
            stream.truncate(ds.Scope.max_file_bytes + 1)
        self.error("LIMIT", ds.read_staged, oversized)
        self.error("INVALID_INPUT", ds.pptx_create, self.scope, "bad.pptx", [None])
        self.error("INVALID_INPUT", ds.xlsx_update, self.scope, "source.xlsx", "bad.xlsx", "Data", [None])
        self.error("INVALID_INPUT", ds.pdf_split, self.scope, "source.pdf", [["bad.pdf"], "page.pdf"])
        self.assertFalse((self.root / "bad.pptx").exists())
        self.assertFalse((self.root / "bad.xlsx").exists())

    @unittest.skipIf(os.name == "nt", "O_NOFOLLOW staging-output check requires POSIX")
    def test_converter_output_symlink_is_rejected(self):
        linked = self.root / "linked-output.pdf"
        linked.symlink_to(self.root / "source.pdf")
        self.error("UNSAFE_OUTPUT", ds.read_staged, linked)

    def test_invalid_pdf_and_pages_no_output(self):
        (self.root / "invalid.pdf").write_text("Not a PDF")
        self.error("INVALID_INPUT", ds.verify, self.scope, "invalid.pdf")
        for pages in ([0], [3], [], [True]):
            self.error("INVALID_INPUT", ds.pdf_extract, self.scope, "source.pdf", "out.pdf", pages)
        self.assertFalse((self.root / "out.pdf").exists())
        self.error("INVALID_INPUT", ds.pdf_split, self.scope, "source.pdf", ["same.pdf", "same.pdf"])

    def test_output_format_and_hashed_unregistered_delivery_manifest(self):
        self.error("INVALID_INPUT", ds.pdf_extract, self.scope, "source.pdf", "mislabel.docx", [1])
        self.error("WRITE_DENIED", ds.ocr_image, ds.Scope(self.root), "source.pdf")
        ds.docx_template(self.scope, "source.docx", "report.docx", {"{{name}}": "MaoQiu"})
        manifest = ds.delivery_manifest(self.scope, ["report.docx"], ["source.docx"])
        self.assertTrue(manifest["registration"].startswith("not-registered"))
        self.assertEqual(len(manifest["sources"][0]["sha256"]), 64)
        self.assertIn("MaoQiu", manifest["artifacts"][0]["text"])
        self.assertNotIn("attachmentId", json.dumps(manifest))

    def test_active_pdf_office_macros_and_external_relations_rejected(self):
        writer = PdfWriter()
        writer.add_blank_page(width=100, height=100)
        from pypdf.actions import JavaScript
        writer.add_open_action(JavaScript("app.alert('unsafe')"))
        writer.write(self.root / "active.pdf")
        self.error("UNSAFE_DOCUMENT", ds.verify, self.scope, "active.pdf")
        original = (self.root / "source.docx").read_bytes()
        for name, value in (("word/vbaProject.bin", b"macro"), ("word/_rels/remote.rels", b'<Relationships><Relationship TargetMode="External" Target="https://example.org"/></Relationships>')):
            stream = io.BytesIO(original)
            with zipfile.ZipFile(stream, "a") as archive:
                archive.writestr(name, value)
            self.error("UNSAFE_DOCUMENT", ds.inspect_package, stream.getvalue())
        bomb = io.BytesIO()
        with zipfile.ZipFile(bomb, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("content.xml", b"x" * 1000000)
        self.error("LIMIT", ds.inspect_package, bomb.getvalue())

    def test_xml_dtd_and_entities_rejected_for_utf8_and_utf16(self):
        for encoding in ("utf-8", "utf-16"):
            with self.subTest(encoding=encoding):
                xml = f'<?xml version="1.0" encoding="{encoding}"?><!DOCTYPE root [<!ENTITY canary "expanded-canary">]><root>&canary;</root>'
                stream = io.BytesIO()
                with zipfile.ZipFile(stream, "w") as archive:
                    archive.writestr("word/document.xml", xml.encode(encoding))
                self.error("UNSAFE_DOCUMENT", ds.inspect_package, stream.getvalue())
        # A valid DOCX with a UTF-16 document part must be rejected before any
        # downstream Office library can expand or propagate its internal entity.
        with zipfile.ZipFile(self.root / "source.docx") as source:
            parts = {item.filename: source.read(item) for item in source.infolist()}
        xml = parts["word/document.xml"].decode("utf-8")
        xml = xml.replace("encoding='UTF-8'", "encoding='utf-16'")
        xml = xml.replace("<w:document", '<!DOCTYPE w:document [<!ENTITY canary "expanded-canary">]><w:document', 1)
        xml = xml.replace("Report ", "Report &canary; ", 1)
        parts["word/document.xml"] = xml.encode("utf-16")
        with zipfile.ZipFile(self.root / "entities.docx", "w") as output:
            for name, data in parts.items():
                output.writestr(name, data)
        self.error("UNSAFE_DOCUMENT", ds.verify, self.scope, "entities.docx")
        self.error("UNSAFE_DOCUMENT", ds.docx_template, self.scope, "entities.docx", "entities-output.docx", {"{{name}}": "review"})
        self.assertFalse((self.root / "entities-output.docx").exists())

    def test_renamed_active_office_parts_rejected_by_declarations(self):
        cases = [
            ("application/vnd.ms-office.vbaProject", None),
            ("application/octet-stream", "http://schemas.microsoft.com/office/2006/relationships/vbaProject"),
            ("application/vnd.ms-office.activeX+xml", None),
            ("application/octet-stream", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/control"),
            ("application/vnd.openxmlformats-officedocument.oleObject", None),
            ("application/octet-stream", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject"),
            ("application/vnd.ms-word.document.macroEnabled.main+xml", None),
        ]
        for index, (content_type, relationship_type) in enumerate(cases):
            with self.subTest(content_type=content_type, relationship_type=relationship_type):
                with zipfile.ZipFile(self.root / "source.docx") as source:
                    parts = {item.filename: source.read(item) for item in source.infolist()}
                parts["[Content_Types].xml"] = parts["[Content_Types].xml"].replace(b"</Types>", f'<Override PartName="/word/payload.bin" ContentType="{content_type}"/></Types>'.encode())
                if relationship_type:
                    parts["word/_rels/document.xml.rels"] = parts["word/_rels/document.xml.rels"].replace(b"</Relationships>", f'<Relationship Id="rCanaryActive" Type="{relationship_type}" Target="payload.bin"/></Relationships>'.encode())
                parts["word/payload.bin"] = b"Harmless declared-active-content regression fixture"
                source_name, output_name = f"declared-{index}.docx", f"declared-output-{index}.docx"
                with zipfile.ZipFile(self.root / source_name, "w") as output:
                    for name, data in parts.items():
                        output.writestr(name, data)
                self.error("UNSAFE_DOCUMENT", ds.verify, self.scope, source_name)
                self.error("UNSAFE_DOCUMENT", ds.docx_template, self.scope, source_name, output_name, {"{{name}}": "review"})
                self.assertFalse((self.root / output_name).exists())

    def test_word_simple_fields_with_external_or_executable_instructions_rejected(self):
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        instructions = [
            'INCLUDETEXT "https://example.invalid/never-fetched.docx"',
            'INCLUDETEXT "C:\\never-read.docx"',
            'INCLUDEPICTURE "C:\\never-read.png"',
            'DDEAUTO Excel Sheet1',
            'LINK Excel.Sheet.12 "C:\\never-read.xlsx"',
        ]
        for index, instruction in enumerate(instructions):
            with self.subTest(instruction=instruction):
                document = Document()
                paragraph = document.add_paragraph("Harmless {{name}} regression fixture")
                field = OxmlElement("w:fldSimple")
                field.set(qn("w:instr"), instruction)
                paragraph._p.append(field)
                source_name, output_name = f"field-{index}.docx", f"field-output-{index}.docx"
                document.save(self.root / source_name)
                self.error("UNSAFE_DOCUMENT", ds.verify, self.scope, source_name)
                self.error("UNSAFE_DOCUMENT", ds.docx_template, self.scope, source_name, output_name, {"{{name}}": "review"})
                self.assertFalse((self.root / output_name).exists())

    def test_cancellation_leaves_no_output(self):
        cancel = threading.Event()
        cancel.set()
        self.error("CANCELLED", ds.pdf_extract, self.scope, "source.pdf", "cancelled.pdf", [1], cancel=cancel)
        self.error("CANCELLED", ds.pptx_create, self.scope, "cancelled.pptx", [{"title": "X", "body": "Y"}], cancel=cancel)
        self.assertFalse((self.root / "cancelled.pdf").exists())
        self.assertFalse((self.root / "cancelled.pptx").exists())

    def test_real_cli_and_missing_python_dependency(self):
        cli = [sys.executable, str(PACKAGE / "src/document_studio.py"), "--root", str(self.root)]
        result = subprocess.run([*cli, "verify"], input=json.dumps({"source": "source.docx"}), text=True, capture_output=True, check=True)
        self.assertTrue(json.loads(result.stdout)["ok"])
        missing = subprocess.run([sys.executable, "-S", *cli[1:], "verify"], input=json.dumps({"source": "source.pdf"}), text=True, capture_output=True)
        self.assertEqual(missing.returncode, 2)
        self.assertEqual(json.loads(missing.stdout)["error"]["code"], "DEPENDENCY_MISSING")

    def test_missing_optional_dependencies_and_no_download(self):
        (self.root / "source.md").write_text("# Offline report\n")
        if shutil.which("pandoc") is None:
            self.error("DEPENDENCY_MISSING", ds.convert, self.scope, "source.md", "report.html", "pandoc")
        if shutil.which("markitdown") is None:
            self.error("DEPENDENCY_MISSING", ds.convert, self.scope, "source.docx", "report.md", "markitdown")
        (self.root / "remote.html").write_text('<img src="https://example.org/image.png">')
        self.error("UNSAFE_DOCUMENT", ds.convert, self.scope, "remote.html", "report.docx", "pandoc")
        self.assertFalse(any(self.root.glob(".document-run-*")))

    def test_ocr_rejects_overlarge_pixel_dimensions_before_decoding(self):
        def chunk(name, payload):
            checksum = zlib.crc32(name + payload) & 0xffffffff
            return struct.pack(">I", len(payload)) + name + payload + struct.pack(">I", checksum)
        oversized = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 10000, 6000, 8, 2, 0, 0, 0)) + chunk(b"IDAT", b"") + chunk(b"IEND", b"")
        (self.root / "oversized.png").write_bytes(oversized)
        self.error("LIMIT", ds.ocr_image, self.scope, "oversized.png")

    def test_real_process_timeout_output_limit_and_cleanup(self):
        self.error("TIMEOUT", ds.run_process, [sys.executable, "-c", "import time;time.sleep(20)"], self.root, timeout=0.1)
        self.error("LIMIT", ds.run_process, [sys.executable, "-c", "print('x'*1000000)"], self.root, max_output=1024)
        out, _ = ds.run_process([sys.executable, "-c", "print('real process')"], self.root)
        self.assertEqual(out.strip(), b"real process")

    @unittest.skipIf(os.name == "nt", "POSIX process tree assertion; Windows requires real-machine test")
    def test_real_cancellation_kills_process_tree(self):
        cancel = threading.Event()
        timer = threading.Timer(0.25, cancel.set)
        timer.start()
        try:
            self.error("CANCELLED", ds.run_process, [sys.executable, "-c", "import subprocess,sys,time,pathlib;p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(20)']);pathlib.Path('child.pid').write_text(str(p.pid));time.sleep(20)"], self.root, cancel=cancel)
        finally:
            timer.cancel()
            timer.join()
        child = int((self.root / "child.pid").read_text())
        state = Path(f"/proc/{child}/stat")
        self.assertTrue(not state.exists() or state.read_text().split()[2] == "Z")

    @unittest.skipIf(os.name == "nt", "POSIX process-group regression; Windows requires real-machine test")
    def test_cancellation_kills_child_that_ignores_term_after_parent_exits(self):
        cancel = threading.Event()
        timer = threading.Timer(0.25, cancel.set)
        timer.start()
        command = (
            "import os,signal,time,pathlib; "
            "child=os.fork(); "
            "(signal.signal(signal.SIGTERM,signal.SIG_IGN),time.sleep(20)) if child==0 else "
            "(pathlib.Path('stubborn-child.pid').write_text(str(child)),signal.signal(signal.SIGTERM,lambda *_:os._exit(0)),time.sleep(20))"
        )
        try:
            self.error("CANCELLED", ds.run_process, [sys.executable, "-c", command], self.root, cancel=cancel)
        finally:
            timer.cancel()
            timer.join()
        child = int((self.root / "stubborn-child.pid").read_text())
        state = Path(f"/proc/{child}/stat")
        self.assertTrue(not state.exists() or state.read_text().split()[2] == "Z")

    @unittest.skipUnless(shutil.which("libreoffice") and shutil.which("pdftoppm"), "Requires real LibreOffice and Poppler")
    def test_real_linux_office_render_and_pdf_preview(self):
        ds.pptx_create(self.scope, "slides.pptx", [{"title": "Actual slides", "body": "Rendered evidence"}])
        for source in ("source.docx", "source.xlsx", "slides.pptx"):
            output = source + ".pdf"
            ds.convert(self.scope, source, output, "libreoffice")
            report = ds.verify(self.scope, output)
            self.assertGreater(report["pages"], 0)
            self.assertTrue(report["text"].strip())
        ds.preview_pdf(self.scope, "slides.pptx.pdf", "preview.png")
        from PIL import Image
        with Image.open(self.root / "preview.png") as image:
            self.assertEqual(image.format, "PNG")
            self.assertEqual(max(image.size), 1600)
        self.assertFalse(any(self.root.glob(".document-run-*")))
        if shutil.which("tesseract") is None:
            self.error("DEPENDENCY_MISSING", ds.ocr_image, self.scope, "preview.png")


if __name__ == "__main__":
    unittest.main(verbosity=2)
