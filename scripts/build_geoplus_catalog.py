# -*- coding: utf-8 -*-
"""Gera geoplus_stations.json a partir da lista de ERAs Geo+ e do catálogo RBMC."""
import json
import re
import ssl
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RBMC = json.loads((ROOT / "rbmc_stations.json").read_text(encoding="utf-8"))
BY = {s["code"]: s for s in RBMC["stations"]}

# Recife não está no CSV local; coords IGS/RBMC usadas no fallback mínimo do app.
BY["RECF"] = {
    "code": "RECF",
    "lat": -8.050964,
    "lon": -34.951516,
    "source": "igs",
}

# Código Geo+ → código RBMC quando a ERA partilha o sítio / a cidade da RBMC.
ALIAS = {
    "PEC1": "PECA",  # Caruaru
    "CECR": "CRAT",  # Crato
    "BASV": "SSA1",  # Salvador
    "PERE": "RECF",  # Recife
    "MTCU": "CUIB",  # Cuiabá
    "RSPA": "POAL",  # Porto Alegre
}

# Sede municipal (WGS84) para ERAs sem código RBMC equivalente.
# Precisão de cidade (~1–10 km), suficiente para o filtro de 50 km.
CITY = {
    "Aguas de Santa Barbara": (-22.881, -49.350),
    "Aracatuba": (-21.208, -50.440),
    "Braganca Paulista": (-22.952, -46.544),
    "Botucatu": (-22.885, -48.443),
    "Bauru": (-22.315, -49.061),
    "Bastos": (-21.921, -50.735),
    "Barretos": (-20.557, -48.568),
    "Campinas": (-22.905, -47.061),
    "Sao Carlos": (-22.008, -47.891),
    "Cananeia": (-25.015, -47.927),
    "Dracena": (-21.484, -51.534),
    "Espirito Santo do Pinhal": (-22.196, -46.748),
    "Fernandopolis": (-20.283, -50.247),
    "Ferraz": (-23.541, -46.371),
    "Guaruja": (-23.993, -46.256),
    "Itai": (-23.419, -49.092),
    "Itapolis": (-21.596, -48.811),
    "Itapetininga": (-23.589, -48.053),
    "Ilha Solteira": (-20.427, -51.342),
    "Itariri": (-24.289, -47.175),
    "Itapeva": (-23.982, -48.876),
    "Jaboticabal": (-21.255, -48.322),
    "Jales": (-20.269, -50.549),
    "Lins": (-21.672, -49.755),
    "Lorena": (-22.731, -45.125),
    "Marilia": (-22.217, -49.950),
    "Sao Miguel Arcanjo": (-23.878, -47.997),
    "Ourinhos": (-22.979, -49.870),
    "Piracicaba": (-22.725, -47.649),
    "Pauliceia": (-21.317, -51.833),
    "Pirassununga": (-21.996, -47.426),
    "Presidente Prudente": (-22.125, -51.388),
    "Sao Jose do Rio Preto": (-20.811, -49.376),
    "Sao Joaquim da Barra": (-20.581, -47.859),
    "Sao Sebastiao": (-23.803, -45.403),
    "Santa Isabel": (-23.317, -46.221),
    "Sao Jose dos Campos": (-23.189, -45.884),
    "Santa Maria da Serra": (-22.567, -48.161),
    "Sertaozinho": (-21.137, -47.990),
    "Taubate": (-23.026, -45.555),
    "Tupa": (-21.935, -50.514),
    "Ubatuba": (-23.433, -45.071),
    "Urupes": (-21.201, -49.293),
    "Assis": (-22.662, -50.418),
    "Franca": (-20.539, -47.401),
    "Jundiai": (-23.186, -46.884),
    "Jau": (-22.293, -48.559),
    "Limeira": (-22.564, -47.402),
    "Mirandopolis": (-21.131, -51.103),
    "Mongagua": (-24.093, -46.621),
    "Registro": (-24.488, -47.844),
    "Sorocaba": (-23.501, -47.452),
    "Sao Paulo": (-23.550, -46.633),
    "Angra dos Reis": (-23.006, -44.318),
    "Barra Mansa": (-22.544, -44.171),
    "Campos dos Goytacazes": (-21.762, -41.318),
    "Itaguai": (-22.852, -43.775),
    "Macae": (-22.371, -41.787),
    "Niteroi": (-22.883, -43.103),
    "Rio de Janeiro": (-22.906, -43.172),
    "Teresopolis": (-22.412, -42.966),
    "Vassouras": (-22.404, -43.662),
    "Buzios": (-22.747, -41.881),
    "Nova Friburgo": (-22.285, -42.531),
    "Resende": (-22.470, -44.447),
    "Vitoria": (-20.315, -40.312),
    "Araguari": (-18.647, -48.193),
    "Barbacena": (-21.226, -43.774),
    "Belo Horizonte": (-19.917, -43.934),
    "Delfinopolis": (-20.349, -46.854),
    "Guaxupe": (-21.305, -46.712),
    "Ibirite": (-20.025, -44.058),
    "Itumirim": (-21.318, -44.871),
    "Inconfidentes": (-22.318, -46.328),
    "Itajuba": (-22.423, -45.460),
    "Lavras": (-21.245, -44.999),
    "Monte Carmelo": (-18.730, -47.491),
    "Uberlandia": (-18.918, -48.277),
    "Vicosa": (-20.754, -42.882),
    "Juiz de Fora": (-21.764, -43.350),
    "Pouso Alegre": (-22.230, -45.936),
    "Perdizes": (-19.351, -47.296),
    "Salvador": (-12.971, -38.501),
    "Crato": (-7.230, -39.409),
    "Caruaru": (-8.284, -35.970),
    "Recife": (-8.048, -34.877),
    "Mossoro": (-5.188, -37.344),
    "Goiania": (-16.686, -49.264),
    "Campo Grande": (-20.469, -54.620),
    "Tres Lagoas": (-20.751, -51.678),
    "Cuiaba": (-15.601, -56.097),
    "Lucas do Rio Verde": (-13.066, -55.911),
    "Sinop": (-11.861, -55.502),
    "Palmeiras de Goias": (-16.805, -49.926),
    "Silvania": (-16.660, -48.608),
    "Sorriso": (-12.543, -55.721),
    "Varzea Grande": (-15.646, -56.132),
    "Campina da Lagoa": (-24.589, -52.798),
    "Cianorte": (-23.660, -52.609),
    "Campo Largo": (-25.460, -49.530),
    "Guarapuava": (-25.391, -51.462),
    "Maringa": (-23.421, -51.933),
    "Umuarama": (-23.766, -53.325),
    "Caxias do Sul": (-29.168, -51.179),
    "Sao Leopoldo": (-29.760, -51.147),
    "Porto Alegre": (-30.034, -51.217),
    "Santa Maria": (-29.684, -53.807),
    "Araquari": (-26.370, -48.722),
    "Blumenau": (-26.919, -49.066),
    "Cacador": (-26.775, -51.012),
    "Chapeco": (-27.096, -52.615),
    "Criciuma": (-28.677, -49.370),
    "Florianopolis": (-27.595, -48.548),
    "Imbituba": (-28.240, -48.670),
    "Lages": (-27.816, -50.326),
    "Curitiba": (-25.429, -49.271),
    "Cascavel": (-24.956, -53.455),
    "Ponta Grossa": (-25.095, -50.162),
}

# Monografia Geo+ RNMS (SIRGAS2000): 05°14'43.7645"S 37°19'13.4321"W
CITY_OVERRIDE = {
    "RNMS": (-5.24549014, -37.32039781),
}

# code, city (display), city_key for CITY lookup
ERAS = [
    ("SPAB", "Águas de Santa Bárbara", "Aguas de Santa Barbara"),
    ("SPAR", "Araçatuba", "Aracatuba"),
    ("SPBG", "Bragança Paulista", "Braganca Paulista"),
    ("SPBO", "Botucatu", "Botucatu"),
    ("SPBR", "Bauru", "Bauru"),
    ("SPBS", "Bastos", "Bastos"),
    ("SPBT", "Barretos", "Barretos"),
    ("SPC1", "Campinas", "Campinas"),
    ("SPCL", "São Carlos", "Sao Carlos"),
    ("SPCN", "Cananéia", "Cananeia"),
    ("SPDR", "Dracena", "Dracena"),
    ("SPES", "Espírito Santo do Pinhal", "Espirito Santo do Pinhal"),
    ("SPFE", "Fernandópolis", "Fernandopolis"),
    ("SPFZ", "Ferraz", "Ferraz"),
    ("SPGJ", "Guarujá", "Guaruja"),
    ("SPI1", "Itaí", "Itai"),
    ("SPIL", "Itápolis", "Itapolis"),
    ("SPIP", "Itapetininga", "Itapetininga"),
    ("SPIS", "Ilha Solteira", "Ilha Solteira"),
    ("SPIT", "Itariri", "Itariri"),
    ("SPIV", "Itapeva", "Itapeva"),
    ("SPJB", "Jaboticabal", "Jaboticabal"),
    ("SPJS", "Jales", "Jales"),
    ("SPL1", "Lins", "Lins"),
    ("SPL2", "Lorena", "Lorena"),
    ("SPMA", "Marília", "Marilia"),
    ("SPMJ", "São Miguel Arcanjo", "Sao Miguel Arcanjo"),
    ("SPOR", "Ourinhos", "Ourinhos"),
    ("SPP5", "Piracicaba", "Piracicaba"),
    ("SPPC", "Paulicéia", "Pauliceia"),
    ("SPPI", "Pirassununga", "Pirassununga"),
    ("SPPP", "Presidente Prudente", "Presidente Prudente"),
    ("SPRI", "São José do Rio Preto", "Sao Jose do Rio Preto"),
    ("SPSB", "São Joaquim da Barra", "Sao Joaquim da Barra"),
    ("SPSE", "São Sebastião", "Sao Sebastiao"),
    ("SPSI", "Santa Isabel", "Santa Isabel"),
    ("SPSJ", "São José dos Campos", "Sao Jose dos Campos"),
    ("SPSM", "Santa Maria da Serra", "Santa Maria da Serra"),
    ("SPST", "Sertãozinho", "Sertaozinho"),
    ("SPTB", "Taubaté", "Taubate"),
    ("SPTU", "Tupã", "Tupa"),
    ("SPUB", "Ubatuba", "Ubatuba"),
    ("SPUR", "Urupês", "Urupes"),
    ("SPA1", "Assis", "Assis"),
    ("SPFA", "Franca", "Franca"),
    ("SPJD", "Jundiaí", "Jundiai"),
    ("SPJU", "Jaú", "Jau"),
    ("SPLM", "Limeira", "Limeira"),
    ("SPMI", "Mirandópolis", "Mirandopolis"),
    ("SPMO", "Mongaguá", "Mongagua"),
    ("SPRG", "Registro", "Registro"),
    ("SPSC", "Sorocaba", "Sorocaba"),
    ("SPSP", "São Paulo", "Sao Paulo"),
    ("RJAR", "Angra dos Reis", "Angra dos Reis"),
    ("RJBM", "Barra Mansa", "Barra Mansa"),
    ("RJCG", "Campos dos Goytacazes", "Campos dos Goytacazes"),
    ("RJGZ", "Campos dos Goytacazes", "Campos dos Goytacazes"),
    ("RJIT", "Itaguaí", "Itaguai"),
    ("RJMA", "Macaé", "Macae"),
    ("RJNT", "Niterói", "Niteroi"),
    ("RJR1", "Rio de Janeiro", "Rio de Janeiro"),
    ("RJTE", "Teresópolis", "Teresopolis"),
    ("RJVA", "Vassouras", "Vassouras"),
    ("RJBZ", "Búzios", "Buzios"),
    ("RJFB", "Nova Friburgo", "Nova Friburgo"),
    ("RJRE", "Resende", "Resende"),
    ("ESVT", "Vitória", "Vitoria"),
    ("MGAR", "Araguari", "Araguari"),
    ("MGBB", "Barbacena", "Barbacena"),
    ("MGBH", "Belo Horizonte", "Belo Horizonte"),
    ("MGDF", "Delfinópolis", "Delfinopolis"),
    ("MGG4", "Guaxupé", "Guaxupe"),
    ("MGIB", "Ibirité", "Ibirite"),
    ("MGIM", "Itumirim", "Itumirim"),
    ("MGIN", "Inconfidentes", "Inconfidentes"),
    ("MGIT", "Itajubá", "Itajuba"),
    ("MGLA", "Lavras", "Lavras"),
    ("MGMT", "Monte Carmelo", "Monte Carmelo"),
    ("MGUB", "Uberlândia", "Uberlandia"),
    ("MGVI", "Viçosa", "Vicosa"),
    ("MGJF", "Juiz de Fora", "Juiz de Fora"),
    ("MGPA", "Pouso Alegre", "Pouso Alegre"),
    ("MGPZ", "Perdizes", "Perdizes"),
    ("ALMC", "Maceió", "Maceio"),
    ("BABJ", "Bom Jesus da Lapa", "Bom Jesus da Lapa"),
    ("BABR", "Barreiras", "Barreiras"),
    ("BAIL", "Ilhéus", "Ilheus"),
    ("BAIT", "Itaberaba", "Itaberaba"),
    ("BAPA", "Paulo Afonso", "Paulo Afonso"),
    ("BASV", "Salvador", "Salvador"),
    ("BATF", "Teixeira de Freitas", "Teixeira de Freitas"),
    ("BAVC", "Vitória da Conquista", "Vitoria da Conquista"),
    ("CECR", "Crato", "Crato"),
    ("PBCG", "Campina Grande", "Campina Grande"),
    ("PBJP", "João Pessoa", "Joao Pessoa"),
    ("PBPT", "Patos", "Patos"),
    ("PEAF", "Afogados da Ingazeira", "Afogados da Ingazeira"),
    ("PEC1", "Caruaru", "Caruaru"),
    ("PISR", "São Raimundo Nonato", "Sao Raimundo Nonato"),
    ("RNNA", "Natal", "Natal"),
    ("RNPF", "Pau dos Ferros", "Pau dos Ferros"),
    ("SEAJ", "São Cristóvão", "Sao Cristovao"),
    ("PEPE", "Petrolina", "Petrolina"),
    ("PERE", "Recife", "Recife"),
    ("RNMS", "Mossoró", "Mossoro"),
    ("GOGN", "Goiânia", "Goiania"),
    ("MSCP", "Campo Grande", "Campo Grande"),
    ("MSTL", "Três Lagoas", "Tres Lagoas"),
    ("MTCU", "Cuiabá", "Cuiaba"),
    ("MTRV", "Lucas do Rio Verde", "Lucas do Rio Verde"),
    ("MTSP", "Sinop", "Sinop"),
    ("GOGU", "Goiânia", "Goiania"),
    ("GOPG", "Palmeiras de Goiás", "Palmeiras de Goias"),
    ("GOSL", "Silvânia", "Silvania"),
    ("MTSR", "Sorriso", "Sorriso"),
    ("MTVG", "Várzea Grande", "Varzea Grande"),
    ("PRCA", "Campina da Lagoa", "Campina da Lagoa"),
    ("PRCI", "Cianorte", "Cianorte"),
    ("PRCM", "Campo Largo", "Campo Largo"),
    ("PRGU", "Guarapuava", "Guarapuava"),
    ("PRMA", "Maringá", "Maringa"),
    ("PRUR", "Umuarama", "Umuarama"),
    ("RSC1", "Caxias do Sul", "Caxias do Sul"),
    ("RSLP", "São Leopoldo", "Sao Leopoldo"),
    ("RSPA", "Porto Alegre", "Porto Alegre"),
    ("RSSM", "Santa Maria", "Santa Maria"),
    ("SCAQ", "Araquari", "Araquari"),
    ("SCBL", "Blumenau", "Blumenau"),
    ("SCCA", "Caçador", "Cacador"),
    ("SCCH", "Chapecó", "Chapeco"),
    ("SCCR", "Criciúma", "Criciuma"),
    ("SCFL", "Florianópolis", "Florianopolis"),
    ("SCIM", "Imbituba", "Imbituba"),
    ("SCLA", "Lages", "Lages"),
    ("PRCT", "Curitiba", "Curitiba"),
    ("PRCV", "Cascavel", "Cascavel"),
    ("PRPG", "Ponta Grossa", "Ponta Grossa"),
]


def fetch_statuseras():
    url = "https://geoplusbrasil.com/statuseras.php"
    req = urllib.request.Request(
        url, headers={"User-Agent": "AEROPLAN-NTRIP-Validate/1.0"}
    )
    html = None
    for ctx in (ssl.create_default_context(), ssl._create_unverified_context()):
        try:
            with urllib.request.urlopen(req, timeout=25, context=ctx) as r:
                html = r.read().decode("utf-8", "replace")
                break
        except Exception:
            html = None
    if not html:
        return "", {}
    updated = ""
    m = re.search(r"atualizado em:\s*([0-9/:\s]+)", html, re.I)
    if m:
        updated = m.group(1).strip()
    by = {}
    for m in re.finditer(
        r"<tr[^>]*>\s*<td[^>]*>\s*([A-Z0-9]{4})\s*</td>\s*<td[^>]*>\s*([^<]+?)\s*</td>\s*<td[^>]*>(.*?)</td>",
        html,
        re.I | re.S,
    ):
        code = m.group(1).upper()
        cell = m.group(3)
        online = bool(re.search(r"online|fa-check|✓|check", cell, re.I))
        offline = bool(re.search(r"offline|fa-times|✘|times", cell, re.I))
        if online or offline:
            by[code] = online and not offline
    return updated, by


def main():
    status_updated, status_by = fetch_statuseras()
    out = []
    missing = []
    for code, city, key in ERAS:
        if code in CITY_OVERRIDE:
            lat, lon = CITY_OVERRIDE[code]
            source = "geoplus_monografia"
        else:
            rb = BY.get(code) or BY.get(ALIAS.get(code, ""))
            if rb:
                lat, lon = rb["lat"], rb["lon"]
                source = "rbmc_code"
            elif key in CITY:
                lat, lon = CITY[key]
                source = "city"
            else:
                missing.append((code, city, key))
                continue
        row = {
            "code": code,
            "name": city,
            "lat": round(float(lat), 6),
            "lon": round(float(lon), 6),
            "source": source,
        }
        if code in status_by:
            row["online"] = bool(status_by[code])
        out.append(row)
    if missing:
        raise SystemExit("Cidades sem coord: " + ", ".join(f"{c} {t}" for c, t, _ in missing))
    payload = {
        "version": "geoplus-statuseras-" + __import__("datetime").datetime.now(__import__("datetime").timezone.utc).strftime("%Y%m%d"),
        "note": "ERAs Geo+ Guandalini (statuseras.php). Online e offline incluídas. Coordenadas: código RBMC quando coincide; senão sede municipal ou monografia.",
        "updated": status_updated or None,
        "stations": out,
    }
    dest = ROOT / "geoplus_stations.json"
    dest.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    src = {}
    for s in out:
        src[s["source"]] = src.get(s["source"], 0) + 1
    online_n = sum(1 for s in out if s.get("online") is True)
    offline_n = sum(1 for s in out if s.get("online") is False)
    print(dest, "n=", len(out), src, "online=", online_n, "offline=", offline_n, "updated=", status_updated)


if __name__ == "__main__":
    main()
