/**
 * SIRGAS 2000 / UTM — zona a partir da longitude, EPSG 31971–31985 (zonas 17–25, N/S).
 * Requer proj4 global (https://cdn.jsdelivr.net/npm/proj4).
 */
(function (global) {
    function utmZoneFromLng(lng) {
        const z = Math.floor((Number(lng) + 180) / 6) + 1;
        return Math.max(1, Math.min(60, z));
    }

    /** EPSG oficiais (América Latina / IBGE) para zonas 17–25. */
    function epsgSirgas2000Utm(zone, south) {
        if (zone >= 17 && zone <= 25) {
            return south ? 31977 + (zone - 17) : 31971 + (zone - 17);
        }
        return null;
    }

    function sirgasUtmWkt(zone, south) {
        const cm = zone * 6 - 183;
        const fn = south ? 10000000 : 0;
        const hem = south ? "S" : "N";
        const epsg = epsgSirgas2000Utm(zone, south);
        const unitAndAuthority =
            epsg != null
                ? 'UNIT["metre",1,AUTHORITY["EPSG","9001"]],AUTHORITY["EPSG","' + epsg + '"]]'
                : 'UNIT["metre",1,AUTHORITY["EPSG","9001"]]]';
        return (
            'PROJCS["SIRGAS 2000 / UTM zone ' +
            zone +
            hem +
            '",' +
            'GEOGCS["SIRGAS 2000",' +
            'DATUM["SIRGAS_2000",SPHEROID["GRS 1980",6378137,298.257222101,AUTHORITY["EPSG","7019"]],AUTHORITY["EPSG","6170"]],' +
            'PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],' +
            'UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]]],' +
            'PROJECTION["Transverse_Mercator"],' +
            'PARAMETER["latitude_of_origin",0],' +
            'PARAMETER["central_meridian",' +
            cm +
            '],' +
            'PARAMETER["scale_factor",0.9996],' +
            'PARAMETER["false_easting",500000],' +
            'PARAMETER["false_northing",' +
            fn +
            '],' +
            unitAndAuthority
        );
    }

    function projKey(zone, south) {
        return "AEROPLAN_SIRGAS_UTM_" + zone + "_" + (south ? "S" : "N");
    }

    function ensureProj(proj4lib, zone, south) {
        const k = projKey(zone, south);
        if (!proj4lib.defs[k]) {
            const def =
                "+proj=utm +zone=" +
                zone +
                (south ? " +south" : "") +
                " +ellps=GRS80 +towgs84=0,0,0 +units=m +no_defs";
            proj4lib.defs(k, def);
        }
        return k;
    }

    function lngLatToEn(proj4lib, lng, lat, zone, south) {
        const k = ensureProj(proj4lib, zone, south);
        const xy = proj4lib("EPSG:4326", k, [Number(lng), Number(lat)]);
        return { east: xy[0], north: xy[1] };
    }

    function computeSirgasUtmForLngLat(lng, lat) {
        if (typeof proj4 === "undefined") return null;
        const zone = utmZoneFromLng(lng);
        const south = lat < 0;
        const en = lngLatToEn(proj4, lng, lat, zone, south);
        const epsg = epsgSirgas2000Utm(zone, south);
        const hem = south ? "S" : "N";
        return {
            zone,
            south,
            hem,
            epsg,
            east: en.east,
            north: en.north,
            crsLabel: "SIRGAS2000 / UTM zona " + zone + hem,
            epsgLabel: epsg != null ? "EPSG:" + epsg : "UTM GRS80 (srs local)",
            wkt: sirgasUtmWkt(zone, south),
        };
    }

    function transformCoordsRing(ring, proj4lib, zone, south) {
        return ring.map(function (c) {
            const en = lngLatToEn(proj4lib, c[0], c[1], zone, south);
            return [en.east, en.north];
        });
    }

    function transformGeometryLngLatToSirgas(geom, proj4lib, zone, south) {
        if (!geom || !geom.type) return null;
        const g = JSON.parse(JSON.stringify(geom));
        if (g.type === "Point") {
            const en = lngLatToEn(proj4lib, g.coordinates[0], g.coordinates[1], zone, south);
            g.coordinates = [en.east, en.north];
            return g;
        }
        if (g.type === "LineString") {
            g.coordinates = transformCoordsRing(g.coordinates, proj4lib, zone, south);
            return g;
        }
        if (g.type === "MultiLineString") {
            g.coordinates = g.coordinates.map(function (line) {
                return transformCoordsRing(line, proj4lib, zone, south);
            });
            return g;
        }
        if (g.type === "Polygon") {
            g.coordinates = g.coordinates.map(function (ring) {
                return transformCoordsRing(ring, proj4lib, zone, south);
            });
            return g;
        }
        if (g.type === "MultiPolygon") {
            g.coordinates = g.coordinates.map(function (poly) {
                return poly.map(function (ring) {
                    return transformCoordsRing(ring, proj4lib, zone, south);
                });
            });
            return g;
        }
        return null;
    }

    function transformFeatureToSirgasUtm(feature, proj4lib, meta) {
        if (!feature || !feature.geometry || !meta) return null;
        const out = JSON.parse(JSON.stringify(feature));
        out.geometry = transformGeometryLngLatToSirgas(out.geometry, proj4lib, meta.zone, meta.south);
        if (!out.geometry) return null;
        return out;
    }

    function enToLngLat(proj4lib, east, north, zone, south) {
        const k = ensureProj(proj4lib, zone, south);
        const lonlat = proj4lib(k, "EPSG:4326", [Number(east), Number(north)]);
        return { lng: lonlat[0], lat: lonlat[1] };
    }

    function transformCoordsRingUtmToLngLat(ring, proj4lib, zone, south) {
        return ring.map(function (c) {
            const ll = enToLngLat(proj4lib, c[0], c[1], zone, south);
            return c.length > 2 ? [ll.lng, ll.lat, c[2]] : [ll.lng, ll.lat];
        });
    }

    function transformGeometrySirgasUtmToLngLat(geom, proj4lib, zone, south) {
        if (!geom || !geom.type) return null;
        const g = JSON.parse(JSON.stringify(geom));
        if (g.type === "Point") {
            const ll = enToLngLat(proj4lib, g.coordinates[0], g.coordinates[1], zone, south);
            g.coordinates = [ll.lng, ll.lat];
            return g;
        }
        if (g.type === "LineString") {
            g.coordinates = transformCoordsRingUtmToLngLat(g.coordinates, proj4lib, zone, south);
            return g;
        }
        if (g.type === "MultiLineString") {
            g.coordinates = g.coordinates.map(function (line) {
                return transformCoordsRingUtmToLngLat(line, proj4lib, zone, south);
            });
            return g;
        }
        if (g.type === "Polygon") {
            g.coordinates = g.coordinates.map(function (ring) {
                return transformCoordsRingUtmToLngLat(ring, proj4lib, zone, south);
            });
            return g;
        }
        if (g.type === "MultiPolygon") {
            g.coordinates = g.coordinates.map(function (poly) {
                return poly.map(function (ring) {
                    return transformCoordsRingUtmToLngLat(ring, proj4lib, zone, south);
                });
            });
            return g;
        }
        return null;
    }

    function transformFeatureFromSirgasUtmToWgs84(feature, proj4lib, zone, south) {
        if (!feature || !feature.geometry) return null;
        const out = JSON.parse(JSON.stringify(feature));
        out.geometry = transformGeometrySirgasUtmToLngLat(out.geometry, proj4lib, zone, south);
        if (!out.geometry) return null;
        return out;
    }

    /** Bbox em metros UTM (|lng|>180 ou |lat|>90) — típico de SHP sem reprojeção. */
    function geojsonBboxLooksProjectedMeters(bbox) {
        if (!bbox || bbox.length < 4) return false;
        return (
            Math.abs(bbox[0]) > 180 ||
            Math.abs(bbox[1]) > 90 ||
            Math.abs(bbox[2]) > 180 ||
            Math.abs(bbox[3]) > 90
        );
    }

    function inferSirgasUtmZoneSouthFromPrjText(prjText) {
        if (!prjText) return { zone: 25, south: true };
        const epsgM = String(prjText).match(/EPSG[",\s:]+(\d{4,5})/i);
        if (epsgM) {
            const code = parseInt(epsgM[1], 10);
            if (code >= 31977 && code <= 31985) return { zone: 17 + (code - 31977), south: true };
            if (code >= 31971 && code <= 31979) return { zone: 17 + (code - 31971), south: false };
        }
        const zoneM = String(prjText).match(/UTM zone\s*(\d{1,2})\s*([NS])/i);
        if (zoneM) return { zone: parseInt(zoneM[1], 10), south: zoneM[2].toUpperCase() === "S" };
        return { zone: 25, south: true };
    }

    function projectSirgasUtmEn(lng, lat, zone, south) {
        if (typeof proj4 === "undefined") return null;
        return lngLatToEn(proj4, lng, lat, zone, south);
    }

    global.utmZoneFromLng = utmZoneFromLng;
    global.computeSirgasUtmForLngLat = computeSirgasUtmForLngLat;
    global.transformFeatureToSirgasUtm = transformFeatureToSirgasUtm;
    global.transformFeatureFromSirgasUtmToWgs84 = transformFeatureFromSirgasUtmToWgs84;
    global.geojsonBboxLooksProjectedMeters = geojsonBboxLooksProjectedMeters;
    global.inferSirgasUtmZoneSouthFromPrjText = inferSirgasUtmZoneSouthFromPrjText;
    global.sirgasUtmWkt = sirgasUtmWkt;
    global.epsgSirgas2000Utm = epsgSirgas2000Utm;
    global.projectSirgasUtmEn = projectSirgasUtmEn;
})(typeof window !== "undefined" ? window : global);
