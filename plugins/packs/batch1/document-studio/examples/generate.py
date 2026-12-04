"""Generate reproducible small real artifacts into an empty, explicit test root."""
import argparse
import json
from pathlib import Path
import sys

PACKAGE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PACKAGE / "src"))
import document_studio as ds
from docx import Document
from openpyxl import Workbook
from pypdf import PdfWriter

parser = argparse.ArgumentParser()
parser.add_argument("--root", type=Path, required=True)
args = parser.parse_args()
args.root.mkdir(parents=True, exist_ok=False)
scope = ds.Scope(args.root, write=True)
document = Document()
document.add_heading("Evidence report", 0)
document.add_paragraph("Project: {{project}}. This example contains generated test data.")
document.save(scope.root / "template.docx")
book = Workbook()
book.active.title = "Results"
book.active.append(["Category", "Value"])
book.active.append(["A", 2])
book.active.append(["B", 4])
book.save(scope.root / "input.xlsx")
book.close()
writer = PdfWriter()
writer.add_blank_page(width=240, height=320)
writer.add_blank_page(width=360, height=400)
writer.write(scope.root / "input.pdf")
ds.docx_template(scope, "template.docx", "report.docx", {"{{project}}": "MaoQiu"})
ds.xlsx_update(scope, "input.xlsx", "results.xlsx", "Results", [{"cell": "B4", "value": "=SUM(B2:B3)", "bold": True}], {"name": "ResultsTable", "ref": "A1:B3"})
ds.pptx_create(scope, "presentation.pptx", [{"title": "Verified outputs", "body": "PDF / DOCX / XLSX / PPTX\nGenerated test data"}, {"title": "Limitations", "body": "SDK delivery bridge pending\nWindows rendering unverified"}])
ds.pdf_extract(scope, "input.pdf", "page.pdf", [2])
ds.pdf_annotate(scope, "page.pdf", "annotated.pdf", 1, "Page extracted and verified")
outputs = ["report.docx", "results.xlsx", "presentation.pptx", "page.pdf", "annotated.pdf"]
if __import__("shutil").which("libreoffice"):
    ds.convert(scope, "presentation.pptx", "presentation.pdf", "libreoffice")
    outputs.append("presentation.pdf")
    if __import__("shutil").which("pdftoppm"):
        ds.preview_pdf(scope, "presentation.pdf", "preview.png")
manifest = ds.delivery_manifest(scope, outputs, ["template.docx", "input.xlsx", "input.pdf"])
(scope.root / "verification.json").write_text(json.dumps(manifest, indent=2) + "\n")
print(json.dumps({"artifacts": outputs, "registration": manifest["registration"]}))
