# -*- coding: utf-8 -*-
"""Gera geodnet_stations.json (estações GEODNET na América do Sul) a partir da API pública."""
import json
import ssl
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
API = "https://api.geodnet.com/api/v1/stations"


def main():
    req = urllib.request.Request(API, headers={"User-Agent": "AEROPLAN-NTRIP-Validate/1.0"})
    with urllib.request.urlopen(req, timeout=60, context=ssl.create_default_context()) as r:
        data = json.loads(r.read().decode("utf-8"))
    out = []
    for s in data:
        pos = s.get("position") or []
        if not isinstance(pos, list) or len(pos) < 2:
            continue
        lon, lat = float(pos[0]), float(pos[1])
        if not (-56 <= lat <= 13 and -82 <= lon <= -30):
            continue
        prec = s.get("precise_location") or []
        if prec:
            plat, plng = prec[0].get("lat"), prec[0].get("lng")
            if plat is not None and plng is not None:
                lat, lon = float(plat), float(plng)
        sid = str(s.get("id") or "").strip()
        if not sid:
            continue
        status = str(s.get("status") or "").lower()
        out.append(
            {
                "code": sid,
                "name": sid,
                "lat": round(lat, 6),
                "lon": round(lon, 6),
                "status": "ACTIVE" if status == "stable" else "UNSTABLE",
                "source": "geodnet_public_api",
            }
        )
    out.sort(key=lambda x: x["code"])
    payload = {
        "version": "geodnet-public-api-" + __import__("datetime").datetime.now(__import__("datetime").timezone.utc).strftime("%Y%m%d"),
        "note": "Miners GEODNET (América do Sul). Caster público só expõe AUTO; as coordenadas vêm da API pública. Montar AUTO no rtk.geodnet.com:2101.",
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "stations": out,
    }
    dest = ROOT / "geodnet_stations.json"
    dest.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    active = sum(1 for s in out if s["status"] == "ACTIVE")
    print(dest, "n=", len(out), "active=", active, "unstable=", len(out) - active)


if __name__ == "__main__":
    main()
