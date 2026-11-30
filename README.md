# AeroPlan — Planejador de Voo Fotogramétrico

Aplicação web (100% front-end + um pequeno servidor local em Python) para planejar campanhas de
levantamento aerofotogramétrico com drones: carrega a área de interesse, verifica espaço aéreo,
estima produtividade e clima, encontra bases GNSS/RTK próximas e exporta relatórios.

![AeroPlan — planejamento de uma área de exemplo](docs/resultados.jpg)

<table>
  <tr>
    <td width="50%"><img src="docs/clima.jpg" alt="Análise climática"><br><sub><b>Análise climática</b> — viabilidade, risco e previsão dia a dia.</sub></td>
    <td width="50%"><img src="docs/tela-inicial.jpg" alt="Tela inicial"><br><sub><b>Tela inicial</b> — fluxo em três passos.</sub></td>
  </tr>
</table>

## Funcionalidades

- **Área de interesse:** importa KML, KMZ, GeoJSON e ZIP/SHP (um polígono ou vários de uma vez).
- **Espaço aéreo:** verifica interseção com zonas de restrição de voo (GEO zones) e mostra o impacto.
- **Produtividade:** GSD, número de imagens, pontos LiDAR, tempo total e dias de campanha por equipamento.
- **Clima:** previsão de 14 dias (Open-Meteo, MET Norway, BrasilAPI/CPTEC) e análise de viabilidade de voo.
- **Bases GNSS/RTK:** catálogo e consulta ao vivo de estações RBMC (IBGE) e GEODNET até 50 km da área. Para o GEODNET, mostra o identificador real da estação (e não o mount virtual `AUTO`).
- **Coordenadas:** SIRGAS 2000 / UTM (EPSG 31971–31985) com detecção automática de zona.
- **Exportação:** relatório PDF de planejamento, PDF só climático, KML (DJI Pilot 2) e GeoPackage.

## Como executar

Requisitos: Python 3.9+ e Google Chrome. Nenhuma instalação de pacotes é necessária.

```bash
python main.py
```

Isso inicia um servidor local em `http://127.0.0.1:8765` e abre o navegador. Para testar, carregue
[`samples/exemplo_area.kml`](samples/exemplo_area.kml).

Opcional: `python main.py --webview` abre numa janela própria (requer `pip install pywebview`).

## Arquitetura

| Parte | Descrição |
|---|---|
| `index.html`, `app.js` | Interface e lógica do planejamento (Leaflet, Turf.js, jsPDF) |
| `sirgas_utm.js` | Zonas e projeções SIRGAS 2000 / UTM (proj4) |
| `gpkg_export.js` | Exportação GeoPackage no navegador (sql.js / WebAssembly) |
| `bairros_batch.js` | Planejamento em lote para vários polígonos |
| `main.py` | Servidor estático local + proxy NTRIP restrito (`/__ntrip`: lista de casters permitidos, só porta 2101) |
| `vendor/` | Bibliotecas de terceiros com versão fixa — o app abre sem depender de CDN |
| `*.json`, `rbmc_sourcetable.txt` | Catálogos de estações GNSS |
| `scripts/` | Geração dos catálogos e validação (estática, PDFs e NTRIP ao vivo) |
| `tests/` | Testes unitários das projeções |

### Decisões técnicas

- **Sem build:** `index.html` + `app.js` são a fonte única; rodam direto no navegador.
- **Resiliência de rede:** todo `fetch` tem timeout padrão de 20 s; espaço aéreo, NTRIP e clima são
  consultados em paralelo, cada um com limite próprio, para uma API lenta não travar o fluxo.
- **Segurança:** texto vindo de APIs externas é escapado (`escHtml`) antes de ir para `innerHTML`/popups;
  o proxy NTRIP aceita apenas hosts e porta conhecidos.
- **Bibliotecas locais + guarda de recarga:** se um script falhar ao carregar, o app tenta de novo e
  mostra um aviso claro em vez de quebrar silenciosamente.
- **Catálogos:** `update_catalogs.bat` (ou os scripts em `scripts/build_*.py`) regenera os dados;
  a interface avisa quando passam de 30 dias.

## Testes e validação

```bash
node tests/test_sirgas_utm.js            # projeções (com `npm i proj4` roda também a parte de reprojeção)
python scripts/validate_planejamento.py  # validação estática do módulo de planejamento
python scripts/validate_ntrip_live.py    # compara os catálogos com as fontes ao vivo
```

## Fontes de dados

Mapas base e rótulos (Esri World Imagery e Esri Reference), clima (Open-Meteo, MET Norway, BrasilAPI), estações RBMC (IBGE),
e GEODNET. Os dados pertencem a seus respectivos provedores e estão sujeitos aos seus termos.

## Licença

[MIT](LICENSE)
