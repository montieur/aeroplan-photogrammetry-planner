# -*- coding: utf-8 -*-
"""Gera rbmc_ntrip.json a partir da sourcetable NTRIP do IBGE + coordenadas precisas."""
import json
import re
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKIP = re.compile(r"^(SIRGAS|IGS|RTCM3EPH|SSRA|BCEP|CLK|EPH|BRDC)", re.I)


def fetch_sourcetable():
    req = urllib.request.Request(
        "http://gps-ntrip.ibge.gov.br:2101/",
        headers={
            "User-Agent": "NTRIP AEROPLAN/1.0",
            "Ntrip-Version": "Ntrip/2.0",
            "Accept": "*/*",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return r.read().decode("latin-1", "replace")


def station_code(mount):
    m = str(mount or "").strip().upper()
    if m and m[-1] in "01":
        return m[:-1]
    return m


def stream_score(fmt, nav, mount):
    fmt = str(fmt or "")
    nav = str(nav or "")
    score = 0
    if "3.3" in fmt:
        score += 30
    elif "3.2" in fmt:
        score += 20
    elif "3.1" in fmt or "3.0" in fmt:
        score += 10
    score += nav.count("+")
    if "GAL" in nav.upper():
        score += 2
    if "BDS" in nav.upper():
        score += 2
    if str(mount).upper().endswith("0"):
        score += 1
    return score


def parse_str_lines(text):
    rows = []
    for line in text.splitlines():
        if not line.startswith("STR;"):
            continue
        p = line.split(";")
        mount = (p[1] if len(p) > 1 else "").strip()
        if not mount or SKIP.search(mount):
            continue
        try:
            lat = float(p[9])
            lon = float(p[10])
        except (IndexError, ValueError):
            continue
        if not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue
        ident = (p[2] if len(p) > 2 else mount).strip()
        fmt = (p[3] if len(p) > 3 else "").strip()
        nav = (p[6] if len(p) > 6 else "").strip()
        recv = (p[13] if len(p) > 13 else "").strip()
        rows.append(
            {
                "mountpoint": mount,
                "code": station_code(mount),
                "name": ident or mount,
                "lat": lat,
                "lon": lon,
                "format": fmt,
                "nav": nav,
                "receiver": recv,
            }
        )
    return rows


def collapse(rows):
    by = {}
    for r in rows:
        key = r["code"]
        prev = by.get(key)
        if prev is None:
            item = dict(r)
            item["altMounts"] = [r["mountpoint"]]
            by[key] = item
            continue
        prev["altMounts"].append(r["mountpoint"])
        if stream_score(r["format"], r["nav"], r["mountpoint"]) > stream_score(
            prev["format"], prev["nav"], prev["mountpoint"]
        ):
            for k in ("mountpoint", "name", "lat", "lon", "format", "nav", "receiver"):
                prev[k] = r[k]
    for item in by.values():
        item["altMounts"] = sorted(set(item["altMounts"]))
    return list(by.values())


def main():
    text = fetch_sourcetable()
    (ROOT / "rbmc_sourcetable.txt").write_text(text, encoding="utf-8")
    rbmc = json.loads((ROOT / "rbmc_stations.json").read_text(encoding="utf-8"))
    precise = {s["code"].upper(): s for s in rbmc["stations"]}
    prev_path = ROOT / "rbmc_ntrip.json"
    previous = {}
    if prev_path.exists():
        old = json.loads(prev_path.read_text(encoding="utf-8"))
        for s in old.get("stations") or []:
            previous[str(s.get("code") or "").upper()] = s

    live = collapse(parse_str_lines(text))
    by = {}
    for s in live:
        hit = precise.get(s["code"].upper())
        lat, lon = s["lat"], s["lon"]
        source = "sourcetable"
        if hit:
            lat, lon = hit["lat"], hit["lon"]
            source = "ibge_csv+ntrip"
        by[s["code"].upper()] = {
            "code": s["code"],
            "mountpoint": s["mountpoint"],
            "altMounts": s["altMounts"],
            "name": s["name"],
            "lat": round(float(lat), 8),
            "lon": round(float(lon), 8),
            "format": s["format"],
            "nav": s["nav"],
            "receiver": s["receiver"],
            "source": source,
            "ntripLive": True,
        }

    # Mantém bases que saíram do caster (ex.: POVE) e as do CSV sem stream.
    for code, old in previous.items():
        if code and code not in by:
            old = dict(old)
            old["ntripLive"] = False
            if not old.get("source"):
                old["source"] = "ntrip_prev"
            by[code] = old

    for s in rbmc["stations"]:
        code = str(s.get("code") or "").upper()
        if not code or code in by:
            continue
        by[code] = {
            "code": code,
            "mountpoint": code,
            "altMounts": [code],
            "name": s.get("name") or code,
            "lat": round(float(s["lat"]), 8),
            "lon": round(float(s["lon"]), 8),
            "format": "",
            "nav": "",
            "receiver": "",
            "source": "ibge_csv",
            "ntripLive": False,
        }

    out = [by[k] for k in sorted(by)]
    payload = {
        "version": "ibge-ntrip-sourcetable-" + __import__("datetime").datetime.now(__import__("datetime").timezone.utc).strftime("%Y%m%d"),
        "note": "RBMC-IP ao vivo + catálogo CSV. ntripLive=true tem mount no caster (preferir sufixo 0). ntripLive=false: coordenadas oficiais, sem stream na sourcetable actual.",
        "stations": out,
    }
    dest = ROOT / "rbmc_ntrip.json"
    dest.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    live_n = sum(1 for s in out if s.get("ntripLive"))
    print(dest, "n=", len(out), "live=", live_n, "catalog=", len(out) - live_n)


if __name__ == "__main__":
    main()
