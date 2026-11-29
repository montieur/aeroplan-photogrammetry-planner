# -*- coding: utf-8 -*-
"""Valida PDF AeroPlan_Plano_* (limite municipal único)."""
import sys
from pathlib import Path

try:
    import pypdf
except ImportError:
    print("pip install pypdf")
    sys.exit(1)

default = Path.home() / "Downloads" / "AeroPlan_Plano_exemplo.pdf"
pdf_path = Path(sys.argv[1]) if len(sys.argv) > 1 else default

if not pdf_path.is_file():
    print("PDF não encontrado:", pdf_path)
    sys.exit(1)

reader = pypdf.PdfReader(str(pdf_path))
pages = len(reader.pages)
producer = (reader.metadata or {}).get("/Producer", "")

print("Ficheiro:", pdf_path)
print("Páginas:", pages)
print("Producer:", producer)

ok = True
if "pdf-lib" in str(producer):
    print("FALHA: PDF antigo (pdf-lib + blocos html2pdf) — conteúdo no canto.")
    ok = False
if pages > 3:
    print(f"FALHA: {pages} páginas — limite único deve ter 1 página.")
    ok = False

for i, pg in enumerate(reader.pages[:5]):
    c = pg.get_contents()
    data = c.get_data() if c else b""
    mb = pg.mediabox
    print(f"  Pág {i+1}: {float(mb.width):.0f}×{float(mb.height):.0f} pt, stream {len(data)} B")

if ok:
    print("OK: estrutura compatível com plano municipal único.")
else:
    print("Regenerar: Planeamento de Voo > Area de levantamento > KML > Exportar PDF (Ctrl+F5 antes).")
sys.exit(0 if ok else 2)
