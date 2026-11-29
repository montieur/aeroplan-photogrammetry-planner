# -*- coding: utf-8 -*-
"""Valida catálogos NTRIP (RBMC, Geo+, GEODNET) contra fontes ao vivo."""
import json
import math
import re
import socket
import ssl
import urllib.request
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CTX = ssl.create_default_context()
CTX_INSECURE = ssl._create_unverified_context()
SKIP_EPH = re.compile(r"^(SIRGAS|IGS|RTCM3EPH|SSRA|BCEP|CLK|EPH|BRDC)", re.I)


def haversine(lat1, lon1, lat2, lon2):
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def http_get(url, timeout=25, headers=None, insecure=False):
    h = {"User-Agent": "AEROPLAN-NTRIP-Validate/1.0", "Accept": "*/*"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, headers=h)
    ctx = CTX_INSECURE if insecure else CTX
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:
            return r.read(), r.status, r.getheader("Content-Type")
    except Exception:
        if insecure:
            raise
        with urllib.request.urlopen(req, timeout=timeout, context=CTX_INSECURE) as r:
            return r.read(), r.status, r.getheader("Content-Type")


def ntrip_sourcetable(host, port=2101, timeout=18):
    s = socket.create_connection((host, port), timeout)
    s.settimeout(timeout)
    try:
        s.sendall(
            b"GET / HTTP/1.0\r\n"
            b"User-Agent: NTRIP AEROPLAN/1.0\r\n"
            b"Ntrip-Version: Ntrip/2.0\r\n"
            b"Accept: */*\r\n"
            b"Connection: close\r\n\r\n"
        )
        buf = b""
        while True:
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
            if len(buf) > 4_000_000:
                break
        return buf.decode("latin-1", "replace")
    finally:
        s.close()


def station_code(mount):
    m = str(mount or "").strip().upper()
    if m and m[-1] in "01":
        return m[:-1]
    return m


def parse_str(text):
    rows = []
    for line in text.splitlines():
        if not line.startswith("STR;"):
            continue
        p = line.split(";")
        mount = (p[1] if len(p) > 1 else "").strip()
        if not mount or SKIP_EPH.search(mount):
            continue
        try:
            lat = float(p[9])
            lon = float(p[10])
        except (IndexError, ValueError):
            continue
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue
        if abs(lat) < 0.05 and abs(lon) < 0.05:
            continue
        rows.append(
            {
                "mountpoint": mount,
                "code": station_code(mount),
                "name": (p[2] if len(p) > 2 else mount).strip(),
                "format": (p[3] if len(p) > 3 else "").strip(),
                "nav": (p[6] if len(p) > 6 else "").strip(),
                "lat": lat,
                "lon": lon,
                "receiver": (p[13] if len(p) > 13 else "").strip(),
                "raw": line,
            }
        )
    return rows


def load_json(name):
    return json.loads((ROOT / name).read_text(encoding="utf-8"))


def validate_rbmc():
    local = load_json("rbmc_ntrip.json")
    csv = load_json("rbmc_stations.json")
    csv_by = {s["code"].upper(): s for s in csv["stations"]}
    local_by = {s["code"].upper(): s for s in local["stations"]}

    text = ntrip_sourcetable("gps-ntrip.ibge.gov.br", 2101)
    live_rows = parse_str(text)
    live_by = {}
    for r in live_rows:
        live_by.setdefault(r["code"], []).append(r)

    live_codes = set(live_by)
    local_live = {c for c, s in local_by.items() if s.get("ntripLive")}
    local_all = set(local_by)

    missing_in_catalog = sorted(live_codes - local_all)
    extra_live_flag = sorted(local_live - live_codes)
    newly_live = sorted(live_codes - local_live)
    coord_drift = []
    for code, streams in live_by.items():
        loc = local_by.get(code) or csv_by.get(code)
        if not loc:
            continue
        best = streams[0]
        d = haversine(best["lat"], best["lon"], loc["lat"], loc["lon"])
        if d >= 2.0:
            coord_drift.append((round(d, 1), code, best["lat"], best["lon"], loc["lat"], loc["lon"]))
    coord_drift.sort(reverse=True)

    csv_missing_live = sorted(live_codes - set(csv_by))
    return {
        "sourcetable_bytes": len(text),
        "str_streams": len(live_rows),
        "live_stations": len(live_codes),
        "catalog_total": len(local_all),
        "catalog_ntripLive": len(local_live),
        "csv_stations": len(csv_by),
        "missing_in_catalog": missing_in_catalog,
        "marked_live_but_absent": extra_live_flag,
        "live_but_catalog_offline": newly_live,
        "live_without_csv_coords": csv_missing_live,
        "coord_drift_ge2km": coord_drift[:25],
        "sample_live": sorted(live_codes)[:8],
        "has_PBPT": "PBPT" in live_codes,
        "has_CEFE": "CEFE" in live_codes,
        "has_MTLA": "MTLA" in live_codes,
        "has_ROCO": "ROCO" in live_codes,
        "text": text,
        "live_by": live_by,
    }


def parse_geoplus_html(html):
    updated = ""
    m = re.search(r"atualizado em:\s*([0-9/:\s]+)", html, re.I)
    if m:
        updated = m.group(1).strip()
    rows = []
    for m in re.finditer(
        r"<tr[^>]*>\s*<td[^>]*>\s*([A-Z0-9]{4})\s*</td>\s*<td[^>]*>\s*([^<]+?)\s*</td>\s*<td[^>]*>(.*?)</td>",
        html,
        re.I | re.S,
    ):
        code = m.group(1).upper()
        city = re.sub(r"\s+", " ", m.group(2)).strip()
        cell = m.group(3)
        online = bool(re.search(r"online|fa-check|✓|check", cell, re.I))
        offline = bool(re.search(r"offline|fa-times|✘|times", cell, re.I))
        if not online and not offline:
            continue
        rows.append({"code": code, "city": city, "online": online and not offline})
    if not rows:
        # fallback: markdown-ish / plain
        for m in re.finditer(r"\b([A-Z]{2}[A-Z0-9]{2})\b.*?\b(Online|Offline)\b", html, re.I):
            rows.append(
                {
                    "code": m.group(1).upper(),
                    "city": "",
                    "online": m.group(2).lower() == "online",
                }
            )
    by = {}
    for r in rows:
        by[r["code"]] = r
    return updated, list(by.values())


def validate_geoplus():
    local = load_json("geoplus_stations.json")
    local_by = {s["code"].upper(): s for s in local["stations"]}
    raw, status, ctype = http_get("https://geoplusbrasil.com/statuseras.php")
    html = raw.decode("utf-8", "replace")
    updated, live = parse_geoplus_html(html)
    live_by = {s["code"]: s for s in live}
    live_codes = set(live_by)
    local_codes = set(local_by)
    return {
        "http_status": status,
        "updated": updated,
        "live_total": len(live_codes),
        "live_online": sum(1 for s in live if s["online"]),
        "live_offline": sum(1 for s in live if not s["online"]),
        "catalog_total": len(local_codes),
        "missing_in_catalog": sorted(live_codes - local_codes),
        "extra_in_catalog": sorted(local_codes - live_codes),
        "has_PBPT": "PBPT" in live_codes,
        "PBPT_online": (live_by.get("PBPT") or {}).get("online"),
        "html": html,
        "live": live,
        "live_by": live_by,
    }


def validate_geodnet():
    st_text = ""
    st_rows = []
    st_err = ""
    try:
        st_text = ntrip_sourcetable("rtk.geodnet.com", 2101, timeout=12)
        st_rows = parse_str(st_text)
    except Exception as e:
        st_err = type(e).__name__ + ": " + str(e)

    raw, status, _ = http_get("https://api.geodnet.com/api/v1/stations", timeout=60)
    data = json.loads(raw.decode("utf-8"))
    br = []
    for s in data:
        pos = s.get("position") or []
        if not isinstance(pos, list) or len(pos) < 2:
            continue
        lon, lat = float(pos[0]), float(pos[1])
        if not (-35 <= lat <= 6 and -75 <= lon <= -30):
            continue
        prec = s.get("precise_location") or []
        if prec:
            plat, plng = prec[0].get("lat"), prec[0].get("lng")
            if plat is not None and plng is not None:
                lat, lon = float(plat), float(plng)
        br.append(
            {
                "code": s.get("id"),
                "mountpoint": s.get("id"),
                "name": s.get("id"),
                "lat": round(lat, 6),
                "lon": round(lon, 6),
                "status": "ACTIVE" if s.get("status") == "stable" else "UNSTABLE",
                "source": "geodnet_public_api",
            }
        )
    br.sort(key=lambda x: x["code"] or "")
    patos = (-7.0244, -37.2768)
    near = []
    for s in br:
        d = haversine(patos[0], patos[1], s["lat"], s["lon"])
        if d <= 200:
            near.append((round(d, 1), s["code"], s["status"], s["lat"], s["lon"]))
    near.sort()
    return {
        "api_status": status,
        "api_total": len(data),
        "br_box": len(br),
        "br_active": sum(1 for s in br if s["status"] == "ACTIVE"),
        "br_unstable": sum(1 for s in br if s["status"] != "ACTIVE"),
        "sourcetable_err": st_err,
        "sourcetable_streams": len(st_rows),
        "sourcetable_mounts": [r["mountpoint"] for r in st_rows],
        "near_patos_200km": near[:12],
        "stations_br": br,
    }


def try_ibge_csv():
    urls = [
        "https://geoftp.ibge.gov.br/informacoes_sobre_posicionamento_geodesico/rbmc/relatorio/RBMC.csv",
        "https://geoftp.ibge.gov.br/informacoes_sobre_posicionamento_geodesico/rbmc/csv/RBMC.csv",
        "https://geoftp.ibge.gov.br/informacoes_sobre_posicionamento_geodesico/rbmc/RBMC.csv",
    ]
    for u in urls:
        try:
            raw, status, ctype = http_get(u, timeout=20)
            head = raw[:200].decode("latin-1", "replace")
            return {"url": u, "status": status, "ctype": ctype, "bytes": len(raw), "head": head}
        except Exception as e:
            last = {"url": u, "error": type(e).__name__ + ": " + str(e)}
    return last


def main():
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print("=== NTRIP live validation", now, "===")

    print("\n-- IBGE CSV --")
    csv_try = try_ibge_csv()
    print(json.dumps(csv_try, ensure_ascii=False)[:500])

    print("\n-- RBMC --")
    rbmc = validate_rbmc()
    for k in (
        "sourcetable_bytes",
        "str_streams",
        "live_stations",
        "catalog_total",
        "catalog_ntripLive",
        "csv_stations",
        "missing_in_catalog",
        "marked_live_but_absent",
        "live_but_catalog_offline",
        "live_without_csv_coords",
        "has_PBPT",
        "has_CEFE",
        "has_MTLA",
        "has_ROCO",
    ):
        print(k, rbmc[k])
    print("coord_drift_ge2km", rbmc["coord_drift_ge2km"][:10])

    print("\n-- Geo+ --")
    geo = validate_geoplus()
    for k in (
        "http_status",
        "updated",
        "live_total",
        "live_online",
        "live_offline",
        "catalog_total",
        "missing_in_catalog",
        "extra_in_catalog",
        "has_PBPT",
        "PBPT_online",
    ):
        print(k, geo[k])

    print("\n-- GEODNET --")
    geod = validate_geodnet()
    for k in (
        "api_status",
        "api_total",
        "br_box",
        "br_active",
        "br_unstable",
        "sourcetable_err",
        "sourcetable_streams",
        "sourcetable_mounts",
        "near_patos_200km",
    ):
        print(k, geod[k])

    report = {
        "checked_at": now,
        "rbmc": {k: v for k, v in rbmc.items() if k not in ("text", "live_by")},
        "geoplus": {k: v for k, v in geo.items() if k not in ("html", "live", "live_by")},
        "geodnet": {k: v for k, v in geod.items() if k != "stations_br"},
        "ibge_csv": csv_try,
    }
    (ROOT / "ntrip_validation_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print("\nWrote ntrip_validation_report.json")
    return rbmc, geo, geod


if __name__ == "__main__":
    main()
