/**
 * Exportação GeoPackage (OGC).
 * Geometrias em CRS definido por data.spatialRef (p.ex. SIRGAS2000 UTM) ou WGS84 (EPSG:4326) por omissão.
 * Camadas opcionais: airportConesFull, coneAoiIntersections, airportReferencePoint (ver export no app).
 * Requer initSqlJs global (https://sql.js.org/dist/sql-wasm.js).
 */
(function (global) {
    const GPKG_APP_ID = 1196444487; // 0x47504B47 "GPKG"
    const GPKG_USER_VERSION = 10200;

    function allocU8(n) {
        return new Uint8Array(n);
    }

    function concatU8(parts) {
        let len = 0;
        parts.forEach((p) => {
            len += p.length;
        });
        const out = new Uint8Array(len);
        let o = 0;
        parts.forEach((p) => {
            out.set(p, o);
            o += p.length;
        });
        return out;
    }

    function wkbPoint(coords) {
        const ab = new ArrayBuffer(1 + 4 + 8 + 8);
        const dv = new DataView(ab);
        dv.setUint8(0, 1);
        dv.setUint32(1, 1, true);
        dv.setFloat64(5, coords[0], true);
        dv.setFloat64(13, coords[1], true);
        return new Uint8Array(ab);
    }

    function wkbLineString(coords) {
        const n = coords.length;
        const ab = new ArrayBuffer(1 + 4 + 4 + n * 16);
        const dv = new DataView(ab);
        let o = 0;
        dv.setUint8(o++, 1);
        dv.setUint32(o, 2, true);
        o += 4;
        dv.setUint32(o, n, true);
        o += 4;
        for (let i = 0; i < n; i++) {
            dv.setFloat64(o, coords[i][0], true);
            o += 8;
            dv.setFloat64(o, coords[i][1], true);
            o += 8;
        }
        return new Uint8Array(ab);
    }

    function wkbPolygon(rings) {
        const parts = [allocU8(1 + 4 + 4)];
        const head = new DataView(parts[0].buffer);
        head.setUint8(0, 1);
        head.setUint32(1, 3, true);
        head.setUint32(5, rings.length, true);
        for (let r = 0; r < rings.length; r++) {
            const ring = rings[r];
            const m = ring.length;
            const rb = new ArrayBuffer(4 + m * 16);
            const rdv = new DataView(rb);
            rdv.setUint32(0, m, true);
            let o = 4;
            for (let i = 0; i < m; i++) {
                rdv.setFloat64(o, ring[i][0], true);
                o += 8;
                rdv.setFloat64(o, ring[i][1], true);
                o += 8;
            }
            parts.push(new Uint8Array(rb));
        }
        return concatU8(parts);
    }

    function wkbMultiPolygon(polygonsCoords) {
        const polyWkbs = polygonsCoords.map((poly) => wkbPolygon(poly));
        let bodyLen = 0;
        polyWkbs.forEach((w) => {
            bodyLen += w.length;
        });
        const ab = new ArrayBuffer(1 + 4 + 4 + bodyLen);
        const dv = new DataView(ab);
        let o = 0;
        dv.setUint8(o++, 1);
        dv.setUint32(o, 6, true);
        o += 4;
        dv.setUint32(o, polyWkbs.length, true);
        o += 4;
        const out = new Uint8Array(ab);
        polyWkbs.forEach((w) => {
            out.set(w, o);
            o += w.length;
        });
        return out;
    }

    function geometryToWkb(geom) {
        if (!geom || !geom.type) return null;
        switch (geom.type) {
            case "Point":
                return wkbPoint(geom.coordinates);
            case "LineString":
                return wkbLineString(geom.coordinates);
            case "Polygon":
                return wkbPolygon(geom.coordinates);
            case "MultiPolygon":
                return wkbMultiPolygon(geom.coordinates);
            case "MultiLineString":
                return wkbMultiLineString(geom.coordinates);
            default:
                return null;
        }
    }

    function wkbMultiLineString(lines) {
        const lineWkbs = lines.map((c) => wkbLineString(c));
        let bodyLen = 0;
        lineWkbs.forEach((w) => {
            bodyLen += w.length;
        });
        const ab = new ArrayBuffer(1 + 4 + 4 + bodyLen);
        const dv = new DataView(ab);
        let o = 0;
        dv.setUint8(o++, 1);
        dv.setUint32(o, 5, true);
        o += 4;
        dv.setUint32(o, lineWkbs.length, true);
        o += 4;
        const out = new Uint8Array(ab);
        lineWkbs.forEach((w) => {
            out.set(w, o);
            o += w.length;
        });
        return out;
    }

    function bboxFromGeom(geom, turfBboxFn) {
        try {
            if (turfBboxFn) {
                const b = turfBboxFn({ type: "Feature", geometry: geom, properties: {} });
                return { minX: b[0], minY: b[1], maxX: b[2], maxY: b[3] };
            }
        } catch (_) {}
        return null;
    }

    /**
     * GeoPackage geometry: GP header + WKB (OGC GeoPackage).
     * Flags byte (GDAL / spec): bits 3–1 = envelope (0 none, 1 XY, 2 XYZ…); bit 0 = 1 → little-endian header.
     * Valor 2 sozinho implica envelope XY mas big-endian — leitores trocam srs_id/extent e quebram CRS/geometria.
     */
    function toGpkgBlob(geom, srsId, turfBboxFn) {
        const wkb = geometryToWkb(geom);
        if (!wkb) return null;
        const isPoint = geom.type === "Point";
        const bb = !isPoint ? bboxFromGeom(geom, turfBboxFn) : null;
        const envSize = bb ? 32 : 0;
        const headerSize = 8 + envSize;
        const buf = new ArrayBuffer(headerSize + wkb.length);
        const u8 = new Uint8Array(buf);
        const dv = new DataView(buf);
        u8[0] = 0x47;
        u8[1] = 0x50;
        u8[2] = 0;
        const envCode = bb ? 1 : 0;
        const littleEndianHdr = 1;
        u8[3] = (envCode << 1) | littleEndianHdr;
        dv.setInt32(4, srsId, true);
        if (bb) {
            dv.setFloat64(8, bb.minX, true);
            dv.setFloat64(16, bb.maxX, true);
            dv.setFloat64(24, bb.minY, true);
            dv.setFloat64(32, bb.maxY, true);
        }
        u8.set(wkb, headerSize);
        return u8;
    }

    function isoNow() {
        return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    }

    /**
     * @param {object} data
     * @param {function} data.turfBbox - (feature) => [minX,minY,maxX,maxY]
     * @param {object} [data.spatialRef] - { srsId, organization, organizationCoordsysId, definition, description }
     */
    async function exportAeroPlanGpkg(data) {
        if (typeof initSqlJs !== "function") {
            throw new Error("initSqlJs não encontrado (carregue sql-wasm.js).");
        }
        const turfBbox = data.turfBbox;
        const SQL = await initSqlJs({ locateFile: (f) => `vendor/${f}` });
        const db = new SQL.Database();

        db.run(`CREATE TABLE gpkg_spatial_ref_sys (
            srs_id INTEGER NOT NULL PRIMARY KEY,
            organization TEXT NOT NULL,
            organization_coordsys_id INTEGER NOT NULL,
            definition TEXT NOT NULL,
            description TEXT,
            UNIQUE (organization, organization_coordsys_id)
        );`);

        db.run(`CREATE TABLE gpkg_contents (
            table_name TEXT NOT NULL PRIMARY KEY,
            data_type TEXT NOT NULL,
            identifier TEXT UNIQUE,
            description TEXT DEFAULT '',
            last_change TEXT NOT NULL,
            min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
            srs_id INTEGER,
            CONSTRAINT fk_gc_r_srid FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
        );`);

        db.run(`CREATE TABLE gpkg_geometry_columns (
            table_name TEXT NOT NULL,
            column_name TEXT NOT NULL,
            geometry_type_name TEXT NOT NULL,
            srs_id INTEGER NOT NULL,
            z TINYINT NOT NULL DEFAULT 0,
            m TINYINT NOT NULL DEFAULT 0,
            CONSTRAINT pk_geom_cols PRIMARY KEY (table_name, column_name),
            CONSTRAINT uk_gc_table_name UNIQUE (table_name),
            CONSTRAINT fk_gc_tn FOREIGN KEY (table_name) REFERENCES gpkg_contents(table_name),
            CONSTRAINT fk_gc_srs FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id)
        );`);

        db.run(`CREATE TABLE IF NOT EXISTS gpkg_extensions (
            table_name TEXT NOT NULL,
            column_name TEXT,
            extension_name TEXT NOT NULL,
            definition TEXT NOT NULL,
            scope TEXT NOT NULL,
            CONSTRAINT ge_tce UNIQUE (table_name, column_name, extension_name)
        );`);

        /** WGS84 canónico para linha obrigatória srs_id=4326 (OGC GeoPackage Req. 11). */
        const wgs4326MandatoryWkt =
            'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563,AUTHORITY["EPSG","7030"]],AUTHORITY["EPSG","6326"]],PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],UNIT["degree",0.017453292519943295,AUTHORITY["EPSG","9122"]],AUTHORITY["EPSG","4326"]]';
        const wgsDef =
            'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AXIS["Latitude",NORTH],AXIS["Longitude",EAST]]';

        const spatialRef = data.spatialRef || {
            srsId: 4326,
            organization: "EPSG",
            organizationCoordsysId: 4326,
            definition: wgs4326MandatoryWkt,
            description: "WGS 84",
        };
        const srsId = spatialRef.srsId;

        /* OGC Req. 11: sem -1, 0 e 4326 o ficheiro não cumpre o core; QGIS/GDAL podem deixar CRS indefinido. */
        db.run(
            `INSERT INTO gpkg_spatial_ref_sys (srs_id, organization, organization_coordsys_id, definition, description) VALUES (-1,'NONE',-1,'undefined','undefined');`
        );
        db.run(
            `INSERT INTO gpkg_spatial_ref_sys (srs_id, organization, organization_coordsys_id, definition, description) VALUES (0,'NONE',0,'undefined','undefined');`
        );
        db.run(
            `INSERT INTO gpkg_spatial_ref_sys (srs_id, organization, organization_coordsys_id, definition, description) VALUES (4326,'EPSG',4326,?,?);`,
            [wgs4326MandatoryWkt, "WGS 84"]
        );
        if (srsId !== 4326) {
            db.run(
                `INSERT INTO gpkg_spatial_ref_sys (srs_id, organization, organization_coordsys_id, definition, description) VALUES (?,?,?,?,?);`,
                [
                    srsId,
                    spatialRef.organization,
                    spatialRef.organizationCoordsysId,
                    spatialRef.definition,
                    spatialRef.description != null ? spatialRef.description : "",
                ]
            );
        } else if (
            spatialRef.definition &&
            spatialRef.definition !== wgs4326MandatoryWkt &&
            data.spatialRef
        ) {
            db.run(`UPDATE gpkg_spatial_ref_sys SET definition=?, description=? WHERE srs_id=4326;`, [
                spatialRef.definition,
                spatialRef.description != null ? spatialRef.description : "WGS 84",
            ]);
        }

        const now = isoNow();

        function registerGeomTable(tableName, identifier, description, geomType, srsId) {
            db.run(
                `INSERT INTO gpkg_contents (table_name, data_type, identifier, description, last_change, min_x, min_y, max_x, max_y, srs_id)
                 VALUES (?,?,?,?,?,?,?,?,?,?);`,
                [tableName, "features", identifier, description || "", now, null, null, null, null, srsId]
            );
            db.run(
                `INSERT INTO gpkg_geometry_columns (table_name, column_name, geometry_type_name, srs_id, z, m) VALUES (?,?,?,?,0,0);`,
                [tableName, "geom", geomType, srsId]
            );
        }

        /** Tabela de metadados (sem geometria). */
        db.run(`CREATE TABLE aeroplan_meta (id INTEGER PRIMARY KEY AUTOINCREMENT, parametro TEXT, valor TEXT);`);
        db.run(
            `INSERT INTO gpkg_contents (table_name, data_type, identifier, description, last_change, min_x, min_y, max_x, max_y, srs_id)
             VALUES ('aeroplan_meta','attributes','AeroPlan — quantitativos','Par chave/valor para SIG',?,NULL,NULL,NULL,NULL,NULL);`,
            [now]
        );

        const metaRows = data.metrics || [];
        const insMeta = db.prepare(`INSERT INTO aeroplan_meta (parametro, valor) VALUES (?,?);`);
        for (let i = 0; i < metaRows.length; i++) {
            const row = metaRows[i];
            insMeta.run([String(row.k || ""), String(row.v != null ? row.v : "")]);
        }
        insMeta.free();

        function createFeatureTable(tableName, extraCols) {
            const cols = (extraCols || []).map((c) => `, ${c.name} ${c.sqlType}`).join("");
            db.run(`CREATE TABLE ${tableName} (id INTEGER PRIMARY KEY AUTOINCREMENT, geom BLOB NOT NULL${cols});`);
        }

        function insertFeatures(tableName, features, extraColNames) {
            if (!features || !features.length) return;
            const extra = extraColNames && extraColNames.length ? ", " + extraColNames.join(", ") : "";
            const qmarks = extraColNames && extraColNames.length ? ", " + extraColNames.map(() => "?").join(", ") : "";
            const stmt = db.prepare(`INSERT INTO ${tableName} (geom${extra}) VALUES (?${qmarks});`);
            for (let i = 0; i < features.length; i++) {
                const f = features[i];
                const g = f.geometry;
                if (!g) continue;
                const blob = toGpkgBlob(g, srsId, turfBbox);
                if (!blob) continue;
                const vals = [blob];
                if (extraColNames && extraColNames.length) {
                    extraColNames.forEach((cn) => {
                        const v = f.properties && f.properties[cn] != null ? f.properties[cn] : null;
                        vals.push(v === null || v === undefined ? null : String(v));
                    });
                }
                stmt.run(vals);
            }
            stmt.free();
            let unionBbox = null;
            for (let i = 0; i < features.length; i++) {
                const bb = bboxFromGeom(features[i].geometry, turfBbox);
                if (!bb) continue;
                if (!unionBbox) unionBbox = { ...bb };
                else {
                    unionBbox.minX = Math.min(unionBbox.minX, bb.minX);
                    unionBbox.minY = Math.min(unionBbox.minY, bb.minY);
                    unionBbox.maxX = Math.max(unionBbox.maxX, bb.maxX);
                    unionBbox.maxY = Math.max(unionBbox.maxY, bb.maxY);
                }
            }
            if (unionBbox) {
                db.run(`UPDATE gpkg_contents SET min_x=?, min_y=?, max_x=?, max_y=? WHERE table_name=?;`, [
                    unionBbox.minX,
                    unionBbox.minY,
                    unionBbox.maxX,
                    unionBbox.maxY,
                    tableName,
                ]);
            }
        }

        // --- Camadas ---
        if (data.aoiFeatures && data.aoiFeatures.length) {
            const tn = "aoi_area_voo";
            createFeatureTable(tn, [
                { name: "nome_arquivo", sqlType: "TEXT" },
                { name: "area_km2", sqlType: "TEXT" },
                { name: "area_ha", sqlType: "TEXT" },
                { name: "indice_poligono", sqlType: "TEXT" },
            ]);
            registerGeomTable(tn, "Área de voo (polígono)", "Limite do levantamento fotogramétrico", "POLYGON", srsId);
            const feats = data.aoiFeatures.map((f, idx) => {
                const c = JSON.parse(JSON.stringify(f));
                c.properties = Object.assign({}, c.properties || {}, {
                    nome_arquivo: data.sourceFilename || "",
                    area_km2: data.areaKm2 != null ? String(data.areaKm2) : "",
                    area_ha: data.areaHa != null ? String(data.areaHa) : "",
                    indice_poligono: String(idx + 1),
                });
                return c;
            });
            const gt = feats.some((f) => f.geometry.type === "MultiPolygon") ? "MULTIPOLYGON" : "POLYGON";
            db.run(`UPDATE gpkg_geometry_columns SET geometry_type_name=? WHERE table_name=?;`, [gt, tn]);
            insertFeatures(tn, feats, ["nome_arquivo", "area_km2", "area_ha", "indice_poligono"]);
        }

        if (data.flightLines && data.flightLines.length) {
            const tn = "malha_linhas_voo";
            createFeatureTable(tn, [{ name: "faixa_id", sqlType: "TEXT" }]);
            const firstG = data.flightLines[0].geometry;
            const lineGt = firstG && firstG.type === "MultiLineString" ? "MULTILINESTRING" : "LINESTRING";
            registerGeomTable(tn, "Malha de voo", "Linhas de aquisição planeadas", lineGt, srsId);
            db.run(`UPDATE gpkg_geometry_columns SET geometry_type_name=? WHERE table_name=?;`, [lineGt, tn]);
            const linesWithId = data.flightLines.map((f, idx) => {
                const c = JSON.parse(JSON.stringify(f));
                c.properties = Object.assign({}, c.properties || {}, {
                    faixa_id: (c.properties && c.properties.faixa_id) || String(idx + 1),
                });
                return c;
            });
            insertFeatures(tn, linesWithId, ["faixa_id"]);
        }

        if (data.controlPoints && data.controlPoints.length) {
            const tn = "pontos_controlo";
            createFeatureTable(tn, [
                { name: "nome", sqlType: "TEXT" },
                { name: "tipo", sqlType: "TEXT" },
            ]);
            registerGeomTable(tn, "GCP / Check", "Pontos de controlo e verificação", "POINT", srsId);
            insertFeatures(tn, data.controlPoints, ["nome", "tipo"]);
        }

        if (data.airportConesFull && data.airportConesFull.length) {
            const tn = "cones_pista_completos";
            createFeatureTable(tn, [
                { name: "modulo_id", sqlType: "TEXT" },
                { name: "intersecta_aoi", sqlType: "TEXT" },
                { name: "prisma_graus", sqlType: "TEXT" },
                { name: "fonte", sqlType: "TEXT" },
            ]);
            const agt = data.airportConesFull.some((f) => f.geometry && f.geometry.type === "MultiPolygon")
                ? "MULTIPOLYGON"
                : "POLYGON";
            registerGeomTable(tn, "Cones de pista (completos)", "Módulos 8,5° OSM/DJI — geometria integral", agt, srsId);
            db.run(`UPDATE gpkg_geometry_columns SET geometry_type_name=? WHERE table_name=?;`, [agt, tn]);
            insertFeatures(tn, data.airportConesFull, ["modulo_id", "intersecta_aoi", "prisma_graus", "fonte"]);
        }

        if (data.coneAoiIntersections && data.coneAoiIntersections.length) {
            const tn = "intersecao_cone_area_voo";
            createFeatureTable(tn, [
                { name: "modulo_id", sqlType: "TEXT" },
                { name: "area_km2", sqlType: "TEXT" },
                { name: "area_ha", sqlType: "TEXT" },
                { name: "pct_area_voo", sqlType: "TEXT" },
                { name: "prisma_graus", sqlType: "TEXT" },
                { name: "aerodromo_ref", sqlType: "TEXT" },
                { name: "fonte", sqlType: "TEXT" },
            ]);
            const cgt = data.coneAoiIntersections.some((f) => f.geometry && f.geometry.type === "MultiPolygon")
                ? "MULTIPOLYGON"
                : "POLYGON";
            registerGeomTable(tn, "Intersecção cone × área de voo", "Só a porção do cone dentro do polígono de voo", cgt, srsId);
            db.run(`UPDATE gpkg_geometry_columns SET geometry_type_name=? WHERE table_name=?;`, [cgt, tn]);
            insertFeatures(tn, data.coneAoiIntersections, [
                "modulo_id",
                "area_km2",
                "area_ha",
                "pct_area_voo",
                "prisma_graus",
                "aerodromo_ref",
                "fonte",
            ]);
        }

        if (data.airportReferencePoint && data.airportReferencePoint.geometry) {
            const tn = "aeroporto_referencia";
            createFeatureTable(tn, [
                { name: "nome", sqlType: "TEXT" },
                { name: "dist_centroide_km", sqlType: "TEXT" },
                { name: "lon_wgs84", sqlType: "TEXT" },
                { name: "lat_wgs84", sqlType: "TEXT" },
            ]);
            registerGeomTable(
                tn,
                "Aeroporto / referência OSM",
                "Ponto mais próximo do centróide AOI (aeródromo ou meio da pista)",
                "POINT",
                srsId
            );
            insertFeatures(tn, [data.airportReferencePoint], [
                "nome",
                "dist_centroide_km",
                "lon_wgs84",
                "lat_wgs84",
            ]);
        }

        if (data.coneOverlapMerged) {
            const tn = "sobreposicao_cone_aoi";
            createFeatureTable(tn, [
                { name: "area_km2", sqlType: "TEXT" },
                { name: "area_ha", sqlType: "TEXT" },
                { name: "pct_area_voo", sqlType: "TEXT" },
            ]);
            const g = data.coneOverlapMerged.geometry;
            const gt = g && g.type === "MultiPolygon" ? "MULTIPOLYGON" : "POLYGON";
            registerGeomTable(tn, "Sobreposição cone × AOI", "Interseção geométrica fundida", gt, srsId);
            db.run(`UPDATE gpkg_geometry_columns SET geometry_type_name=? WHERE table_name=?;`, [gt, tn]);
            insertFeatures(tn, [data.coneOverlapMerged], ["area_km2", "area_ha", "pct_area_voo"]);
        }

        if (data.conflictZones && data.conflictZones.length) {
            const tn = "dji_geozone_conflito";
            createFeatureTable(tn, [
                { name: "risco", sqlType: "TEXT" },
                { name: "aerodromo_ref", sqlType: "TEXT" },
            ]);
            const cg = data.conflictZones[0].geometry;
            const cgt = cg && cg.type === "MultiPolygon" ? "MULTIPOLYGON" : "POLYGON";
            registerGeomTable(tn, "GeoZone DJI (conflito)", "Zonas que intersectam o polígono de voo", cgt, srsId);
            db.run(`UPDATE gpkg_geometry_columns SET geometry_type_name=? WHERE table_name=?;`, [cgt, tn]);
            insertFeatures(tn, data.conflictZones, ["risco", "aerodromo_ref"]);
        }

        if (
            (data.rbmcStationFeaturesProjected && data.rbmcStationFeaturesProjected.length) ||
            (data.rbmcStations && data.rbmcStations.length)
        ) {
            const tn = "rbmc_estacoes";
            createFeatureTable(tn, [
                { name: "codigo", sqlType: "TEXT" },
                { name: "nome", sqlType: "TEXT" },
                { name: "dist_km", sqlType: "TEXT" },
                { name: "fonte_catalogo", sqlType: "TEXT" },
                { name: "rede", sqlType: "TEXT" },
                { name: "mountpoint", sqlType: "TEXT" },
                { name: "caster", sqlType: "TEXT" },
            ]);
            registerGeomTable(tn, "NTRIP (≤50 km)", "Mountpoints RBMC / GEODNET / Geo+ relativos ao centróide", "POINT", srsId);
            let rbmcFeats = data.rbmcStationFeaturesProjected;
            if (!rbmcFeats || !rbmcFeats.length) {
                rbmcFeats = data.rbmcStations.map((b) => ({
                    type: "Feature",
                    geometry: { type: "Point", coordinates: [b.lon, b.lat] },
                    properties: {
                        codigo: b.code || "",
                        nome: b.name || "",
                        dist_km: b.distKm != null ? String(Number(b.distKm).toFixed(3)) : "",
                        fonte_catalogo: b.sourceNote || "",
                        rede: b.networkId || "",
                        mountpoint: b.mountpoint || b.code || "",
                        caster: b.casterHost || "",
                    },
                }));
            }
            insertFeatures(tn, rbmcFeats, ["codigo", "nome", "dist_km", "fonte_catalogo", "rede", "mountpoint", "caster"]);
        }

        if (data.rbmcBaselines && data.rbmcBaselines.length) {
            const tn = "rbmc_baseline";
            createFeatureTable(tn, [
                { name: "codigo_estacao", sqlType: "TEXT" },
                { name: "dist_km", sqlType: "TEXT" },
            ]);
            registerGeomTable(tn, "Baselines RBMC", "Segmento estação ↔ centróide AOI", "LINESTRING", srsId);
            insertFeatures(tn, data.rbmcBaselines, ["codigo_estacao", "dist_km"]);
        }

        if (data.centroidFeature && data.centroidFeature.geometry) {
            const tn = "aoi_centroide";
            createFeatureTable(tn, [{ name: "rotulo", sqlType: "TEXT" }]);
            registerGeomTable(tn, "Centróide AOI", "Referência NTRIP / relatórios", "POINT", srsId);
            const cf = JSON.parse(JSON.stringify(data.centroidFeature));
            cf.properties = Object.assign({ rotulo: "Centróide polígono de voo" }, cf.properties || {});
            insertFeatures(tn, [cf], ["rotulo"]);
        }

        db.run(`PRAGMA application_id = ` + GPKG_APP_ID + `;`);
        db.run(`PRAGMA user_version = ` + GPKG_USER_VERSION + `;`);

        const bytes = db.export();
        db.close();
        return new Blob([bytes], { type: "application/octet-stream" });
    }

    global.exportAeroPlanGpkg = exportAeroPlanGpkg;
})(typeof window !== "undefined" ? window : global);
