"""Format core, used by the release-reviewed host_adapter.py and standalone tests.

Caller supplies an explicitly authorised test root. This is an application boundary,
not an OS sandbox; use an isolated account for documents from untrusted sources.
"""
from __future__ import annotations

import argparse
import errno
import hashlib
import importlib
import io
import json
import math
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from xml.etree import ElementTree
from xml.parsers import expat


class DocumentError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def check(cancel=None):
    if cancel is not None and cancel.is_set():
        raise DocumentError("CANCELLED", "Document operation cancelled")


def dependency(module):
    try:
        return importlib.import_module(module)
    except ModuleNotFoundError as exc:
        raise DocumentError("DEPENDENCY_MISSING", f"Missing {module}; install the pinned requirements.lock in a separate environment") from exc


def output_format(path, suffix):
    if not isinstance(path, str) or Path(path).suffix.lower() != suffix:
        raise DocumentError("INVALID_INPUT", f"Output filename must use {suffix}")


def read_staged(path, *, cancel=None):
    """Read converter output only after checking its type and bounded size."""
    check(cancel)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError as exc:
        raise DocumentError("CONVERSION_FAILED", "Converter produced no output") from exc
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise DocumentError("UNSAFE_OUTPUT", "Converter output may not be a symbolic link") from exc
        raise
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise DocumentError("UNSAFE_OUTPUT", "Converter output must be a regular file")
        if info.st_size > Scope.max_file_bytes:
            raise DocumentError("LIMIT", "Converter output exceeded 32 MiB")
        data = stream.read(Scope.max_file_bytes + 1)
    if len(data) > Scope.max_file_bytes:
        raise DocumentError("LIMIT", "Converter output exceeded 32 MiB")
    check(cancel)
    return data


class Scope:
    """Explicit read/write root used only by this independent backend."""
    max_file_bytes = 32 * 1024 * 1024

    def __init__(self, root, *, write=False):
        candidate = Path(root).absolute()
        for part in (candidate, *candidate.parents):
            if part.is_symlink() or getattr(part, "is_junction", lambda: False)():
                raise DocumentError("PATH_DENIED", "Authorised root must not traverse links")
        self.root = candidate.resolve(strict=True)
        if not self.root.is_dir():
            raise DocumentError("PATH_DENIED", "Authorised root must be a directory")
        self.write = write

    def path(self, relative, *, output=False):
        if not isinstance(relative, str) or not relative or len(relative) > 220 or "\\" in relative:
            raise DocumentError("PATH_DENIED", "Use a nonempty relative POSIX path")
        parts = relative.split("/")
        if PureWindowsPath(relative).is_absolute() or PurePosixPath(relative).is_absolute():
            raise DocumentError("PATH_DENIED", "Absolute paths are not accepted")
        for segment in parts:
            if segment in ("", ".", "..") or re.search(r'[<>:"|?*\x00-\x1f]', segment) or segment.endswith((".", " ")) or re.match(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", segment, re.I):
                raise DocumentError("PATH_DENIED", "Unsafe path component")
        target = self.root
        for index, segment in enumerate(parts):
            target = target / segment
            if target.is_symlink() or getattr(target, "is_junction", lambda: False)():
                raise DocumentError("PATH_DENIED", "Symlinks and junctions are not accepted")
            if index < len(parts) - 1 and not target.is_dir():
                raise DocumentError("PATH_DENIED", "Parent directory must already exist")
        if output:
            if not self.write:
                raise DocumentError("WRITE_DENIED", "Output root has no write grant")
            if target.exists():
                raise DocumentError("CONFLICT", "Output already exists; originals are never overwritten")
        elif not target.is_file() or target.stat().st_size > self.max_file_bytes:
            raise DocumentError("INVALID_INPUT", "Input must be a regular file of at most 32 MiB")
        return target

    def read(self, relative, *, cancel=None):
        check(cancel)
        target = self.path(relative)
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        fd = os.open(target, flags)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise DocumentError("INVALID_INPUT", "Input is not a regular file")
            data = stream.read(self.max_file_bytes + 1)
        if len(data) > self.max_file_bytes:
            raise DocumentError("LIMIT", "Input exceeded 32 MiB")
        check(cancel)
        return data

    def save(self, relative, data, *, cancel=None):
        check(cancel)
        if len(data) > self.max_file_bytes:
            raise DocumentError("LIMIT", "Output exceeded 32 MiB")
        target = self.path(relative, output=True)
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        try:
            fd = os.open(target, flags, 0o600)
        except FileExistsError as exc:
            raise DocumentError("CONFLICT", "Output appeared concurrently; nothing overwritten") from exc
        try:
            with os.fdopen(fd, "wb") as stream:
                for offset in range(0, len(data), 65536):
                    check(cancel)
                    stream.write(data[offset:offset + 65536])
            check(cancel)
        except BaseException:
            target.unlink(missing_ok=True)
            raise
        return {"path": relative, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def office_xml(raw):
    """Reject declarations in the XML parser, before any entity is expanded.

    Expat handles the byte encoding/BOM itself; byte-string searches would miss
    UTF-16 declarations. A second tree parse is safe after this DTD-free pass.
    """
    parser = expat.ParserCreate()

    def reject_declaration(*_):
        raise DocumentError("UNSAFE_DOCUMENT", "XML DTD/entities are unsupported")

    parser.StartDoctypeDeclHandler = reject_declaration
    parser.EntityDeclHandler = reject_declaration
    parser.ExternalEntityRefHandler = reject_declaration
    parser.Parse(raw, True)
    return ElementTree.fromstring(raw)


def active_office_declaration(value, *, relationship=False):
    normalized = value.casefold()
    if any(marker in normalized for marker in ("vba", "macroenabled", "activex", "oleobject")):
        return True
    return relationship and normalized.rsplit("/", 1)[-1] in {"control", "ctrlprop", "package", "customui", "customui14"}


def unsafe_document_field(value):
    return re.search(r"[\[\]|]|https?:|file:|(?:WEBSERVICE|HYPERLINK|RTD|CALL|REGISTER|IMAGE|DDE(?:AUTO)?|INCLUDETEXT|INCLUDEPICTURE|LINK|DATABASE|RD)\s*(?:\(|\s)", value, re.I) is not None


def inspect_package(data):
    """Reject archive expansion abuse, active Office content and external relations."""
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            total = 0
            names = set()
            for entry in archive.infolist():
                path = entry.filename
                if path.startswith(("/", "\\")) or "\\" in path or ":" in path or any(p in ("..", ".") for p in path.split("/")):
                    raise DocumentError("UNSAFE_DOCUMENT", "Unsafe archive path")
                if path.casefold() in names or len(names) >= 2000:
                    raise DocumentError("LIMIT", "Duplicate or excessive archive entries")
                names.add(path.casefold())
                total += entry.file_size
                if total > 64 * 1024 * 1024 or entry.file_size > 16 * 1024 * 1024 or entry.file_size > max(entry.compress_size, 1) * 200:
                    raise DocumentError("LIMIT", "Document archive expansion limit exceeded")
                mode = entry.external_attr >> 16
                if stat.S_ISLNK(mode) or entry.flag_bits & 1:
                    raise DocumentError("UNSAFE_DOCUMENT", "Links and encrypted ZIP entries are unsupported")
                lower = path.lower()
                if any(word in lower for word in ("vbaproject", "activex/", "embeddings/")):
                    raise DocumentError("UNSAFE_DOCUMENT", "Macros, ActiveX and embedded executables are unsupported")
                if lower.endswith((".xml", ".rels")):
                    raw = archive.read(entry)
                    root = office_xml(raw)
                    if lower.endswith(".rels") and any(node.attrib.get("TargetMode", "").lower() == "external" or re.search(r"^[A-Za-z][A-Za-z0-9+.-]*:|^//", node.attrib.get("Target", "")) for node in root.iter()):
                        raise DocumentError("UNSAFE_DOCUMENT", "External document relationships are unsupported")
                    for node in root.iter():
                        if active_office_declaration(node.attrib.get("ContentType", "")) or lower.endswith(".rels") and active_office_declaration(node.attrib.get("Type", ""), relationship=True):
                            raise DocumentError("UNSAFE_DOCUMENT", "Office content types and relationships may not declare macros, controls or embedded objects")
                        fields = [node.text or ""] if node.tag.rsplit("}", 1)[-1] in ("f", "definedName", "instrText") else []
                        # Simple Word fields store instructions in w:instr;
                        # complex fields store them in instrText element text.
                        fields.extend(value for key, value in node.attrib.items() if key.rsplit("}", 1)[-1] == "instr")
                        if any(unsafe_document_field(value) for value in fields):
                            raise DocumentError("UNSAFE_DOCUMENT", "External or executable document fields are unsupported")
            return {"parts": len(names), "expandedBytes": total}
    except (zipfile.BadZipFile, ElementTree.ParseError, expat.ExpatError) as exc:
        raise DocumentError("INVALID_INPUT", "Malformed Office/EPUB archive") from exc


def pdf_reader(data):
    lib = dependency("pypdf")
    try:
        reader = lib.PdfReader(io.BytesIO(data), strict=True)
        if reader.is_encrypted:
            raise DocumentError("UNSUPPORTED", "Encrypted PDFs require a separate authorised workflow")
        blocked = {"/JS", "/JavaScript", "/AA", "/Launch", "/EmbeddedFiles", "/XFA", "/RichMedia", "/URI", "/GoToR", "/SubmitForm", "/ImportData", "/GoToE", "/Rendition", "/Sound", "/Movie"}
        seen = set()
        stack = [reader.trailer]
        visited = 0
        while stack:
            item = stack.pop()
            if hasattr(item, "get_object"):
                key = (getattr(item, "idnum", None), getattr(item, "generation", None))
                if key[0] is not None:
                    if key in seen:
                        continue
                    seen.add(key)
                item = item.get_object()
            visited += 1
            if visited > 200000:
                raise DocumentError("LIMIT", "PDF object count exceeded")
            if isinstance(item, dict):
                if blocked.intersection(map(str, item)) or str(item.get("/S")) in blocked:
                    raise DocumentError("UNSAFE_DOCUMENT", "PDF active content and external actions are unsupported")
                if "/OpenAction" in item:
                    action = item["/OpenAction"].get_object()
                    # LibreOffice emits an initial internal page/zoom destination.
                    if not isinstance(action, (list, tuple)) and not (isinstance(action, dict) and str(action.get("/S")) == "/GoTo"):
                        raise DocumentError("UNSAFE_DOCUMENT", "Only internal page destinations are accepted as PDF open actions")
                stack.extend(item.values())
            elif isinstance(item, (list, tuple)):
                stack.extend(item)
        if len(reader.pages) > 1000:
            raise DocumentError("LIMIT", "PDF page count exceeded 1000")
        return reader
    except DocumentError:
        raise
    except Exception as exc:
        raise DocumentError("INVALID_INPUT", "PDF could not be parsed") from exc


def pdf_bytes(writer):
    stream = io.BytesIO()
    writer.write(stream)
    return stream.getvalue()


def pdf_extract(scope, source, output, pages, *, cancel=None):
    output_format(output, ".pdf")
    reader = pdf_reader(scope.read(source, cancel=cancel))
    if not isinstance(pages, list) or not pages or len(pages) > 1000 or any(type(p) is not int or not 1 <= p <= len(reader.pages) for p in pages):
        raise DocumentError("INVALID_INPUT", "pages must contain valid 1-based PDF page numbers")
    writer = dependency("pypdf").PdfWriter()
    for number in pages:
        check(cancel)
        writer.add_page(reader.pages[number - 1])
    return scope.save(output, pdf_bytes(writer), cancel=cancel)


def pdf_merge(scope, sources, output, *, cancel=None):
    output_format(output, ".pdf")
    if not isinstance(sources, list) or not 1 <= len(sources) <= 50:
        raise DocumentError("INVALID_INPUT", "Merge accepts 1 to 50 PDF inputs")
    writer = dependency("pypdf").PdfWriter()
    for source in sources:
        check(cancel)
        reader = pdf_reader(scope.read(source, cancel=cancel))
        if len(writer.pages) + len(reader.pages) > 1000:
            raise DocumentError("LIMIT", "Merged PDF exceeds 1000 pages")
        for page in reader.pages:
            check(cancel)
            writer.add_page(page)
    return scope.save(output, pdf_bytes(writer), cancel=cancel)


def pdf_split(scope, source, outputs, *, cancel=None):
    reader = pdf_reader(scope.read(source, cancel=cancel))
    if not isinstance(outputs, list) or len(outputs) != len(reader.pages) or any(not isinstance(path, str) for path in outputs) or len(set(outputs)) != len(outputs):
        raise DocumentError("INVALID_INPUT", "Provide one distinct output filename for each page")
    for output in outputs:
        output_format(output, ".pdf")
        scope.path(output, output=True)
    created = []
    try:
        for index, output in enumerate(outputs):
            check(cancel)
            writer = dependency("pypdf").PdfWriter()
            writer.add_page(reader.pages[index])
            result = scope.save(output, pdf_bytes(writer), cancel=cancel)
            created.append(result)
        return {"files": created}
    except BaseException:
        for item in created:
            (scope.root / item["path"]).unlink(missing_ok=True)
        raise


def pdf_annotate(scope, source, output, page, text, *, cancel=None):
    output_format(output, ".pdf")
    reader = pdf_reader(scope.read(source, cancel=cancel))
    if type(page) is not int or not 1 <= page <= len(reader.pages) or not isinstance(text, str) or not 1 <= len(text) <= 10000:
        raise DocumentError("INVALID_INPUT", "Annotation needs a valid 1-based page and 1..10000 text characters")
    writer = dependency("pypdf").PdfWriter()
    writer.append(reader)
    annotations = dependency("pypdf.annotations")
    writer.add_annotation(page - 1, annotations.Text(rect=(10, 10, 30, 30), text=text))
    return scope.save(output, pdf_bytes(writer), cancel=cancel)


def _paragraphs(document):
    yield from document.paragraphs
    for table in document.tables:
        for row in table.rows:
            for cell in row.cells:
                yield from _paragraphs(cell)


def _replace_paragraph(paragraph, replacements):
    # Reverse span edits preserve existing run properties outside each replacement.
    runs = paragraph.runs
    original = "".join(run.text for run in runs)
    pattern = re.compile("|".join(re.escape(k) for k in sorted(replacements, key=len, reverse=True)))
    matches = list(pattern.finditer(original))
    for match in reversed(matches):
        start, end = match.span()
        offsets = []
        position = 0
        for run in runs:
            offsets.append((position, position + len(run.text)))
            position += len(run.text)
        first = next(i for i, (a, b) in enumerate(offsets) if a <= start < b)
        last = next(i for i, (a, b) in enumerate(offsets) if a < end <= b)
        prefix = runs[first].text[:start - offsets[first][0]]
        suffix = runs[last].text[end - offsets[last][0]:]
        runs[first].text = prefix + replacements[match.group()] + (suffix if first == last else "")
        if first != last:
            for index in range(first + 1, last):
                runs[index].text = ""
            runs[last].text = suffix
    return len(matches)


def docx_template(scope, source, output, replacements, *, cancel=None):
    output_format(output, ".docx")
    if not isinstance(replacements, dict) or not 1 <= len(replacements) <= 100 or any(not isinstance(k, str) or not k or not isinstance(v, str) or len(k) + len(v) > 20000 for k, v in replacements.items()):
        raise DocumentError("INVALID_INPUT", "Provide up to 100 nonempty text replacement keys")
    raw = scope.read(source, cancel=cancel)
    inspect_package(raw)
    document = dependency("docx").Document(io.BytesIO(raw))
    replaced = 0
    for paragraph in _paragraphs(document):
        check(cancel)
        replaced += _replace_paragraph(paragraph, replacements)
    stream = io.BytesIO()
    document.save(stream)
    return {**scope.save(output, stream.getvalue(), cancel=cancel), "replacements": replaced}


def xlsx_update(scope, source, output, sheet, cells, table=None, *, cancel=None):
    output_format(output, ".xlsx")
    raw = scope.read(source, cancel=cancel)
    inspect_package(raw)
    lib = dependency("openpyxl")
    workbook = lib.load_workbook(io.BytesIO(raw), keep_links=False)
    try:
        if not isinstance(sheet, str) or sheet not in workbook.sheetnames or not isinstance(cells, list) or len(cells) > 10000 or any(not isinstance(edit, dict) for edit in cells):
            raise DocumentError("INVALID_INPUT", "Existing sheet and up to 10000 cell changes required")
        if table is not None and not isinstance(table, dict):
            raise DocumentError("INVALID_INPUT", "Table must be an object")
        worksheet = workbook[sheet]
        for edit in cells:
            check(cancel)
            coordinate = edit.get("cell", "")
            if not re.fullmatch(r"[A-Z]{1,3}[1-9][0-9]{0,6}", coordinate):
                raise DocumentError("INVALID_INPUT", "Invalid XLSX cell reference")
            cell = worksheet[coordinate]
            if cell.row > 1048576 or cell.column > 16384:
                raise DocumentError("INVALID_INPUT", "XLSX cell outside Excel dimensions")
            value = edit.get("value")
            if value is not None and not isinstance(value, (str, int, float, bool)):
                raise DocumentError("INVALID_INPUT", "Cell values must be scalar")
            if isinstance(value, float) and not math.isfinite(value):
                raise DocumentError("INVALID_INPUT", "Nonfinite XLSX number")
            # DDE, external workbook references and executable/network formulas.
            if isinstance(value, str) and value.startswith("=") and (re.search(r"[\[\]|!]|https?:|file:|(?:WEBSERVICE|HYPERLINK|RTD|CALL|REGISTER|IMAGE)\s*\(", value, re.I)):
                raise DocumentError("UNSAFE_DOCUMENT", "External or executable formulas are unsupported")
            cell.value = value
            if "numberFormat" in edit:
                if not isinstance(edit["numberFormat"], str) or len(edit["numberFormat"]) > 100:
                    raise DocumentError("INVALID_INPUT", "Invalid number format")
                cell.number_format = edit["numberFormat"]
            if "bold" in edit:
                if type(edit["bold"]) is not bool:
                    raise DocumentError("INVALID_INPUT", "bold must be boolean")
                from copy import copy
                font = copy(cell.font)
                font.bold = edit["bold"]
                cell.font = font
        if table is not None:
            from openpyxl.worksheet.table import Table, TableStyleInfo
            name, ref = table.get("name", ""), table.get("ref", "")
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,50}", name) or not re.fullmatch(r"[A-Z]{1,3}[1-9][0-9]{0,6}:[A-Z]{1,3}[1-9][0-9]{0,6}", ref):
                raise DocumentError("INVALID_INPUT", "Invalid table name or range")
            if name in worksheet.tables:
                worksheet.tables[name].ref = ref
            else:
                item = Table(displayName=name, ref=ref)
                item.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
                worksheet.add_table(item)
        stream = io.BytesIO()
        workbook.save(stream)
        return {**scope.save(output, stream.getvalue(), cancel=cancel), "formulaEvaluation": "not-performed; use an Office renderer"}
    finally:
        workbook.close()


def pptx_create(scope, output, slides, *, cancel=None):
    output_format(output, ".pptx")
    if not isinstance(slides, list) or not 1 <= len(slides) <= 200:
        raise DocumentError("INVALID_INPUT", "Provide 1 to 200 slides")
    deck = dependency("pptx").Presentation()
    for item in slides:
        check(cancel)
        if not isinstance(item, dict):
            raise DocumentError("INVALID_INPUT", "Each slide must be an object")
        title, body = item.get("title", ""), item.get("body", "")
        if not isinstance(title, str) or not isinstance(body, str) or len(title) + len(body) > 50000:
            raise DocumentError("INVALID_INPUT", "Slide title and body must be bounded strings")
        slide = deck.slides.add_slide(deck.slide_layouts[1])
        slide.shapes.title.text = title
        slide.placeholders[1].text = body
    stream = io.BytesIO()
    deck.save(stream)
    return scope.save(output, stream.getvalue(), cancel=cancel)


def pptx_edit(scope, source, output, slide, title, body, *, cancel=None):
    output_format(output, ".pptx")
    raw = scope.read(source, cancel=cancel)
    inspect_package(raw)
    deck = dependency("pptx").Presentation(io.BytesIO(raw))
    if type(slide) is not int or not 1 <= slide <= len(deck.slides) or not isinstance(title, str) or not isinstance(body, str) or len(title) + len(body) > 50000:
        raise DocumentError("INVALID_INPUT", "Invalid slide edit")
    target = deck.slides[slide - 1]
    if target.shapes.title is None or 1 not in {p.placeholder_format.idx for p in target.placeholders}:
        raise DocumentError("UNSUPPORTED", "Slide must contain title and body placeholders")
    target.shapes.title.text = title
    target.placeholders[1].text = body
    stream = io.BytesIO()
    deck.save(stream)
    return scope.save(output, stream.getvalue(), cancel=cancel)


def verify(scope, source, *, cancel=None):
    data = scope.read(source, cancel=cancel)
    suffix = Path(source).suffix.lower()
    report = {"path": source, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(), "format": suffix[1:]}
    if suffix == ".pdf":
        reader = pdf_reader(data)
        texts = []
        for page in reader.pages:
            check(cancel)
            texts.append((page.extract_text() or "")[:10000])
        report.update(pages=len(reader.pages), text="\n".join(texts)[:100000], annotations=sum(len(p.get("/Annots", [])) for p in reader.pages))
    elif suffix in (".docx", ".xlsx", ".pptx"):
        report.update(inspect_package(data))
        if suffix == ".docx":
            document = dependency("docx").Document(io.BytesIO(data))
            report.update(paragraphs=len(document.paragraphs), tables=len(document.tables), text="\n".join(p.text for p in _paragraphs(document))[:100000])
        elif suffix == ".xlsx":
            book = dependency("openpyxl").load_workbook(io.BytesIO(data), read_only=True, keep_links=False)
            try:
                report["sheets"] = [{"name": s.title, "rows": s.max_row, "columns": s.max_column} for s in book]
                report["formulaEvaluation"] = "not-performed"
            finally:
                book.close()
        else:
            deck = dependency("pptx").Presentation(io.BytesIO(data))
            report.update(slides=len(deck.slides), text="\n".join(shape.text for slide in deck.slides for shape in slide.shapes if shape.has_text_frame)[:100000])
    elif suffix in (".md", ".html", ".txt"):
        report["text"] = data.decode("utf-8")[:100000]
    elif suffix == ".epub":
        report.update(inspect_package(data))
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if archive.read("mimetype") != b"application/epub+zip":
                raise DocumentError("INVALID_INPUT", "Invalid EPUB mimetype")
    else:
        raise DocumentError("UNSUPPORTED", "Unsupported document format")
    return report


def executable(name):
    found = shutil.which(name)
    if not found:
        raise DocumentError("DEPENDENCY_MISSING", f"Missing executable {name}; see DEPENDENCIES.md, no automatic installation is performed")
    return found


def _stop_process(process):
    if os.name == "nt":
        if process.poll() is not None:
            return
        # Best-effort owned process tree cleanup without invoking a shell.
        subprocess.run(["taskkill.exe", "/PID", str(process.pid), "/T", "/F"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
    else:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            process.wait(timeout=5)
            return
        # Keep the session leader unreaped while descendants receive a grace
        # period. Its PID therefore still anchors the process-group ID even if
        # the leader exits before a child that ignores SIGTERM.
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            if hasattr(os, "waitid") and hasattr(os, "WNOWAIT"):
                status = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                exited = status is not None and status.si_pid != 0
            else:
                exited = process.poll() is not None
            if not exited:
                time.sleep(0.02)
                continue
            time.sleep(max(0, deadline - time.monotonic()))
            break
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    process.wait(timeout=5)


def run_process(argv, cwd, *, cancel=None, timeout=30, max_output=1024 * 1024):
    """Fixed-argument converter runner. Streams limited output and owns its tree."""
    check(cancel)
    env = {key: value for key, value in os.environ.items() if key.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG", "LC_ALL"}}
    # All converter profile/cache files stay inside its authorised staging directory.
    env.update(HOME=str(cwd), USERPROFILE=str(cwd), XDG_CACHE_HOME=str(Path(cwd) / "cache"), TMPDIR=str(cwd), TEMP=str(cwd), TMP=str(cwd))
    options = {"start_new_session": True} if os.name != "nt" else {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    try:
        process = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **options)
    except FileNotFoundError as exc:
        raise DocumentError("DEPENDENCY_MISSING", "Configured executable not found") from exc
    chunks = [bytearray(), bytearray()]
    too_large = threading.Event()

    def drain(pipe, target):
        try:
            while True:
                chunk = pipe.read(65536)
                if not chunk:
                    return
                if len(target) + len(chunk) > max_output:
                    too_large.set()
                    return
                target.extend(chunk)
        finally:
            pipe.close()

    readers = [threading.Thread(target=drain, args=(pipe, target), daemon=True) for pipe, target in zip((process.stdout, process.stderr), chunks)]
    for reader in readers:
        reader.start()
    deadline = time.monotonic() + timeout
    returncode = None
    try:
        while True:
            check(cancel)
            if too_large.is_set():
                raise DocumentError("LIMIT", "Converter output limit exceeded")
            if time.monotonic() >= deadline:
                raise DocumentError("TIMEOUT", "Converter timed out")
            if os.name == "nt" or not (hasattr(os, "waitid") and hasattr(os, "WNOWAIT")):
                returncode = process.poll()
            else:
                status = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                if status is not None and status.si_pid != 0:
                    returncode = status.si_status if status.si_code == os.CLD_EXITED else 128 + status.si_status
            if returncode is not None:
                break
            time.sleep(0.02)
        for reader in readers:
            reader.join(timeout=2)
        check(cancel)
        if too_large.is_set():
            raise DocumentError("LIMIT", "Converter output limit exceeded")
        if returncode:
            raise DocumentError("CONVERSION_FAILED", f"Converter exited with status {returncode}")
        return bytes(chunks[0]), bytes(chunks[1])
    finally:
        _stop_process(process)
        for reader in readers:
            reader.join(timeout=2)


def convert(scope, source, output, engine="pandoc", *, cancel=None):
    raw = scope.read(source, cancel=cancel)
    source_ext, output_ext = Path(source).suffix.lower(), Path(output).suffix.lower()
    scope.path(output, output=True)
    if source_ext in (".docx", ".xlsx", ".pptx", ".epub"):
        inspect_package(raw)
    elif source_ext in (".md", ".html", ".txt"):
        if re.search(rb"(?:https?|file|ftp)://|<!DOCTYPE|<!ENTITY", raw, re.I):
            raise DocumentError("UNSAFE_DOCUMENT", "Conversion input may not reference network or local URI resources")
    elif source_ext == ".pdf":
        pdf_reader(raw)
    else:
        raise DocumentError("UNSUPPORTED", "Unsupported conversion source")
    with tempfile.TemporaryDirectory(prefix=".document-run-", dir=scope.root) as staging_name:
        staging = Path(staging_name)
        staged_source = staging / ("input" + source_ext)
        staged_source.write_bytes(raw)
        if engine == "libreoffice":
            if source_ext not in (".docx", ".xlsx", ".pptx") or output_ext != ".pdf":
                raise DocumentError("UNSUPPORTED", "LibreOffice adapter supports DOCX/XLSX/PPTX to PDF")
            profile = (staging / "profile").as_uri()
            run_process([executable("libreoffice"), "-env:UserInstallation=" + profile, "--headless", "--nologo", "--nodefault", "--norestore", "--convert-to", "pdf", "--outdir", str(staging), str(staged_source)], staging, cancel=cancel, timeout=60)
            result = staging / "input.pdf"
            data = read_staged(result, cancel=cancel)
            pdf_reader(data)
        elif engine == "pandoc":
            if source_ext not in (".md", ".html", ".epub", ".docx") or output_ext not in (".md", ".html", ".epub", ".docx"):
                raise DocumentError("UNSUPPORTED", "Pandoc adapter supports Markdown/HTML/EPUB/DOCX")
            result = staging / ("output" + output_ext)
            run_process([executable("pandoc"), "--sandbox", str(staged_source), "--output", str(result)], staging, cancel=cancel)
            if not result.is_file():
                raise DocumentError("CONVERSION_FAILED", "Converter produced no output")
            data = read_staged(result, cancel=cancel)
            if output_ext in (".epub", ".docx"):
                inspect_package(data)
        elif engine == "markitdown":
            if output_ext != ".md":
                raise DocumentError("UNSUPPORTED", "MarkItDown adapter outputs Markdown only")
            data, _ = run_process([executable("markitdown"), str(staged_source)], staging, cancel=cancel)
        else:
            raise DocumentError("UNSUPPORTED", "Unknown conversion engine")
        return scope.save(output, data, cancel=cancel)


def preview_pdf(scope, source, output, page=1, *, cancel=None):
    data = scope.read(source, cancel=cancel)
    reader = pdf_reader(data)
    if type(page) is not int or not 1 <= page <= len(reader.pages) or Path(output).suffix.lower() != ".png":
        raise DocumentError("INVALID_INPUT", "Preview needs a valid PDF page and PNG output")
    scope.path(output, output=True)
    with tempfile.TemporaryDirectory(prefix=".document-run-", dir=scope.root) as staging_name:
        staging = Path(staging_name)
        input_path = staging / "input.pdf"
        input_path.write_bytes(data)
        run_process([executable("pdftoppm"), "-f", str(page), "-l", str(page), "-singlefile", "-scale-to", "1600", "-png", str(input_path), str(staging / "preview")], staging, cancel=cancel)
        result = read_staged(staging / "preview.png", cancel=cancel)
        if not result.startswith(b"\x89PNG\r\n\x1a\n"):
            raise DocumentError("CONVERSION_FAILED", "Renderer produced no PNG")
        return scope.save(output, result, cancel=cancel)


def ocr_image(scope, source, *, cancel=None):
    if not scope.write:
        raise DocumentError("WRITE_DENIED", "OCR staging requires an explicitly writable test root")
    data = scope.read(source, cancel=cancel)
    if not data.startswith((b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")):
        raise DocumentError("INVALID_INPUT", "OCR accepts PNG or JPEG images, render PDF pages first")
    image_lib = dependency("PIL.Image")
    try:
        with image_lib.open(io.BytesIO(data)) as image:
            if image.format not in ("PNG", "JPEG") or image.width < 1 or image.height < 1 or image.width * image.height > 50_000_000:
                raise DocumentError("LIMIT", "OCR image must contain at most 50 megapixels")
            image.verify()
    except DocumentError:
        raise
    except Exception as exc:
        raise DocumentError("INVALID_INPUT", "OCR input is not a valid PNG or JPEG image") from exc
    with tempfile.TemporaryDirectory(prefix=".document-run-", dir=scope.root) as staging_name:
        staging = Path(staging_name)
        source_path = staging / ("input.png" if data.startswith(b"\x89PNG") else "input.jpg")
        source_path.write_bytes(data)
        stdout, _ = run_process([executable("tesseract"), str(source_path), "stdout"], staging, cancel=cancel)
    return {"text": stdout.decode("utf-8", errors="replace"), "engine": "tesseract"}


def delivery_manifest(scope, outputs, sources, *, cancel=None):
    """Real hashes and structure for a future delivery bridge; no fabricated IDs."""
    if not isinstance(outputs, list) or not 1 <= len(outputs) <= 50 or not isinstance(sources, list) or len(sources) > 50:
        raise DocumentError("INVALID_INPUT", "Provide 1..50 outputs and at most 50 source files")
    provenance = []
    for source in sources:
        data = scope.read(source, cancel=cancel)
        provenance.append({"path": source, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()})
    return {"registration": "not-registered; SDK v1 has no attachment/deliverable bridge", "sources": provenance, "artifacts": [verify(scope, output, cancel=cancel) for output in outputs]}


OPERATIONS = {"pdf_extract": pdf_extract, "pdf_merge": pdf_merge, "pdf_split": pdf_split, "pdf_annotate": pdf_annotate, "docx_template": docx_template, "xlsx_update": xlsx_update, "pptx_create": pptx_create, "pptx_edit": pptx_edit, "verify": verify, "convert": convert, "preview_pdf": preview_pdf, "ocr_image": ocr_image, "delivery_manifest": delivery_manifest}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, help="Explicit authorised test root, never read host configuration")
    parser.add_argument("--write", action="store_true", help="Explicitly grant output creation within root")
    parser.add_argument("operation", choices=sorted(OPERATIONS))
    args = parser.parse_args()
    cancel = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: cancel.set())
    signal.signal(signal.SIGTERM, lambda *_: cancel.set())
    try:
        raw = sys.stdin.buffer.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise DocumentError("LIMIT", "Request exceeded 1 MiB")
        request = json.loads(raw)
        result = OPERATIONS[args.operation](Scope(args.root, write=args.write), **request, cancel=cancel)
        print(json.dumps({"ok": True, "result": result}, ensure_ascii=False, allow_nan=False))
        return 0
    except DocumentError as exc:
        print(json.dumps({"ok": False, "error": {"code": exc.code, "message": str(exc)}}))
        return 2
    except (ValueError, TypeError, OSError, KeyError) as exc:
        print(json.dumps({"ok": False, "error": {"code": "INVALID_INPUT", "message": type(exc).__name__}}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
