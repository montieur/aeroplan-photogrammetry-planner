# -*- coding: utf-8 -*-
"""
AeroPlan — único ponto de entrada.

  python main.py              Inicia a aplicação (servidor local + Google Chrome).
  python main.py --webview    Janela embutida pywebview (se instalado).
  python main.py --build      (descontinuado) index.html e app.js são a fonte única
  python main.py --menu       Janela Tkinter com atalho para o mesmo arranque
"""
from __future__ import annotations

import argparse
import os
import shutil
import socket
import subprocess
import sys
import threading
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE = Path(__file__).resolve().parent


def build_from_source() -> int:
    """Descontinuado: index.html e app.js são agora a fonte única (editar directamente).

    O antigo aeroplan_source.html estava desactualizado e foi movido para _legacy/.
    Regenerar a partir dele apagaria o código actual.
    """
    print(
        "--build foi descontinuado: edite index.html e app.js directamente.\n"
        "(O antigo aeroplan_source.html está em _legacy/ apenas como arquivo.)"
    )
    return 1


def _find_chrome_executable() -> Path | None:
    if sys.platform == "win32":
        for key in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
            base = os.environ.get(key, "")
            if not base:
                continue
            exe = Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe"
            if exe.is_file():
                return exe
    elif sys.platform == "darwin":
        exe = Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
        if exe.is_file():
            return exe
    else:
        for name in ("google-chrome", "google-chrome-stable", "chromium-browser", "chromium"):
            found = shutil.which(name)
            if found:
                return Path(found)
    return None


def open_in_chrome(url: str) -> bool:
    chrome = _find_chrome_executable()
    if not chrome:
        return False
    try:
        subprocess.Popen(
            [str(chrome), url],
            cwd=str(BASE),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=sys.platform != "win32",
        )
        return True
    except OSError:
        return False


def _try_webview(url: str) -> bool:
    try:
        import webview
    except ImportError:
        return False
    try:
        webview.create_window(
            "AeroPlan — Planeamento de Voo Fotogramétrico",
            url=url,
            width=1440,
            height=900,
            min_size=(1100, 700),
        )
        webview.start()
        return True
    except Exception:
        return False


# Casters NTRIP permitidos no proxy local (mesmos de app.js). Só porta 2101.
NTRIP_ALLOWED_HOSTS = frozenset(
    {
        "gps-ntrip.ibge.gov.br",
        "170.84.40.52",
        "rtk.geodnet.com",
        "ntrip.geodnet.com",
        "caster.geodnet.com",
        "ntrip.geoplusbrasil.com",
        "caster.geoplusbrasil.com",
        "rtk.geoplusbrasil.com",
        "gnss.geoplusbrasil.com",
        "ntrip.guandalinibr.com",
        "ntrip.guandalini.com.br",
        "br.hxgnsmartnet.com",
    }
)
NTRIP_PORT = 2101
NTRIP_TIMEOUT_S = 8
NTRIP_MAX_BYTES = 2_000_000


def fetch_ntrip_sourcetable(host: str, port: int) -> bytes:
    """Pede a sourcetable por socket (a resposta 'SOURCETABLE 200 OK' não é HTTP válido)."""
    req = (
        "GET / HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        "Ntrip-Version: Ntrip/2.0\r\n"
        "User-Agent: NTRIP AeroPlan\r\n"
        "Connection: close\r\n\r\n"
    ).encode("ascii")
    data = bytearray()
    with socket.create_connection((host, port), timeout=NTRIP_TIMEOUT_S) as s:
        s.settimeout(NTRIP_TIMEOUT_S)
        s.sendall(req)
        while len(data) < NTRIP_MAX_BYTES:
            try:
                chunk = s.recv(8192)
            except socket.timeout:
                break
            if not chunk:
                break
            data.extend(chunk)
            if b"ENDSOURCETABLE" in data:
                break
    return bytes(data)


def _make_http_handler(root: Path) -> type:
    root_str = str(root.resolve())

    class AeroPlanHttpHandler(SimpleHTTPRequestHandler):
        def __init__(self, request, client_address, server):
            super().__init__(request, client_address, server, directory=root_str)

        def log_message(self, format, *args):
            pass

        def do_GET(self):
            parsed = urlparse(self.path)
            if parsed.path == "/__ntrip":
                self._ntrip_proxy(parse_qs(parsed.query))
                return
            super().do_GET()

        def _ntrip_proxy(self, qs):
            host = (qs.get("host") or [""])[0].strip().lower()
            try:
                port = int((qs.get("port") or [NTRIP_PORT])[0])
            except ValueError:
                port = -1
            if host not in NTRIP_ALLOWED_HOSTS or port != NTRIP_PORT:
                self.send_error(403, "Caster não permitido")
                return
            try:
                body = fetch_ntrip_sourcetable(host, port)
            except OSError:
                self.send_error(502, "Caster inacessível")
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

    return AeroPlanHttpHandler


PREFERRED_PORT = 8765  # porta fixa mantém a origem (e o localStorage) entre execuções


def _serve_and_open_browser() -> None:
    handler = _make_http_handler(BASE)
    try:
        server = ThreadingHTTPServer(("127.0.0.1", PREFERRED_PORT), handler)
    except OSError:
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{port}/index.html"
    print("AeroPlan — servidor local activo.")
    if open_in_chrome(url):
        print(f"A abrir no Google Chrome: {url}")
    else:
        print(f"Google Chrome não encontrado — a abrir no browser predefinido: {url}")
        webbrowser.open(url)
    print("Mantenha esta janela aberta enquanto usar a aplicação. Ctrl+C para terminar.")
    try:
        while True:
            threading.Event().wait(3600)
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()


def run_app(use_webview: bool = False) -> int:
    html = BASE / "index.html"
    if not html.is_file():
        print(f"Falta {html.name}. Execute: python main.py --build")
        return 1

    if use_webview:
        file_url = html.as_uri()
        if _try_webview(file_url):
            return 0
        print("Janela pywebview indisponível — a usar servidor local + Google Chrome.")

    _serve_and_open_browser()
    return 0


def run_menu() -> int:
    import tkinter as tk
    from tkinter import messagebox, ttk

    root = tk.Tk()
    root.title("AeroPlan — Arranque")
    root.minsize(480, 240)
    root.configure(bg="#0d1117")

    outer = tk.Frame(root, bg="#0d1117", padx=28, pady=24)
    outer.pack(fill=tk.BOTH, expand=True)

    tk.Label(
        outer,
        text="AeroPlan",
        fg="#22C55E",
        bg="#0d1117",
        font=("Segoe UI", 22, "bold"),
    ).pack(anchor="w")
    tk.Label(
        outer,
        text="Planeamento fotogramétrico",
        fg="#94a3b8",
        bg="#0d1117",
        font=("Segoe UI", 10),
    ).pack(anchor="w", pady=(4, 16))

    main_py = Path(__file__).resolve()

    def start_app() -> None:
        try:
            subprocess.Popen([sys.executable, str(main_py)], cwd=str(BASE))
        except OSError as e:
            messagebox.showerror("Erro", str(e))

    def open_file_browser() -> None:
        h = BASE / "index.html"
        if not h.is_file():
            messagebox.showerror("Erro", f"Falta {h.name}. Use --build primeiro.")
            return
        uri = h.as_uri()
        if not open_in_chrome(uri):
            webbrowser.open(uri)

    style = ttk.Style()
    if sys.platform == "win32":
        style.theme_use("vista")

    bf = tk.Frame(outer, bg="#0d1117")
    bf.pack(fill=tk.X, pady=8)
    ttk.Button(bf, text="Iniciar aplicação", command=start_app).pack(fill=tk.X, pady=4)
    ttk.Button(bf, text="Abrir index.html no browser (ficheiro local)", command=open_file_browser).pack(
        fill=tk.X, pady=4
    )

    tk.Label(
        outer,
        text="O arranque normal é: python main.py",
        fg="#64748b",
        bg="#0d1117",
        font=("Segoe UI", 8),
    ).pack(anchor="w", pady=(16, 0))

    root.mainloop()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="AeroPlan — planeamento de voo fotogramétrico (único executável)"
    )
    parser.add_argument(
        "--build",
        action="store_true",
        help="Gerar index.html e app.js a partir de aeroplan_source.html",
    )
    parser.add_argument(
        "--menu",
        action="store_true",
        help="Abrir janela de arranque em Tkinter",
    )
    parser.add_argument(
        "--webview",
        action="store_true",
        help="Usar janela pywebview em vez do Google Chrome (predefinição: Chrome)",
    )
    args = parser.parse_args()

    if args.build:
        return build_from_source()
    if args.menu:
        return run_menu()
    return run_app(use_webview=args.webview)


if __name__ == "__main__":
    raise SystemExit(main())
