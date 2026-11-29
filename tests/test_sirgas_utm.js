// Testes de sirgas_utm.js — correr com: node tests/test_sirgas_utm.js
const assert = require("assert");
const path = require("path");
global.window = global;
require(path.join(__dirname, "..", "sirgas_utm.js"));

let n = 0;
function t(name, fn) {
    fn();
    n++;
    console.log("ok -", name);
}

t("zona UTM a partir da longitude", () => {
    assert.strictEqual(utmZoneFromLng(-34.9), 25); // Recife
    assert.strictEqual(utmZoneFromLng(-46.6), 23); // São Paulo
    assert.strictEqual(utmZoneFromLng(-60.0), 21); // Manaus
    assert.strictEqual(utmZoneFromLng(-180), 1);
    assert.strictEqual(utmZoneFromLng(999), 60); // limitado a 60
});

t("EPSG SIRGAS 2000 / UTM (zonas 17-25, N/S)", () => {
    assert.strictEqual(epsgSirgas2000Utm(25, true), 31985);
    assert.strictEqual(epsgSirgas2000Utm(17, true), 31977);
    assert.strictEqual(epsgSirgas2000Utm(17, false), 31971);
    assert.strictEqual(epsgSirgas2000Utm(25, false), 31979);
    assert.strictEqual(epsgSirgas2000Utm(16, true), null);
    assert.strictEqual(epsgSirgas2000Utm(26, false), null);
});

t("WKT inclui meridiano central e falso norte correctos", () => {
    const sul = sirgasUtmWkt(25, true);
    assert.ok(sul.includes('"central_meridian",-33'), "CM da zona 25 = -33");
    assert.ok(sul.includes("10000000"));
    assert.ok(sul.includes("UTM zone 25S"));
    assert.ok(sul.includes('"EPSG","31985"'));
    const norte = sirgasUtmWkt(23, false);
    assert.ok(norte.includes('"false_northing",0'));
});

t("inferir zona/hemisfério a partir do .prj", () => {
    assert.deepStrictEqual(inferSirgasUtmZoneSouthFromPrjText('AUTHORITY["EPSG","31985"]'), { zone: 25, south: true });
    assert.deepStrictEqual(inferSirgasUtmZoneSouthFromPrjText('AUTHORITY["EPSG","31975"]'), { zone: 21, south: false });
    assert.deepStrictEqual(inferSirgasUtmZoneSouthFromPrjText('PROJCS["SIRGAS 2000 / UTM zone 24S"]'), { zone: 24, south: true });
    assert.deepStrictEqual(inferSirgasUtmZoneSouthFromPrjText(""), { zone: 25, south: true });
});

t("detecta bbox em metros (SHP sem reprojeção)", () => {
    assert.strictEqual(geojsonBboxLooksProjectedMeters([280000, 9100000, 290000, 9110000]), true);
    assert.strictEqual(geojsonBboxLooksProjectedMeters([-35, -9, -34, -8]), false);
    assert.strictEqual(geojsonBboxLooksProjectedMeters(null), false);
});

let proj4;
try {
    proj4 = require("proj4");
} catch (_) {}
if (proj4) {
    global.proj4 = proj4;
    t("Recife projecta para E/N plausíveis na zona 25S", () => {
        const en = projectSirgasUtmEn(-34.9, -8.05, 25, true);
        assert.ok(en && Math.abs(en[0]) > 1e5 && en[1] > 9e6, "E/N plausíveis para Recife");
        assert.ok(en[0] > 200000 && en[0] < 400000);
    });
} else {
    console.log("skip - proj4 não instalado (npm i proj4) — testes de projecção ignorados");
}

console.log("\n" + n + " testes passaram.");
