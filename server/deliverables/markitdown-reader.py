"""Read a bounded local byte stream without enabling remote converters or plugins."""

import io
import json
import sys
from importlib.metadata import version

from markitdown import MarkItDown, StreamInfo
from markitdown.converters import (
    CsvConverter, DocxConverter, HtmlConverter, PdfConverter,
    PlainTextConverter, PptxConverter, XlsxConverter,
)


def no_network(event, _arguments):
    if event.startswith("socket."):
        raise PermissionError("Document conversion cannot access the network")


def main():
    sys.addaudithook(no_network)
    extension = sys.argv[1]
    converters = {
        ".md": PlainTextConverter, ".txt": PlainTextConverter, ".tsv": PlainTextConverter,
        ".html": HtmlConverter, ".csv": CsvConverter, ".docx": DocxConverter,
        ".pptx": PptxConverter, ".xlsx": XlsxConverter, ".pdf": PdfConverter,
    }
    if extension not in converters:
        raise ValueError("Unsupported document format")
    limit = 16 * 1024 * 1024
    data = sys.stdin.buffer.read(limit + 1)
    if not data or len(data) > limit:
        raise ValueError("Document exceeds input limit")
    if extension in {".md", ".txt", ".tsv", ".html", ".csv"} and b"\x00" in data:
        raise ValueError("Expected a text document")
    client = MarkItDown(enable_builtins=False, enable_plugins=False)
    client.register_converter(converters[extension]())
    markdown = client.convert_stream(
        io.BytesIO(data), stream_info=StreamInfo(extension=extension, mimetype="text/plain" if extension == ".tsv" else None)
    ).markdown
    pages = None
    if extension == ".pdf":
        from pdfminer.pdfpage import PDFPage

        pages = sum(1 for _ in PDFPage.get_pages(io.BytesIO(data)))
    sys.stdout.buffer.write(json.dumps(
        {"text": markdown, "pageCount": pages, "version": version("markitdown")},
        ensure_ascii=False
    ).encode("utf-8"))


if __name__ == "__main__":
    main()
