# -*- coding: utf-8 -*-
"""Validação estática do módulo de planeamento (limite único + export PDF plano/clima)."""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP_JS = ROOT / "app.js"
INDEX_HTML = ROOT / "index.html"

REQUIRED_JS_SYMBOLS = [
    "extractAoiPolygonsFromGeojson",
    "mergeAoiFeaturesToSingle",
    "stats.singleAoiUpload",
    "renderSingleAoiPlanoPdfJs",
    "captureHighResMapForPdf",
    "buildClimateOnlyPdfHtmlString",
    "buildClimatePdfDownloadFilename",
    "buildClimatePdfFullSectionHtml",
    "exportOpts.climateOnly",
    "window.exportClimatePDF",
    "window.exportPDF",
]

REQUIRED_HTML_MARKERS = [
    "exportClimatePDF()",
    "PDF só climático",
    "Exportar PDF climático",
    "app.js?v=",  # versão de cache-busting varia a cada release
]


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def check_js() -> list[str]:
    errors: list[str] = []
    if not APP_JS.is_file():
        return [f"Ficheiro em falta: {APP_JS}"]
    text = read_text(APP_JS)
    for sym in REQUIRED_JS_SYMBOLS:
        if sym not in text:
            errors.append(f"app.js: símbolo em falta — {sym!r}")
    if "function buildMissionWeatherRowsForPdf" not in text:
        errors.append("app.js: buildMissionWeatherRowsForPdf corrompida ou ausente")
    if re.search(r"}\s+pdfOpts\s*=\s*pdfOpts", text):
        errors.append("app.js: corpo órfão após buildClimateOnlyPdfHtmlString (syntax risk)")
    return errors


def check_html() -> list[str]:
    errors: list[str] = []
    if not INDEX_HTML.is_file():
        return [f"Ficheiro em falta: {INDEX_HTML}"]
    text = read_text(INDEX_HTML)
    for marker in REQUIRED_HTML_MARKERS:
        if marker not in text:
            errors.append(f"index.html: marcador em falta — {marker!r}")
    return errors


def validate_pdf_file(pdf_path: Path, kind: str) -> list[str]:
    try:
        import pypdf
    except ImportError:
        return [f"pypdf não instalado — ignorando PDF {pdf_path.name}"]

    errors: list[str] = []
    if not pdf_path.is_file():
        return [f"PDF não encontrado: {pdf_path}"]

    reader = pypdf.PdfReader(str(pdf_path))
    pages = len(reader.pages)
    producer = str((reader.metadata or {}).get("/Producer", ""))

    if kind == "plano":
        if "pdf-lib" in producer.lower():
            errors.append(f"{pdf_path.name}: producer pdf-lib (export antigo por blocos)")
        if pages > 3:
            errors.append(f"{pdf_path.name}: {pages} páginas — limite único espera ~1 página")
    elif kind == "clima":
        name = pdf_path.name
        if not name.startswith("AeroPlan_Clima_"):
            errors.append(f"{name}: nome deve começar por AeroPlan_Clima_")
        if pages < 1:
            errors.append(f"{name}: PDF vazio")
        if pages > 40:
            errors.append(f"{name}: {pages} páginas — relatório climático demasiado longo")
        if "pdf-lib" in producer.lower():
            errors.append(
                f"{name}: producer pdf-lib — export antigo (páginas estreitas). "
                "Use Ctrl+F5 e regenere com a versão actual de app.js (ver index.html)."
            )
        for i, pg in enumerate(reader.pages[:5]):
            mb = pg.mediabox
            w_pt = float(mb.width)
            if w_pt < 500:
                errors.append(
                    f"{name}: página {i + 1} com largura {w_pt:.0f} pt "
                    f"(esperado ~595 pt A4) — conteúdo provavelmente ilegível."
                )
                break

    return errors


def main() -> int:
    print("=== Validação planejamento_voos ===")
    print("Raiz:", ROOT)

    errors = check_js() + check_html()
    if errors:
        print("\n[ESTÁTICO] FALHAS:")
        for e in errors:
            print(" -", e)
    else:
        print("\n[ESTÁTICO] OK — funções e botões de exportação presentes.")

    pdf_args = [a for a in sys.argv[1:] if not a.startswith("--")]
    for arg in pdf_args:
        p = Path(arg)
        kind = "clima" if "Clima" in p.name or "clima" in p.name.lower() else "plano"
        pdf_errors = validate_pdf_file(p, kind)
        if pdf_errors:
            print(f"\n[PDF {p.name}]")
            for e in pdf_errors:
                print(" -", e)
            errors.extend(pdf_errors)
        else:
            print(f"\n[PDF {p.name}] OK ({kind})")

    if not pdf_args:
        print(
            "\nOpcional: python scripts/validate_planejamento.py "
            "caminho/AeroPlan_Plano_*.pdf caminho/AeroPlan_Clima_*.pdf"
        )

    if errors:
        print("\nResultado: FALHOU")
        return 2
    print("\nResultado: OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
