/* Escape de HTML para qualquer texto vindo de fora (APIs, sourcetables, KML) antes de usar em innerHTML/popups. */
function escHtml(s) {
    if (s == null) return "";
    return String(s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}
window.escHtml = escHtml;

/* Timeout padrão para todos os fetch (20 s). Quem passar o seu próprio "signal" mantém o controlo. */
(function () {
    const nativeFetch = window.fetch.bind(window);
    const DEFAULT_MS = 20000;
    window.fetch = function (input, init) {
        init = init || {};
        if (init.signal) return nativeFetch(input, init);
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), DEFAULT_MS);
        return nativeFetch(input, Object.assign({}, init, { signal: ctrl.signal })).finally(() =>
            clearTimeout(t)
        );
    };
})();

let map;
        let aoiLayer = null;
        let baseImageryLayer = null;
        let baseImageryFallbackLayer = null;
        let baseLabelsLayer = null;
        let aoiLayerGroup = L.layerGroup();
        let flightLayerGroup = L.layerGroup();
        let pointsLayerGroup = L.layerGroup();
        let airspaceLayerGroup = L.layerGroup(); 
        let rbmcLayerGroup = L.layerGroup();
        let coneOverlapLayerGroup = L.layerGroup();
        
        let rawAOIFeatures = [];
        let aoiFC = null;
        /** Polígono da área total do levantamento (GCP/Check antecessor ao voo). */
        let rawCampaignAOIFeatures = [];
        let campaignAoiFC = null;
        let campaignAreaKm2 = 0;
        let campaignLayerGroup = L.layerGroup();
        let bairrosChoroplethLayerGroup = L.layerGroup();
        let pointsGeoJSON = { type: "FeatureCollection", features: [] };
        let flightLinesGeoJSON = { type: "FeatureCollection", features: [] };
        
        window.conflictingGeoZones = [];
        window.airportConePolys = [];
        window.activeRBMCs = []; // Global para partilhar com o Relatório PDF
        window.__rbmcCatalogFailed = false;
        
        let currentTool = null;
        let globalForecastData = null;
        let globalINPEData = null;
        let globalWeatherAux = {
            ecmwf: null,
            metNo: null,
            gfsSeamless: null,
            cptec: null,
            opsHourly: null,
            fetchErrors: {},
            fetchedAt: null,
            locationLabel: "",
        };

        const INPE_CONDITIONS = {
            'c': 'Chuva', 'ci': 'Chuvas isoladas', 'in': 'Instável', 'pn': 'Parc. Nublado', 'pt': 'Pancadas',
            'pc': 'Pancadas Chuva', 'ps': 'Pred. Sol', 'e': 'Encoberto', 'n': 'Nublado',
            'cl': 'Céu Claro', 'nv': 'Nevoeiro', 'g': 'Geada', 'ne': 'Neve', 'nd': 'N/D',
            'pnt': 'Panc. Noite', 'psc': 'Poss. Chuva', 'pcm': 'Chuva Manhã',
            'pct': 'Chuva Tarde', 'pcn': 'Chuva Noite', 'npt': 'Nub. Panc. Tarde',
            'npn': 'Nub. Panc. Noite', 'ncn': 'Nub. Chuva Noite'
        };

        const INPE_HEAVY_RAIN_CODES = [
            "c", "pc", "pt", "pcm", "pct", "pcn", "npt", "npn", "ncn", "psc",
        ];
        const INPE_MODERATE_RAIN_CODES = ["ci", "in", "pn", "e", "n", "nv", "pnt"];

        function isBrazilCoordinates(lat, lng) {
            return lat >= -34.5 && lat <= 5.5 && lng >= -74.5 && lng <= -28.5;
        }

        function normalizeCptecForecastPayload(payload) {
            if (!payload) return null;
            const rows = payload.clima || payload.previsao || [];
            if (!Array.isArray(rows) || !rows.length) return null;
            return {
                cidade: payload.cidade || payload.city || null,
                estado: payload.estado || payload.state || null,
                atualizado_em: payload.atualizado_em || payload.updated_at || null,
                rows: rows.map((r) => ({
                    data: r.data,
                    condicao: r.condicao,
                    condicao_desc: r.condicao_desc || r.descricao || null,
                    min: r.min != null ? r.min : r.minima,
                    max: r.max != null ? r.max : r.maxima,
                    indice_uv: r.indice_uv != null ? r.indice_uv : r.iuv,
                })),
            };
        }

        async function fetchCptecForecastByCoordinates(lat, lng) {
            const latR = Math.round(Number(lat) * 100) / 100;
            const lngR = Math.round(Number(lng) * 100) / 100;
            const url = `https://brasilapi.com.br/api/cptec/v1/clima/previsao/semana/${latR}/${lngR}`;
            const res = await fetch(url);
            if (!res.ok) throw new Error("HTTP " + res.status);
            const json = await res.json();
            return normalizeCptecForecastPayload(json);
        }

        async function fetchCptecForecastByCityName(cityName) {
            if (!cityName) return null;
            const normalizedCity = encodeURIComponent(
                String(cityName).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
            );
            const cityRes = await fetch(
                `https://brasilapi.com.br/api/cptec/v1/cidade/${normalizedCity}`
            );
            if (!cityRes.ok) return null;
            const cityData = await cityRes.json();
            if (!cityData || !cityData.length) return null;
            const inpeRes = await fetch(
                `https://brasilapi.com.br/api/cptec/v1/clima/previsao/${cityData[0].id}/6dias`
            );
            if (!inpeRes.ok) return null;
            const inpeData = await inpeRes.json();
            return normalizeCptecForecastPayload(inpeData);
        }

        function inpeRainProbabilityBoost(condicao) {
            const c = String(condicao || "").toLowerCase();
            if (INPE_HEAVY_RAIN_CODES.includes(c)) return 75;
            if (INPE_MODERATE_RAIN_CODES.includes(c)) return 45;
            if (c === "cl") return 5;
            return 0;
        }

        /** Agrega previsão horária Open-Meteo nas janelas operacionais 08–12h e 13–15h (hora local). */
        function aggregateOpenMeteoOpsHourly(hourly) {
            if (!hourly || !hourly.time || !hourly.time.length) return null;
            const byDay = {};
            for (let i = 0; i < hourly.time.length; i++) {
                const ts = String(hourly.time[i]);
                if (ts.length < 13) continue;
                const day = ts.slice(0, 10);
                const hour = parseInt(ts.slice(11, 13), 10);
                if (!Number.isFinite(hour)) continue;
                let slot = null;
                if (hour >= 8 && hour < 12) slot = "morning";
                else if (hour >= 13 && hour < 15) slot = "afternoon";
                else continue;
                if (!byDay[day]) {
                    byDay[day] = {
                        morning: { rain: [], wind: [], gust: [] },
                        afternoon: { rain: [], wind: [], gust: [] },
                    };
                }
                const bucket = byDay[day][slot];
                if (hourly.precipitation_probability != null && hourly.precipitation_probability[i] != null) {
                    bucket.rain.push(Number(hourly.precipitation_probability[i]));
                }
                if (hourly.wind_speed_10m != null && hourly.wind_speed_10m[i] != null) {
                    bucket.wind.push(Number(hourly.wind_speed_10m[i]));
                }
                if (hourly.wind_gusts_10m != null && hourly.wind_gusts_10m[i] != null) {
                    bucket.gust.push(Number(hourly.wind_gusts_10m[i]));
                }
            }
            const out = {};
            Object.keys(byDay).forEach((day) => {
                const d = byDay[day];
                const maxIn = (arr) =>
                    arr.length ? Math.max.apply(null, arr.filter(Number.isFinite)) : null;
                const mRain = maxIn(d.morning.rain);
                const aRain = maxIn(d.afternoon.rain);
                const mWind = maxIn(d.morning.wind);
                const aWind = maxIn(d.afternoon.wind);
                const mGust = maxIn(d.morning.gust);
                const aGust = maxIn(d.afternoon.gust);
                out[day] = {
                    morning: {
                        rainProb: mRain,
                        windKmh: mWind,
                        gustKmh: mGust,
                    },
                    afternoon: {
                        rainProb: aRain,
                        windKmh: aWind,
                        gustKmh: aGust,
                    },
                    flightWindowRainProb: Math.max(mRain || 0, aRain || 0) || null,
                    flightWindowWindKmh: Math.max(mWind || 0, aWind || 0) || null,
                    flightWindowGustKmh: Math.max(mGust || 0, aGust || 0) || null,
                };
            });
            return Object.keys(out).length ? out : null;
        }

        /**
         * Fusão conservadora para o dia da missão: CPTEC/INPE (BR) + hora local nas janelas de voo.
         */
        function getFusedClimateForDay(isoYmd) {
            const out = {
                tMin: null,
                tMax: null,
                rainProb: null,
                windKmh: null,
                gustKmh: null,
                inpeDay: null,
                inpeTxt: "—",
                opsCell: "—",
                sourceNote: "",
            };
            if (!isoYmd || !globalForecastData || !globalForecastData.dates) return out;

            const idx = findOpenMeteoDayIndex(globalForecastData.dates, isoYmd);
            if (idx !== -1) {
                const gfs = globalForecastData;
                out.tMin = gfs.minTemps && gfs.minTemps[idx] != null ? gfs.minTemps[idx] : null;
                out.tMax = gfs.maxTemps && gfs.maxTemps[idx] != null ? gfs.maxTemps[idx] : null;
                out.rainProb = gfs.rainProbs && gfs.rainProbs[idx] != null ? gfs.rainProbs[idx] : null;
                out.windKmh = gfs.winds && gfs.winds[idx] != null ? gfs.winds[idx] : null;
                out.gustKmh = gfs.gusts && gfs.gusts[idx] != null ? gfs.gusts[idx] : null;
            }

            const inpeDay = findInpeRowForISODate(isoYmd);
            out.inpeDay = inpeDay;
            if (inpeDay) {
                if (inpeDay.min != null) out.tMin = inpeDay.min;
                if (inpeDay.max != null) out.tMax = inpeDay.max;
                const boost = inpeRainProbabilityBoost(inpeDay.condicao);
                if (boost > 0) {
                    out.rainProb = Math.max(Number(out.rainProb) || 0, boost);
                }
                out.inpeTxt =
                    (inpeDay.condicao_desc ||
                        INPE_CONDITIONS[inpeDay.condicao] ||
                        inpeDay.condicao ||
                        "—") +
                    (inpeDay.max != null ? " · " + inpeDay.max + "°" : "") +
                    (inpeDay.min != null ? "/" + inpeDay.min + "°" : "");
            }

            const ops = globalWeatherAux.opsHourly && globalWeatherAux.opsHourly[isoYmd];
            if (ops) {
                if (ops.flightWindowRainProb != null) {
                    out.rainProb = Math.max(Number(out.rainProb) || 0, ops.flightWindowRainProb);
                }
                if (ops.flightWindowWindKmh != null) {
                    out.windKmh = Math.max(Number(out.windKmh) || 0, ops.flightWindowWindKmh);
                }
                if (ops.flightWindowGustKmh != null) {
                    out.gustKmh = Math.max(Number(out.gustKmh) || 0, ops.flightWindowGustKmh);
                }
                const fmtSlot = (s, label) => {
                    if (!s) return label + " —";
                    const p = s.rainProb != null ? Math.round(s.rainProb) + "%" : "—";
                    const w = s.windKmh != null ? Math.round(s.windKmh) : "—";
                    const g = s.gustKmh != null ? Math.round(s.gustKmh) : "—";
                    return label + " " + p + " · " + w + "/" + g + " km/h";
                };
                out.opsCell =
                    fmtSlot(ops.morning, "08–12:") + " · " + fmtSlot(ops.afternoon, "13–15:");
                out.sourceNote = "janelas 08–12h e 13–15h";
            }

            return out;
        }

        /* Matrice 400 + Zenmuse L3 — referência: enterprise.dji.com/matrice-400/specs e enterprise.dji.com/zenmuse-l3/specs */
        /**
         * Referência de campo (DJI Pilot 2 / RC Plus 2 — Vitória, 6 setores).
         * Calibração de compromisso (erro médio de distância ≈2,9%; max ≈5%):
         *   S1 9,17 km² · 125,98 km · 3h39m55s · 4042 imgs
         *   S2 6,90 km² ·  94,85 km · 2h42m45s · 3077 imgs
         *   S3 7,25 km² · 106,32 km · 3h15m18s · 3234 imgs (mais denso)
         *   S4 7,90 km² · 108,47 km · 3h07m36s · 3482 imgs
         *   S5 6,79 km² · 101,11 km · 3h02m54s · 3011 imgs (mais denso)
         *   S6 6,17 km² ·  87,05 km · 2h34m47s · 2751 imgs
         * UI: 120 m AGL · 11 m/s · rumo 85° · margem 10 m · LiDAR side 60% · RGB 75%/70% ·
         * timed · IMU · takeoff 25 m/s · safe TO 20 m · hexadeca 350 kHz non-repeat.
         * FOV efectivo 73° → ≈71 m @60%/120 m; curva 19 s; foto ≈31,9 m.
         */
        const DRONE_PROFILES = {
            m400_l3: {
                name: "DJI Matrice 400 + Zenmuse L3 (100 MP · 12K · LiDAR 350 kHz · hexadeca · AGL)",
                sensorW: 17.3,
                sensorH: 13.0,
                focal: 14.0,
                rgbMp: 100,
                rgbWidthPx: 12288,
                rgbHeightPx: 8192,
                pixel: 17.3 / 12288,
                /** Curva + tips — calibrado vs duração Pilot (média 6 setores). */
                turnTimeSec: 19,
                imuCalibMin: 2.0,
                imuCalibrationDefault: true,
                ascDescSpeed: { up: 10, down: 8 },
                maxHorizontalSpeedMps: 25,
                takeOffSpeedMps: 25,
                safeTakeoffAltM: 20,
                maxWindMps: 12,
                windComfortMps: 7,
                gustFactorOverWind: 1.15,
                rainWarnPct: 30,
                rainBlockPct: 52,
                defaultSpeed: 11,
                defaultBattTime: 45,
                defaultBatteryCount: 6,
                defaultAltitudeM: 120,
                defaultFrontOverlapPct: 70,
                defaultCameraSideOverlapPct: 75,
                defaultLidarSideOverlapPct: 60,
                defaultMarginM: 10,
                defaultCourseAngleDeg: 85,
                heightModeAgl: true,
                battReserveMin: 8,
                batterySwapMin: 9,
                preflightMinPerFlight: 6,
                dailySetupMin: 18,
                lidarPPS: 350000,
                lidarReturns: 16,
                lidarScanningMode: "nonRepetitive",
                /** FOV efectivo médio nos 6 setores (≈71 m @120 m / side 60%). */
                lidarHFovDeg: 73.0,
                /** Extra fotos por faixa — calibrado vs Pilot. */
                photoEndsPerLine: 2.0,
                /** Intervalo longitudinal efectivo @120 m / front 70% (média Pilot ≈31,9 m/img). */
                photoSpacingRefM: 31.9,
                photoSpacingRefAltM: 120,
                lidarMaxRangeM350k: 700,
                lidarAccuracyRefAltM: 120,
                /** WPML template.kml (DJI Cloud API v1.15 — mapping2d). */
                wpml: {
                    droneEnumValue: 89,
                    droneSubEnumValue: 0,
                    payloadEnumValue: 65534,
                    payloadPositionIndex: 0,
                    heightMode: "aboveGroundLevel",
                    surfaceFollowModeEnable: 1,
                    caliFlightEnable: 1,
                    shootType: "time",
                    takeOffSecurityHeight: 20,
                    payloadParam: {
                        returnMode: "dualReturn",
                        samplingRate: 350000,
                        scanningMode: "nonRepetitive",
                        imageFormat: "wide",
                    },
                },
            },
            /**
             * DJI Mavic 3E (Wide 4/3 CMOS 20 MP) — specs enterprise.dji.com/mavic-3-enterprise/specs
             * Sensor 4/3: 17.3×13.0 mm · 5280×3956 · eq. 24 mm (f física ≈12.29 mm · FOV 84° diag.).
             * Malha por FOV RGB (não LiDAR). WPML: droneEnumValue 77 / payloadEnumValue 66.
             *
             * Calibração vs FlightHub 2 «Rota da área» (0,27137 km² · 120 m AGL · 15 m/s ·
             * RGB 80×80 · margem 10 m): 9,370 km · 12 m 50 s · 421 fotos.
             * Swath ≈169 m @120 m → faixas ≈33,8 m @80%; curvas +~1,32×espaçamento;
             * foto efectiva ≈22,9 m; slowdown ≈9 s/curva.
             */
            m3e: {
                name: "DJI Mavic 3E (Wide 4/3 CMOS · 20 MP · 24 mm eq.)",
                hasLidar: false,
                sensorW: 17.3,
                sensorH: 13.0,
                focal: 12.29,
                rgbMp: 20,
                rgbWidthPx: 5280,
                rgbHeightPx: 3956,
                pixel: 17.3 / 5280,
                turnTimeSec: 9,
                imuCalibMin: 0,
                imuCalibrationDefault: false,
                ascDescSpeed: { up: 6, down: 6 },
                maxHorizontalSpeedMps: 15,
                takeOffSpeedMps: 10,
                safeTakeoffAltM: 20,
                maxWindMps: 12,
                windComfortMps: 8,
                gustFactorOverWind: 1.15,
                rainWarnPct: 30,
                rainBlockPct: 50,
                defaultSpeed: 15,
                defaultBattTime: 32,
                defaultBatteryCount: 3,
                defaultAltitudeM: 120,
                defaultFrontOverlapPct: 80,
                defaultCameraSideOverlapPct: 80,
                defaultLidarSideOverlapPct: 80,
                defaultMarginM: 10,
                defaultCourseAngleDeg: 0,
                heightModeAgl: false,
                battReserveMin: 6,
                batterySwapMin: 5,
                preflightMinPerFlight: 4,
                dailySetupMin: 10,
                lidarPPS: 0,
                lidarReturns: 0,
                lidarScanningMode: null,
                lidarHFovDeg: 84,
                photoEndsPerLine: 2.5,
                /** Intervalo longitudinal efectivo @120 m / front 80% (FlightHub 2 ≈22,9 m/img). */
                photoSpacingRefM: 22.9,
                photoSpacingRefAltM: 120,
                /**
                 * Comprimento extra das ligações U (FlightHub inclui na distância).
                 * Factor × espaçamento × (nFaixas−1); 1,32 ≈ +44 m/curva @80%/120 m.
                 */
                turnPathSpacingFactor: 1.32,
                lidarMaxRangeM350k: 0,
                lidarAccuracyRefAltM: 120,
                wpml: {
                    droneEnumValue: 77,
                    droneSubEnumValue: 0,
                    payloadEnumValue: 66,
                    payloadPositionIndex: 0,
                    heightMode: "relativeToStartPoint",
                    surfaceFollowModeEnable: 0,
                    caliFlightEnable: 0,
                    shootType: "time",
                    takeOffSecurityHeight: 20,
                    payloadParam: {
                        imageFormat: "wide",
                    },
                },
            },
        };

        function getDroneUiInputs() {
            const profile = activeProfile || DRONE_PROFILES.m400_l3;
            const speed =
                parseFloat(
                    (document.getElementById("drone-speed") || {}).value
                ) || profile.defaultSpeed;
            const battTimeMin =
                parseFloat(
                    (document.getElementById("battery-time") || {}).value
                ) || profile.defaultBattTime;
            const battCount =
                parseInt(
                    String(
                        (document.getElementById("battery-count") || {}).value ||
                            profile.defaultBatteryCount ||
                            4
                    ),
                    10
                ) || profile.defaultBatteryCount || 4;
            return { profile, speed, battTimeMin, battCount };
        }

        function getAircraftClimateLimits(profile) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            const windMaxKmh = Math.round((p.maxWindMps || 12) * 3.6);
            const windSoftKmh = Math.round(
                (p.windComfortMps != null
                    ? p.windComfortMps
                    : (p.maxWindMps || 12) * 0.58) * 3.6
            );
            const gustFactor =
                p.gustFactorOverWind != null ? p.gustFactorOverWind : 1.15;
            const gustMaxKmh =
                p.maxGustKmh != null
                    ? Math.round(p.maxGustKmh)
                    : Math.round(windMaxKmh * gustFactor);
            return {
                windMaxKmh,
                windSoftKmh,
                gustMaxKmh,
                rainWarnPct: p.rainWarnPct != null ? p.rainWarnPct : 32,
                rainBlockPct: p.rainBlockPct != null ? p.rainBlockPct : 52,
            };
        }

        function getAircraftSwapMin(profile) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            return p.batterySwapMin != null ? p.batterySwapMin : 7;
        }

        function getAircraftDailySetupMin(profile) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            if (p.dailySetupMin != null) return p.dailySetupMin;
            return (p.imuCalibMin || 2) + 14;
        }

        function getAircraftPreflightMin(profile) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            return p.preflightMinPerFlight != null ? p.preflightMinPerFlight : 5;
        }

        function getUsableBatteryMinutes(battTimeMin, profile) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            const reserve = p.battReserveMin != null ? p.battReserveMin : 6;
            return Math.max(8, battTimeMin - reserve);
        }

        function computeAircraftMissionMinutes(
            rawFlightTimeMin,
            flightsNeeded,
            profile
        ) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            const flights = Math.max(1, flightsNeeded || 1);
            const raw = Math.max(0, Number(rawFlightTimeMin) || 0);
            const swapOverheadMin =
                Math.max(0, flights - 1) * getAircraftSwapMin(p);
            const preflightOverheadMin = flights * getAircraftPreflightMin(p);
            const totalTimeMin = raw + swapOverheadMin + preflightOverheadMin;
            return {
                rawFlightTimeMin: raw,
                flightsNeeded: flights,
                swapOverheadMin,
                preflightOverheadMin,
                totalTimeMin,
            };
        }

        /** Dias de calendário para concluir a missão (janela 08–12/13–15, baterias e setup diário). */
        function estimateOperationalCalendarDays(
            flightsNeeded,
            totalMissionMin,
            inputs
        ) {
            inputs = inputs || getDroneUiInputs();
            const profile = inputs.profile;
            const battCount = Math.max(1, inputs.battCount);
            const opsCap =
                typeof window.getOpsWindowFlightCapacityMin === "function"
                    ? window.getOpsWindowFlightCapacityMin()
                    : 360;
            const dailySetup = getAircraftDailySetupMin(profile);
            const usableBatt = getUsableBatteryMinutes(
                inputs.battTimeMin,
                profile
            );
            const effectiveDailyCap = Math.min(
                battCount * usableBatt,
                Math.max(25, opsCap - dailySetup)
            );
            const flights = Math.max(1, flightsNeeded || 1);
            const missionMin = Math.max(1, Number(totalMissionMin) || 1);
            const daysByTime = Math.ceil(
                missionMin / Math.max(30, effectiveDailyCap)
            );
            const avgSortieMin = missionMin / flights;
            const swapMin = getAircraftSwapMin(profile);
            const sortieBlockMin = avgSortieMin + swapMin * 0.65;
            const sortiesPerDay = Math.max(
                1,
                Math.min(
                    battCount,
                    Math.floor(
                        Math.max(25, opsCap - dailySetup) /
                            Math.max(12, sortieBlockMin)
                    )
                )
            );
            const daysBySorties = Math.ceil(flights / sortiesPerDay);
            return Math.max(1, daysByTime, daysBySorties);
        }

        /** Previsão impossibilita voo (síntese «EVITAR», score < 50). Dias «ATENÇÃO» não acrescentam calendário. */
        function isFlightBlockedByWeather(fused, profile) {
            if (!fused) return false;
            if (fused.rainProb == null && fused.windKmh == null) return false;
            const score = climateDayViabilityScore(
                fused.rainProb,
                fused.windKmh,
                fused.gustKmh,
                profile
            );
            return score < 50;
        }

        /** Percorre o calendário a partir da data de início; dias inviáveis são saltados e prolongam o período. */
        function estimateCalendarSpanWithWeather(startIso, operationalDays, profile) {
            if (!startIso || operationalDays < 1) {
                return { calendarDays: Math.max(1, operationalDays || 1), blockedDays: 0 };
            }
            if (!globalForecastData || !globalForecastData.dates) {
                return { calendarDays: operationalDays, blockedDays: 0 };
            }
            let opsDone = 0;
            let calendarIdx = 0;
            let blockedDays = 0;
            const maxLookahead = operationalDays + 21;
            while (opsDone < operationalDays && calendarIdx < maxLookahead) {
                const dateStr = addDaysToISODate(startIso, calendarIdx);
                if (!dateStr) break;
                const fused = getFusedClimateForDay(dateStr);
                calendarIdx++;
                if (isFlightBlockedByWeather(fused, profile)) {
                    blockedDays++;
                    continue;
                }
                opsDone++;
            }
            return {
                calendarDays: Math.max(operationalDays, calendarIdx),
                blockedDays,
            };
        }

        function updateClimateCampaignSummaryLine(
            operationalDays,
            calendarDays,
            blockedDays
        ) {
            const el = document.getElementById("clima-campanha-linha");
            if (!el) return;
            const lim = getAircraftClimateLimits();
            const shortName = String(activeProfile.name || "UAV").split("(")[0].trim();
            const parts = [
                `${shortName} · vento operacional até ${lim.windMaxKmh} km/h · rajada ${lim.gustMaxKmh} km/h · chuva crítica >${lim.rainBlockPct}%`,
            ];
            if (operationalDays > 0) {
                let span =
                    `${operationalDays} dia(s) de voo efectivo → ${calendarDays} calendário`;
                if (blockedDays > 0) {
                    span += ` (${blockedDays} inviável${blockedDays > 1 ? "eis" : ""} na previsão)`;
                }
                parts.push(span);
            }
            el.textContent = parts.join(" · ");
        }

        let activeProfile = DRONE_PROFILES['m400_l3'];

        let stats = {
            areaKm2: 0, areaHa: 0, distanceKm: 0, numLines: 0, gcpCount: 0, checkCount: 0, imagesCount: 0, lidarPoints: '0', filename: "Área de voo", scheduleText: "Não definida", detLinearMin: 0, detTurnsMin: 0,
            wxDays: 0, wxAvgTemp: 0, wxMaxRain: 0, wxMaxWind: 0, wxMaxGust: 0, wxScore: 0, wxStatusLabel: 'Desconhecido', wxStatusColor: '#64748b',
            wxSourceLine: '', wxInpeCondition: '', centroidLat: null, centroidLng: null,
            daysOperational: 0, daysWeatherBlocked: 0,
            sirgasUtmZone: null,
            sirgasUtmSouth: null,
            sirgasEpsg: null,
            sirgasUtmE: null,
            sirgasUtmN: null,
            sirgasCrsLabel: null,
            airspaceRisk: 'low', airspaceMsg: 'Espaço Aéreo Livre', nearestAirportDist: null, nearestAirportName: '',
            nearestAirportLat: null, nearestAirportLon: null,
            coneOverlapKm2: null, coneOverlapHa: null,
            pdfMunicipio: null, pdfUf: null,
            singleAoiUpload: false,
            aoiPartCount: 1
        };

        function refreshStatsSirgasUtm() {
            stats.sirgasUtmZone = null;
            stats.sirgasUtmSouth = null;
            stats.sirgasEpsg = null;
            stats.sirgasUtmE = null;
            stats.sirgasUtmN = null;
            stats.sirgasCrsLabel = null;
            if (stats.centroidLng == null || stats.centroidLat == null) return;
            if (typeof computeSirgasUtmForLngLat !== "function") return;
            const m = computeSirgasUtmForLngLat(stats.centroidLng, stats.centroidLat);
            if (!m) return;
            stats.sirgasUtmZone = m.zone;
            stats.sirgasUtmSouth = m.south;
            stats.sirgasEpsg = m.epsg;
            stats.sirgasUtmE = m.east;
            stats.sirgasUtmN = m.north;
            stats.sirgasCrsLabel = m.crsLabel + (m.epsg != null ? " · " + m.epsgLabel : "");
        }

        const progressBar = document.getElementById('progress-bar');
        const progressPercent = document.getElementById('progress-percent');
        const statusText = document.getElementById('status-text');

        function init() {
            lucide.createIcons();
            const today = new Date();
            const yyyy = today.getFullYear();
            const mm = String(today.getMonth() + 1).padStart(2, '0');
            const dd = String(today.getDate()).padStart(2, '0');
            const todayStr = `${yyyy}-${mm}-${dd}`;
            
            const dateInput = document.getElementById('flight-start-date');
            dateInput.value = todayStr;
            dateInput.min = todayStr;
            window.__lockCampaignStartDate = false;
            applyProfileUiVisibility(activeProfile);
            bindGeodnetCredsUi();
            initMissionConfigDialog();

            const MAP_MAX_ZOOM = 22;
            const TRANSPARENT_TILE =
                "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
            const imageryOpts = {
                maxZoom: MAP_MAX_ZOOM,
                errorTileUrl: TRANSPARENT_TILE,
                keepBuffer: 6,
                updateWhenZooming: false,
                updateWhenIdle: true,
            };
            /** Esri por baixo (CORS / PDF); sobrepõe-se se o Google falhar no zoom. */
            const esriImagery = L.tileLayer(
                "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
                Object.assign({}, imageryOpts, {
                    attribution: "Esri, Maxar, Earthstar Geographics",
                    maxNativeZoom: 18,
                    crossOrigin: "Anonymous",
                })
            );
            /** Google Satellite — nativo até ~21, depois o Leaflet amplia o último nível. */
            const googleImagery = L.tileLayer(
                "https://mt{s}.google.com/vt/lyrs=s&hl=pt-BR&x={x}&y={y}&z={z}",
                Object.assign({}, imageryOpts, {
                    subdomains: ["0", "1", "2", "3"],
                    attribution: "Imagem © Google",
                    maxNativeZoom: 21,
                })
            );
            const cartoLabels = L.tileLayer(
                "https://{s}.basemaps.cartocdn.com/rastertiles/voyager_only_labels/{z}/{x}/{y}{r}.png",
                {
                    attribution: "© CARTO, OSM",
                    crossOrigin: "Anonymous",
                    subdomains: "abcd",
                    maxZoom: MAP_MAX_ZOOM,
                    maxNativeZoom: 20,
                    errorTileUrl: TRANSPARENT_TILE,
                    keepBuffer: 4,
                    updateWhenZooming: false,
                }
            );
            baseImageryFallbackLayer = esriImagery;
            baseImageryLayer = googleImagery;
            baseLabelsLayer = cartoLabels;

            map = L.map("map", {
                zoomControl: false,
                layers: [esriImagery, googleImagery, cartoLabels],
                preferCanvas: true,
                maxZoom: MAP_MAX_ZOOM,
                fadeAnimation: false,
            }).setView([-15.78, -47.93], 4);
            window.__aeroplanMap = map;
            L.control.scale({ imperial: false, position: 'bottomleft', maxWidth: 200 }).addTo(map);

            map.createPane("pane_campaign");
            map.getPane("pane_campaign").style.zIndex = 390;
            map.createPane("pane_bairros_seq");
            map.getPane("pane_bairros_seq").style.zIndex = 395;
            map.createPane('pane_aoi'); map.getPane('pane_aoi').style.zIndex = 400;
            map.createPane('pane_airspace'); map.getPane('pane_airspace').style.zIndex = 300;
            map.createPane('pane_cone_overlap'); map.getPane('pane_cone_overlap').style.zIndex = 425;
            map.createPane('pane_rbmc'); map.getPane('pane_rbmc').style.zIndex = 450;
            
            campaignLayerGroup.addTo(map);
            bairrosChoroplethLayerGroup.addTo(map);
            aoiLayerGroup.addTo(map);
            airspaceLayerGroup.addTo(map);
            flightLayerGroup.addTo(map);
            pointsLayerGroup.addTo(map);
            coneOverlapLayerGroup.addTo(map);
            rbmcLayerGroup.addTo(map);

            // Adicionar Controlo de Zoom nativo noutra posição
            L.control.zoom({ position: 'topleft' }).addTo(map);

            initInteractiveMapLayersPanel();
            initDraggableMapFloatingPanels();

            document.getElementById('aoi-upload').addEventListener('change', async function(e) {
                const picked = Array.from(e.target.files || []);
                if (!picked.length) return;

                const kmlFiles = picked.filter((f) =>
                    /\.(kml|kmz)$/i.test(f.name)
                );

                if (picked.length > 1) {
                    if (!kmlFiles.length) {
                        alert(
                            "Multiseleção suportada para ficheiros KML/KMZ.\n\nSeleccione vários .kml ou .kmz (Ctrl+clique) ou um único GeoJSON/ZIP."
                        );
                        e.target.value = "";
                        return;
                    }
                    if (kmlFiles.length !== picked.length) {
                        const ok = confirm(
                            `${picked.length - kmlFiles.length} ficheiro(s) ignorado(s) (só KML/KMZ entram no lote).\n\nContinuar com ${kmlFiles.length} ficheiro(s) KML/KMZ?`
                        );
                        if (!ok) {
                            e.target.value = "";
                            return;
                        }
                    }
                    if (
                        kmlFiles.length >= 2 &&
                        typeof window.ingestBairrosKmlFiles === "function"
                    ) {
                        setUI("loading");
                        updateProgress(
                            8,
                            `A importar ${kmlFiles.length} ficheiros KML/KMZ…`
                        );
                        stats.singleAoiUpload = false;
                        try {
                            await window.ingestBairrosKmlFiles(kmlFiles);
                        } catch (err) {
                            alert(
                                `Erro ao carregar lote KML: ${err.message}`
                            );
                            setUI("welcome");
                        }
                        e.target.value = "";
                        return;
                    }
                }

                const file = kmlFiles[0] || picked[0];
                if (!file) {
                    e.target.value = "";
                    return;
                }
                setUI('loading');
                updateProgress(10, `Processando Polígono: ${file.name}...`);
                stats.filename = file.name;
                stats.singleAoiUpload = true;
                
                try {
                    let geojson = null;
                    const ext = file.name.split('.').pop().toLowerCase();
                    if (ext === 'zip') {
                        const buffer = await file.arrayBuffer();
                        try {
                            geojson = await shp(buffer);
                        } catch (shpErr) {
                            geojson = await geojsonFromKmzArrayBuffer(buffer);
                        }
                    } else if (ext === 'kml' || ext === 'kmz') {
                        geojson = await parseKmlFileForBatch(file);
                    } else if (ext === 'geojson' || ext === 'json') {
                        geojson = JSON.parse(await file.text());
                    } else {
                        throw new Error("Formato não suportado. Use KMZ, KML, ZIP(SHP) ou GeoJSON.");
                    }
                    updateProgress(40, "A definir Limites e Malha...");
                    const batchJobs =
                        typeof extractBairroJobsFromGeojson === "function"
                            ? extractBairroJobsFromGeojson(geojson, file.name, {
                                  splitMultiPolygon: true,
                              })
                            : [];
                    if (
                        batchJobs.length > 1 &&
                        typeof window.ingestBairrosMultipolygonKml === "function"
                    ) {
                        const useBatch = confirm(
                            `O ficheiro contém ${batchJobs.length} polígonos.\n\n` +
                                "OK — Importar como lote (escolher polígono prioritário ★ e ordem por proximidade)\n" +
                                "Cancelar — Tratar como uma única área de levantamento"
                        );
                        if (useBatch) {
                            stats.singleAoiUpload = false;
                            await window.ingestBairrosMultipolygonKml(file);
                            setUI("results");
                            e.target.value = "";
                            return;
                        }
                    }
                    await processAOI(geojson);
                } catch (err) {
                    alert(`Erro ao carregar o polígono / área de voo: ${err.message}`);
                    setUI('welcome');
                }
                e.target.value = '';
            });

            map.on('click', (e) => {
                if (window.__controlPointDragLock) return;
                if (!currentTool || !aoiFC) return;
                addPoint(e.latlng.lat, e.latlng.lng, currentTool === 'gcp' ? 'GCP' : 'CHECK');
            });

            map.on("mousemove", (e) => {
                const lat = e.latlng.lat;
                const lng = e.latlng.lng;
                const elLat = document.getElementById("coord-lat");
                const elLng = document.getElementById("coord-lng");
                const elUtm = document.getElementById("coord-utm");
                if (elLat) elLat.textContent = `${lat.toFixed(5)}°`;
                if (elLng) elLng.textContent = `${lng.toFixed(5)}°`;
                if (elUtm && typeof projectSirgasUtmEn === "function") {
                    let z = stats.sirgasUtmZone;
                    let south = stats.sirgasUtmSouth;
                    if (z == null || south == null) {
                        const m = typeof computeSirgasUtmForLngLat === "function" ? computeSirgasUtmForLngLat(lng, lat) : null;
                        if (m) {
                            z = m.zone;
                            south = m.south;
                        }
                    }
                    if (z != null && south != null) {
                        const en = projectSirgasUtmEn(lng, lat, z, south);
                        if (en)
                            elUtm.textContent = `E ${en.east.toFixed(1)} · N ${en.north.toFixed(1)} m · UTM ${z}${south ? "S" : "N"} (SIRGAS2000)`;
                        else elUtm.textContent = "UTM —";
                    } else elUtm.textContent = "UTM —";
                }
            });
        }

        function layerToggleChecked(id) {
            const el = document.getElementById(id);
            return !el || el.checked;
        }

        function setOverlayGroupVisible(group, visible) {
            if (!map || !group) return;
            if (visible && !map.hasLayer(group)) group.addTo(map);
            if (!visible && map.hasLayer(group)) map.removeLayer(group);
        }

        function applyInteractiveMapLayerVisibility() {
            if (!map) return;
            const choroplethCapture = window.__aeroplanChoroplethCapture === true;
            const choroplethOnMap =
                bairrosChoroplethLayerGroup &&
                bairrosChoroplethLayerGroup.getLayers().length > 0;
            if (baseImageryFallbackLayer && map.hasLayer(baseImageryFallbackLayer)) {
                map.removeLayer(baseImageryFallbackLayer);
            }
            if (baseImageryLayer && map.hasLayer(baseImageryLayer)) map.removeLayer(baseImageryLayer);
            if (baseLabelsLayer && map.hasLayer(baseLabelsLayer)) map.removeLayer(baseLabelsLayer);
            const showImagery = layerToggleChecked("layer-toggle-imagery");
            if (showImagery && baseImageryFallbackLayer) map.addLayer(baseImageryFallbackLayer);
            if (showImagery && baseImageryLayer) map.addLayer(baseImageryLayer);
            if (layerToggleChecked("layer-toggle-labels") && baseLabelsLayer) map.addLayer(baseLabelsLayer);

            setOverlayGroupVisible(campaignLayerGroup, !!campaignAoiFC);
            setOverlayGroupVisible(
                bairrosChoroplethLayerGroup,
                choroplethCapture || choroplethOnMap
            );
            setOverlayGroupVisible(
                aoiLayerGroup,
                !choroplethCapture && layerToggleChecked("layer-toggle-aoi")
            );
            setOverlayGroupVisible(
                flightLayerGroup,
                false
            );
            setOverlayGroupVisible(
                pointsLayerGroup,
                layerToggleChecked("layer-toggle-points") &&
                    !choroplethCapture &&
                    !choroplethOnMap
            );
            setOverlayGroupVisible(
                airspaceLayerGroup,
                !choroplethCapture && layerToggleChecked("layer-toggle-airspace")
            );
            setOverlayGroupVisible(
                coneOverlapLayerGroup,
                !choroplethCapture && layerToggleChecked("layer-toggle-cone-overlap")
            );
            setOverlayGroupVisible(
                rbmcLayerGroup,
                !choroplethCapture && layerToggleChecked("layer-toggle-rbmc")
            );
        }

        function initInteractiveMapLayersPanel() {
            const btn = document.getElementById("map-layers-panel-btn");
            const body = document.getElementById("map-layers-panel-body");
            const panel = document.getElementById("map-layers-panel");
            if (btn && body) {
                btn.addEventListener("click", () => {
                    body.classList.toggle("hidden");
                    const open = !body.classList.contains("hidden");
                    btn.setAttribute("aria-expanded", open ? "true" : "false");
                    if (panel) panel.classList.toggle("map-layers-panel--collapsed", !open);
                });
            }
            const ids = [
                "layer-toggle-imagery",
                "layer-toggle-labels",
                "layer-toggle-aoi",
                "layer-toggle-points",
                "layer-toggle-airspace",
                "layer-toggle-cone-overlap",
                "layer-toggle-rbmc",
            ];
            ids.forEach((id) => {
                const el = document.getElementById(id);
                if (el) {
                    el.addEventListener("change", () => {
                        applyInteractiveMapLayerVisibility();
                        if (
                            id === "layer-toggle-points" &&
                            typeof window.hasBairrosKmlBatch === "function" &&
                            window.hasBairrosKmlBatch() &&
                            typeof window.refreshBairrosChoroplethDisplay === "function"
                        ) {
                            window.refreshBairrosChoroplethDisplay({
                                fitMap: false,
                                schedulePreview: false,
                            });
                        }
                    });
                }
            });
            applyInteractiveMapLayerVisibility();
            if (typeof lucide !== "undefined") lucide.createIcons();
        }

        function getCaptureZoneEl() {
            return document.getElementById("capture-zone");
        }

        function ensureFloatingPanelUsesLeftTop(panel) {
            if (!panel || panel.dataset.dragReady === "1") return;
            const parent = getCaptureZoneEl();
            if (!parent) return;
            const pr = parent.getBoundingClientRect();
            const r = panel.getBoundingClientRect();
            panel.style.left = Math.round(r.left - pr.left + parent.scrollLeft) + "px";
            panel.style.top = Math.round(r.top - pr.top + parent.scrollTop) + "px";
            panel.style.right = "auto";
            panel.style.bottom = "auto";
            panel.dataset.dragReady = "1";
        }

        function clampPanelToParent(panel) {
            const parent = getCaptureZoneEl();
            if (!parent || !panel) return;
            let l = parseFloat(panel.style.left);
            let t = parseFloat(panel.style.top);
            if (Number.isNaN(l)) l = 0;
            if (Number.isNaN(t)) t = 0;
            const maxL = Math.max(0, parent.clientWidth - panel.offsetWidth);
            const maxT = Math.max(0, parent.clientHeight - panel.offsetHeight);
            panel.style.left = Math.round(Math.max(0, Math.min(l, maxL))) + "px";
            panel.style.top = Math.round(Math.max(0, Math.min(t, maxT))) + "px";
        }

        function bindDraggableFloatingPanel(panel, handle) {
            if (!panel || !handle) return;
            let drag = false;
            let startX = 0;
            let startY = 0;
            let startLeft = 0;
            let startTop = 0;

            function onPointerMove(clientX, clientY) {
                if (!drag) return;
                const parent = getCaptureZoneEl();
                if (!parent) return;
                const dx = clientX - startX;
                const dy = clientY - startY;
                let nl = startLeft + dx;
                let nt = startTop + dy;
                const maxL = Math.max(0, parent.clientWidth - panel.offsetWidth);
                const maxT = Math.max(0, parent.clientHeight - panel.offsetHeight);
                nl = Math.max(0, Math.min(nl, maxL));
                nt = Math.max(0, Math.min(nt, maxT));
                panel.style.left = Math.round(nl) + "px";
                panel.style.top = Math.round(nt) + "px";
            }

            function endDrag() {
                if (!drag) return;
                drag = false;
                panel.style.zIndex = "1000";
                document.removeEventListener("mousemove", onMouseMove);
                document.removeEventListener("mouseup", onMouseUp);
                document.removeEventListener("touchmove", onTouchMove);
                document.removeEventListener("touchend", onTouchEnd);
                document.removeEventListener("touchcancel", onTouchEnd);
            }

            function onMouseMove(e) {
                onPointerMove(e.clientX, e.clientY);
            }

            function onMouseUp() {
                endDrag();
            }

            function onTouchMove(e) {
                if (e.touches.length !== 1) return;
                e.preventDefault();
                onPointerMove(e.touches[0].clientX, e.touches[0].clientY);
            }

            function onTouchEnd() {
                endDrag();
            }

            function startDrag(clientX, clientY) {
                ensureFloatingPanelUsesLeftTop(panel);
                clampPanelToParent(panel);
                const parent = getCaptureZoneEl();
                if (!parent) return;
                drag = true;
                startX = clientX;
                startY = clientY;
                startLeft = parseFloat(panel.style.left) || 0;
                startTop = parseFloat(panel.style.top) || 0;
                panel.style.zIndex = "1100";
                document.addEventListener("mousemove", onMouseMove);
                document.addEventListener("mouseup", onMouseUp);
            }

            handle.addEventListener("mousedown", (e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                e.stopPropagation();
                startDrag(e.clientX, e.clientY);
            });

            handle.addEventListener(
                "touchstart",
                (e) => {
                    if (e.touches.length !== 1) return;
                    e.preventDefault();
                    ensureFloatingPanelUsesLeftTop(panel);
                    clampPanelToParent(panel);
                    drag = true;
                    startX = e.touches[0].clientX;
                    startY = e.touches[0].clientY;
                    startLeft = parseFloat(panel.style.left) || 0;
                    startTop = parseFloat(panel.style.top) || 0;
                    panel.style.zIndex = "1100";
                    document.addEventListener("touchmove", onTouchMove, { passive: false });
                    document.addEventListener("touchend", onTouchEnd);
                    document.addEventListener("touchcancel", onTouchEnd);
                },
                { passive: false }
            );
        }

        function initDraggableMapFloatingPanels() {
            bindDraggableFloatingPanel(
                document.getElementById("map-layers-panel"),
                document.getElementById("map-layers-drag-handle")
            );
            bindDraggableFloatingPanel(
                document.getElementById("legend-panel"),
                document.getElementById("legend-panel-drag-handle")
            );
            bindDraggableFloatingPanel(
                document.getElementById("bairros-choropleth-legend"),
                document.getElementById("bairros-choropleth-legend-drag-handle")
            );
            bindDraggableFloatingPanel(
                document.getElementById("mission-config-legend"),
                document.getElementById("mission-config-legend-drag-handle")
            );
            window.addEventListener("resize", () => {
                const lp = document.getElementById("map-layers-panel");
                const leg = document.getElementById("legend-panel");
                const choroLeg = document.getElementById("bairros-choropleth-legend");
                const missionLeg = document.getElementById("mission-config-legend");
                if (lp && lp.dataset.dragReady === "1") clampPanelToParent(lp);
                if (leg && leg.dataset.dragReady === "1") clampPanelToParent(leg);
                if (choroLeg && choroLeg.dataset.dragReady === "1") {
                    clampPanelToParent(choroLeg);
                }
                if (missionLeg && missionLeg.dataset.dragReady === "1") {
                    clampPanelToParent(missionLeg);
                }
            });
            if (typeof lucide !== "undefined") lucide.createIcons();
            const choroLegendBody = document.getElementById(
                "bairros-choropleth-legend-body"
            );
            if (choroLegendBody) {
                choroLegendBody.addEventListener(
                    "wheel",
                    (e) => {
                        e.stopPropagation();
                    },
                    { passive: true }
                );
            }
        }

        window.centerMap = function() {
            if (
                typeof window.__fitBairrosChoroplethOnMap === "function" &&
                window.__fitBairrosChoroplethOnMap()
            ) {
                return;
            }
            if (aoiLayer) {
                map.fitBounds(aoiLayer.getBounds(), { padding: [28, 28], maxZoom: 18 });
            }
        };

        function mergeAoiFeaturesToSingle(features) {
            if (!features?.length) return null;
            if (features.length === 1) return features[0];
            try {
                let merged = turf.clone(features[0]);
                for (let i = 1; i < features.length; i++) {
                    const u = turf.union(merged, features[i]);
                    if (u?.geometry) merged = u;
                }
                return turf.truncate(turf.rewind(merged, { reverse: true }), { precision: 6 });
            } catch (e) {
                console.warn("União do limite municipal falhou; a usar o maior polígono.", e);
                let best = features[0];
                let bestA = 0;
                features.forEach((f) => {
                    const a = turf.area(f);
                    if (a > bestA) {
                        bestA = a;
                        best = f;
                    }
                });
                return best;
            }
        }

        /** Importação «Área de levantamento»: 1 ficheiro = 1 limite (não separar MultiPolygon nem Placemarks auxiliares). */
        function extractAoiPolygonsFromGeojson(geojson, sourceFileName) {
            const fc = normalizeGeojsonToFeatureCollection(geojson);
            const polys = [];
            const lineCandidates = [];
            fc.features.forEach((f) => {
                if (!f?.geometry) return;
                const t = f.geometry.type;
                if (t === "Polygon" || t === "MultiPolygon") {
                    try {
                        polys.push(
                            turf.truncate(turf.rewind(f, { reverse: true }), { precision: 6 })
                        );
                    } catch (_) {
                        polys.push(f);
                    }
                    return;
                }
                if (t === "LineString") lineCandidates.push(f);
            });
            if (!polys.length && lineCandidates.length) {
                lineCandidates.forEach((f) => {
                    let coords = f.geometry.coordinates;
                    if (coords?.length >= 3) {
                        const first = coords[0];
                        const last = coords[coords.length - 1];
                        if (first[0] !== last[0] || first[1] !== last[1]) {
                            coords = [...coords, [...first]];
                        }
                        if (coords.length >= 4) {
                            try {
                                const poly = turf.truncate(
                                    turf.rewind(
                                        turf.feature({ type: "Polygon", coordinates: [coords] }, f.properties || {}),
                                        { reverse: true }
                                    ),
                                    { precision: 6 }
                                );
                                polys.push(poly);
                            } catch (_) {}
                        }
                    }
                });
            }
            if (!polys.length) return [];

            const rawCount = polys.length;
            if (polys.length === 1) {
                stats.aoiPartCount = 1;
                return polys;
            }

            const src = String(sourceFileName || "").toLowerCase();
            const municipalHint = /limite|municipal|municipio|contorno|projeto|levantamento|territorial/.test(src);
            if (municipalHint && polys.length > 1) {
                const areas = polys.map((p) => turf.area(p));
                const total = areas.reduce((s, a) => s + a, 0);
                const maxIdx = areas.indexOf(Math.max(...areas));
                if (total > 0 && areas[maxIdx] / total >= 0.85) {
                    stats.aoiPartCount = rawCount;
                    return [polys[maxIdx]];
                }
            }

            let out = mergeAoiFeaturesToSingle(polys);
            stats.aoiPartCount = rawCount;
            return out ? [out] : polys.slice(0, 1);
        }

        async function processAOI(geojson) {
            const keepSingleAoi = stats.singleAoiUpload;
            limparMapa();
            stats.singleAoiUpload = keepSingleAoi;

            rawAOIFeatures = extractAoiPolygonsFromGeojson(geojson, stats.filename);

            if (rawAOIFeatures.length === 0) throw new Error("Não foram encontrados polígonos válidos.");
            aoiFC = turf.featureCollection(rawAOIFeatures);
            
            aoiLayer = L.geoJSON(aoiFC, { pane: 'pane_aoi', style: { color: '#ec4899', weight: 3, fillOpacity: 0.15, fillColor: '#ec4899', dashArray: '5, 5' } }).addTo(aoiLayerGroup);
            map.fitBounds(aoiLayer.getBounds(), { padding: [28, 28], maxZoom: 18 });
            applyInteractiveMapLayerVisibility();

            const centroid = turf.centroid(aoiFC);
            const lng = centroid.geometry.coordinates[0];
            const lat = centroid.geometry.coordinates[1];
            stats.centroidLat = lat;
            stats.centroidLng = lng;
            refreshStatsSirgasUtm();

            applyAreaMetricsToStats(computeGeojsonAreaMetrics(aoiFC));
            const displayName = formatAoiDisplayName(getAoiPolygonRawName());
            document.getElementById('res-name').textContent =
                displayName.length > 28
                    ? displayName.substring(0, 28) + "…"
                    : displayName;
            updateResAreaUi(stats.areaKm2, stats.areaHa);
            updateLegendAreaQuantities();

            updateRecommendedPoints();

            // Espaço aéreo, bases NTRIP e meteorologia são independentes: correm em paralelo,
            // cada uma com limite de tempo, para uma API lenta não bloquear (nem atrasar) as outras.
            updateProgress(60, "A consultar espaço aéreo, bases NTRIP e meteorologia...");
            const withTimeout = (p, ms, label) =>
                Promise.race([
                    Promise.resolve(p),
                    new Promise((_, rej) =>
                        setTimeout(() => rej(new Error(label + ": tempo esgotado")), ms)
                    ),
                ]);
            const steps = [
                ["Espaço aéreo", () => fetchAirspaceData(aoiFC), 45000],
                ["Bases NTRIP", () => fetchRBMC(aoiFC), 30000],
                ["Meteorologia", () => fetchWeather(lat, lng), 30000],
            ];
            const results = await Promise.allSettled(
                steps.map(([label, fn, ms]) => withTimeout(fn(), ms, label))
            );
            results.forEach((r, i) => {
                if (r.status === "rejected") console.warn("[AeroPlan] " + steps[i][0] + ":", r.reason);
            });

            setCampaignAoiFromCurrent();
            recalculateFlight();
            const partNote =
                stats.aoiPartCount > 1
                    ? ` · ${stats.aoiPartCount} fragmento(s) unificados em 1 limite`
                    : "";
            updateProgress(100, `1 polígono de levantamento${partNote}`);
            setTimeout(() => setUI('results'), 500);
        }

        function pushPolygonsFromGeojsonInto(geojson, out) {
            turf.flatten(geojson).features.forEach((f) => {
                if (
                    f.geometry &&
                    (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon")
                ) {
                    try {
                        out.push(
                            turf.truncate(turf.rewind(f, { reverse: true }), { precision: 6 })
                        );
                    } catch (_) {
                        out.push(f);
                    }
                }
            });
        }

        function sanitizeBairroNomeFromKml(raw) {
            if (raw == null || raw === "") return "";
            return String(raw)
                .replace(/<[^>]*>/g, " ")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 80);
        }

        /**
         * Divide um KML/GeoJSON em jobs de bairro — um Placemark por job.
         * MultiPolygon mantém-se inteiro salvo opts.splitMultiPolygon === true
         * (cada polígono do MultiPolygon vira um bairro).
         */
        function normalizeGeojsonToFeatureCollection(geojson) {
            if (!geojson) return turf.featureCollection([]);
            if (geojson.type === "FeatureCollection") return geojson;
            if (geojson.type === "Feature") return turf.featureCollection([geojson]);
            if (
                geojson.type === "Polygon" ||
                geojson.type === "MultiPolygon"
            ) {
                return turf.featureCollection([turf.feature(geojson)]);
            }
            return turf.featureCollection([]);
        }

        /** Área geodésica (m²) — soma de Polygon/MultiPolygon no GeoJSON (SIRGAS2000/WGS84). */
        function computeGeojsonAreaMetrics(geojson) {
            const empty = { areaM2: 0, areaKm2: 0, areaHa: 0, polygonCount: 0 };
            if (!geojson) return empty;
            try {
                const fc = normalizeGeojsonToFeatureCollection(geojson);
                let areaM2 = 0;
                let polygonCount = 0;
                fc.features.forEach((f) => {
                    if (!f || !f.geometry) return;
                    const t = f.geometry.type;
                    if (t === "Polygon") {
                        areaM2 += turf.area(f);
                        polygonCount += 1;
                    } else if (t === "MultiPolygon") {
                        areaM2 += turf.area(f);
                        polygonCount += (f.geometry.coordinates || []).length;
                    }
                });
                if (areaM2 <= 0) return empty;
                const areaKm2 = areaM2 / 1e6;
                return {
                    areaM2,
                    areaKm2,
                    areaHa: areaM2 / 10000,
                    polygonCount,
                };
            } catch (_) {
                return empty;
            }
        }

        function applyAreaMetricsToStats(areaMetrics) {
            const m = areaMetrics || {};
            stats.areaKm2 = Math.max(0, Number(m.areaKm2) || 0);
            stats.areaHa = Math.max(0, Number(m.areaHa) || stats.areaKm2 * 100);
            stats.aoiPartCount =
                m.polygonCount > 0 ? m.polygonCount : stats.aoiPartCount || 1;
        }

        function updateResAreaUi(km2, ha) {
            const km = Math.max(0, Number(km2) || 0);
            const hectares =
                ha != null && !Number.isNaN(Number(ha))
                    ? Number(ha)
                    : km * 100;
            const kmEl = document.getElementById("res-area");
            const haEl = document.getElementById("res-area-ha");
            if (kmEl) kmEl.textContent = km.toFixed(2);
            if (haEl) haEl.textContent = hectares.toFixed(1);
        }

        function expandPolygonFeatureParts(feat, splitMultiPolygon) {
            if (!feat || !feat.geometry) return [];
            const g = feat.geometry;
            if (g.type === "Polygon") {
                return [feat];
            }
            if (g.type === "MultiPolygon") {
                if (!splitMultiPolygon) {
                    return [feat];
                }
                return g.coordinates.map((coords, i) =>
                    turf.feature(
                        { type: "Polygon", coordinates: coords },
                        Object.assign({}, feat.properties || {}, {
                            bairro_part: i + 1,
                        })
                    )
                );
            }
            if (g.type === "GeometryCollection" && g.geometries) {
                const out = [];
                g.geometries.forEach((geom) => {
                    out.push(
                        ...expandPolygonFeatureParts(
                            turf.feature(geom, feat.properties || {}),
                            splitMultiPolygon
                        )
                    );
                });
                return out;
            }
            return [];
        }

        function extractBairroJobsFromGeojson(geojson, sourceName, opts) {
            opts = opts || {};
            const splitMultiPolygon = !!opts.splitMultiPolygon;
            if (!geojson) return [];
            const sourceBase = String(sourceName || "bairros")
                .replace(/\.(kml|kmz)$/i, "")
                .replace(/[\\/:*?"<>|]/g, "_")
                .slice(0, 48);
            const jobs = [];
            const seenNames = {};
            normalizeGeojsonToFeatureCollection(geojson).features.forEach((f) => {
                const parts = expandPolygonFeatureParts(f, splitMultiPolygon);
                parts.forEach((rawPart, partIdx) => {
                    if (
                        !rawPart.geometry ||
                        (rawPart.geometry.type !== "Polygon" &&
                            rawPart.geometry.type !== "MultiPolygon")
                    ) {
                        return;
                    }
                    let feat;
                    try {
                        feat = turf.truncate(
                            turf.rewind(rawPart, { reverse: true }),
                            { precision: 6 }
                        );
                    } catch (_) {
                        feat = rawPart;
                    }
                    const props = feat.properties || {};
                    const djiMeta = getDjiBairroMetaFromProps(props);
                    let nome = sanitizeBairroNomeFromKml(
                        djiMeta.nome ||
                            props.name ||
                            props.Name ||
                            props.nome ||
                            props.Nome ||
                            props.title ||
                            props.Title
                    );
                    if (!nome) {
                        const desc = sanitizeBairroNomeFromKml(
                            props.description || props.Description
                        );
                        if (desc && desc.length <= 60) nome = desc;
                    }
                    if (!nome) nome = "Bairro " + (jobs.length + 1);
                    if (parts.length > 1 && splitMultiPolygon) {
                        nome =
                            nome +
                            " " +
                            String(partIdx + 1).padStart(2, "0");
                    }
                    const key = nome.toLowerCase();
                    if (seenNames[key]) {
                        seenNames[key]++;
                        nome = nome + " (" + seenNames[key] + ")";
                    } else {
                        seenNames[key] = 1;
                    }
                    const slug = nome
                        .normalize("NFD")
                        .replace(/[\u0300-\u036f]/g, "")
                        .replace(/[\\/:*?"<>|]/g, "")
                        .replace(/\s+/g, "_")
                        .slice(0, 40);
                    let codigo = djiMeta.codigo || "";
                    if (parts.length > 1 && splitMultiPolygon && codigo) {
                        codigo =
                            codigo +
                            "_" +
                            String(partIdx + 1).padStart(2, "0");
                    }
                    let filename;
                    if (opts.djiPilot2 && codigo) {
                        filename = codigo + "_" + (slug || "bairro") + ".kmz";
                    } else {
                        filename =
                            sourceBase +
                            "__" +
                            (slug || "bairro_" + (jobs.length + 1)) +
                            ".kml";
                    }
                    jobs.push({
                        nome,
                        filename,
                        djiCodigo: codigo || null,
                        djiNome: djiMeta.nome || nome,
                        geojson: turf.featureCollection([feat]),
                    });
                });
            });
            return jobs;
        }

        function getDjiBairroMetaFromProps(props) {
            const p = props || {};
            const nome = sanitizeBairroNomeFromKml(
                p.bairro_nome ||
                    p.nome ||
                    p.Nome ||
                    p.name ||
                    p.Name ||
                    p.NOME ||
                    ""
            );
            const codigo = String(
                p.codigo || p.Codigo || p.code || p.CODE || p.id || p.ID || ""
            ).trim();
            return { nome, codigo };
        }

        function getDjiBairroMetaFromJob(job) {
            if (!job) return { nome: "", codigo: "" };
            if (job.djiCodigo || job.djiNome) {
                return {
                    nome: job.djiNome || job.nome || "",
                    codigo: job.djiCodigo || "",
                };
            }
            const polys = job.geojson ? getBairroPolygonFeatures(job.geojson) : [];
            if (polys.length) {
                return getDjiBairroMetaFromProps(polys[0].properties);
            }
            return { nome: job.nome || "", codigo: "" };
        }

        function escapeXmlText(s) {
            return String(s == null ? "" : s)
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;");
        }

        /** Nome ASCII para XML/ficheiros DJI (evita acentos e caracteres especiais). */
        function sanitizePilot2XmlName(s) {
            return (
                String(s == null ? "" : s)
                    .normalize("NFD")
                    .replace(/[\u0300-\u036f]/g, "")
                    .replace(/[\\/:*?"<>|]/g, "_")
                    .replace(/\s+/g, "_")
                    .replace(/_+/g, "_")
                    .replace(/^_|_$/g, "") || "Bairro"
            );
        }

        function getDjiPilot2MissionParamsFromDom() {
            const p = activeProfile || DRONE_PROFILES.m400_l3;
            const num = (id, fallback) => {
                const el = document.getElementById(id);
                if (el && el.value !== "" && Number.isFinite(Number(el.value))) {
                    return Number(el.value);
                }
                return fallback;
            };
            return {
                altitudeM: num("flight-alt", p.defaultAltitudeM || 120),
                altitudeMode: (() => {
                    const el = document.getElementById("flight-alt-mode");
                    return el && el.value ? String(el.value) : "AGL";
                })(),
                speedMs: num("drone-speed", p.defaultSpeed || 11),
                overlapW: num(
                    "flight-lat",
                    p.defaultCameraSideOverlapPct || 75
                ),
                overlapH: num(
                    "flight-front",
                    p.defaultFrontOverlapPct || 70
                ),
                lidarOverlapW: num(
                    "flight-lidar-side",
                    p.defaultLidarSideOverlapPct || 60
                ),
                marginM: num("flight-margin", p.defaultMarginM || 10),
                courseAngleDeg: num(
                    "flight-course",
                    p.defaultCourseAngleDeg || 85
                ),
                imuCalibration: (() => {
                    const el = document.getElementById("flight-imu-cal");
                    if (el) return !!el.checked;
                    return !!p.imuCalibrationDefault;
                })(),
            };
        }

        /** Largura de faixa LiDAR (m) à altitude AGL. */
        function getLidarSwathWidthM(altM, profile) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            const fov = Number(p.lidarHFovDeg) || 73.0;
            const alt = Math.max(1, Number(altM) || 120);
            return 2 * alt * Math.tan((fov * Math.PI) / 360);
        }

        /** Perfis sem LiDAR (ex.: Mavic 3E) espaçam faixas pelo FOV RGB. */
        function profileHasLidar(profile) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            if (p.hasLidar === false) return false;
            return Number(p.lidarPPS) > 0;
        }

        function getRgbSwathWidthM(altM, profile) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            const alt = Math.max(1, Number(altM) || 120);
            const focal = Math.max(0.1, Number(p.focal) || 12.29);
            return (Number(p.sensorW) * alt) / focal;
        }

        /** Espaçamento entre faixas (m) — LiDAR (M400+L3) ou RGB lateral (Mavic 3E). */
        function getFlightLineSpacingM(opts) {
            opts = opts || {};
            const p = activeProfile || DRONE_PROFILES.m400_l3;
            const mission = getDjiPilot2MissionParamsFromDom();
            const alt = opts.altitudeM != null ? opts.altitudeM : mission.altitudeM;
            if (profileHasLidar(p)) {
                const lidarSide =
                    opts.lidarOverlapW != null
                        ? opts.lidarOverlapW
                        : mission.lidarOverlapW;
                const swath = getLidarSwathWidthM(alt, p);
                const overlapFrac = Math.min(0.95, Math.max(0, lidarSide / 100));
                return Math.max(5, swath * (1 - overlapFrac));
            }
            const camSide =
                opts.cameraSideOverlapPct != null
                    ? opts.cameraSideOverlapPct
                    : mission.overlapW;
            const swath = getRgbSwathWidthM(alt, p);
            const overlapFrac = Math.min(0.95, Math.max(0, camSide / 100));
            return Math.max(5, swath * (1 - overlapFrac));
        }

        function applyProfileUiVisibility(profile) {
            const p = profile || activeProfile || DRONE_PROFILES.m400_l3;
            const lidar = profileHasLidar(p);
            const lidarWrap =
                document.getElementById("mission-lidar-overlap-wrap") ||
                (document.getElementById("flight-lidar-side")
                    ? document.getElementById("flight-lidar-side").closest("div")
                    : null);
            if (lidarWrap) lidarWrap.classList.toggle("hidden", !lidar);
            const lidarStat = document.getElementById("stat-lidar-card");
            if (lidarStat) lidarStat.classList.toggle("hidden", !lidar);
            const imuRow = document.getElementById("flight-imu-cal")
                ? document.getElementById("flight-imu-cal").closest("label")
                : null;
            if (imuRow) imuRow.classList.toggle("hidden", !p.imuCalibrationDefault && !lidar);
            const hint = document.getElementById("equipment-profile-hint");
            if (hint) {
                hint.textContent = lidar
                    ? "Calibrado vs Pilot 2 Vitória (6 setores, compromisso): 120 m AGL · LiDAR 60% · ≈71 m faixas · RGB 75%/70% · 11 m/s · rumo 85° · margem 10 m"
                    : "Calibrado vs FlightHub 2: 120 m AGL · RGB 80% × 80% · 15 m/s · rumo 0° · margem 10 m · malha por FOV da câmara";
            }
        }

        /**
         * Distância entre fotos (m) — teoria óptica × calibração Pilot
         * (média empírica ≈31,9 m/img @120 m / front 70%).
         */
        function getPhotoSpacingM(opts) {
            opts = opts || {};
            const p = activeProfile || DRONE_PROFILES.m400_l3;
            const mission = getDjiPilot2MissionParamsFromDom();
            const alt =
                opts.altitudeM != null ? Number(opts.altitudeM) : mission.altitudeM;
            const front =
                opts.overlapH != null ? Number(opts.overlapH) : mission.overlapH;
            const footprintH = (p.sensorH * alt) / p.focal;
            const theory = Math.max(
                0.5,
                footprintH * (1 - Math.min(0.95, Math.max(0, front / 100)))
            );
            const refM = Number(p.photoSpacingRefM);
            const refAlt = Number(p.photoSpacingRefAltM) || 120;
            if (refM > 0 && refAlt > 0) {
                /** Escala linear com altitude; factor front relativo aos 70% de referência. */
                const frontRef = p.defaultFrontOverlapPct || 70;
                const theoryRef =
                    (p.sensorH * refAlt) /
                    p.focal *
                    (1 - frontRef / 100);
                const calibFactor = theoryRef > 0 ? refM / theoryRef : 1;
                return Math.max(0.5, theory * calibFactor);
            }
            return theory;
        }

        /** Polígono de malha = AOI expandido pela margem (m). */
        function getBufferedAoiForFlightLines(clipPoly, marginM) {
            if (!clipPoly) return null;
            const m = Math.max(0, Number(marginM) || 0);
            if (m <= 0) return clipPoly;
            try {
                const buf = turf.buffer(clipPoly, m / 1000, {
                    units: "kilometers",
                });
                if (buf && buf.geometry) return buf;
            } catch (_) {}
            return clipPoly;
        }

        /** Configuração WPML do perfil activo (drone/payload/altura — spec template.kml mapping2d). */
        function getDjiWpmlConfigFromActiveProfile() {
            const p =
                activeProfile && activeProfile.wpml ? activeProfile.wpml : {};
            return {
                droneEnumValue:
                    p.droneEnumValue != null ? Number(p.droneEnumValue) : 89,
                droneSubEnumValue:
                    p.droneSubEnumValue != null ? Number(p.droneSubEnumValue) : 0,
                payloadEnumValue:
                    p.payloadEnumValue != null
                        ? Number(p.payloadEnumValue)
                        : 65534,
                payloadPositionIndex:
                    p.payloadPositionIndex != null
                        ? Number(p.payloadPositionIndex)
                        : 0,
                heightMode: p.heightMode || "aboveGroundLevel",
                surfaceFollowModeEnable:
                    p.surfaceFollowModeEnable != null
                        ? Number(p.surfaceFollowModeEnable)
                        : 1,
                caliFlightEnable:
                    p.caliFlightEnable != null ? Number(p.caliFlightEnable) : 1,
                takeOffSecurityHeight:
                    p.takeOffSecurityHeight != null
                        ? Number(p.takeOffSecurityHeight)
                        : 20,
                payloadParam: p.payloadParam || null,
            };
        }

        function buildWpmlPayloadParamXml(wpmlCfg) {
            const pp = wpmlCfg && wpmlCfg.payloadParam;
            if (!pp) return "";
            const idx =
                wpmlCfg.payloadPositionIndex != null
                    ? wpmlCfg.payloadPositionIndex
                    : 0;
            let xml =
                "    <wpml:payloadParam>\n" +
                "      <wpml:payloadPositionIndex>" +
                idx +
                "</wpml:payloadPositionIndex>\n";
            if (pp.returnMode) {
                xml +=
                    "      <wpml:returnMode>" +
                    escapeXmlText(pp.returnMode) +
                    "</wpml:returnMode>\n";
            }
            if (pp.samplingRate != null) {
                xml +=
                    "      <wpml:samplingRate>" +
                    pp.samplingRate +
                    "</wpml:samplingRate>\n";
            }
            if (pp.scanningMode) {
                xml +=
                    "      <wpml:scanningMode>" +
                    escapeXmlText(pp.scanningMode) +
                    "</wpml:scanningMode>\n";
            }
            if (pp.imageFormat) {
                xml +=
                    "      <wpml:imageFormat>" +
                    escapeXmlText(pp.imageFormat) +
                    "</wpml:imageFormat>\n";
            }
            xml += "    </wpml:payloadParam>\n";
            return xml;
        }

        function getBairroPolygonRingFromGeojson(geojson) {
            const main =
                getLargestBairroPolygonFeature(geojson) ||
                (getBairroPolygonFeatures(geojson)[0] || null);
            if (!main || !main.geometry || main.geometry.type !== "Polygon") {
                return null;
            }
            let ring = main.geometry.coordinates[0];
            if (!ring || !ring.length) return null;
            try {
                ring = turf.truncate(
                    turf.rewind(turf.polygon([ring]), { reverse: false }),
                    { precision: 8 }
                ).geometry.coordinates[0];
            } catch (_) {}
            return ring;
        }

        /** Coordenadas numa linha: pilot2/wpml = lon,lat,0 (clampToGround) | plain = lon,lat */
        function polygonCoordinatesKmlFromGeojson(geojson, mode) {
            const ring = getBairroPolygonRingFromGeojson(geojson);
            if (!ring) return "";
            const withZ = mode === "wpml" || mode === "pilot2";
            const parts = ring.map(function (c) {
                return withZ
                    ? c[0] + "," + c[1] + ",0"
                    : c[0] + "," + c[1];
            });
            const first = ring[0];
            const last = ring[ring.length - 1];
            if (first[0] !== last[0] || first[1] !== last[1]) {
                parts.push(
                    withZ
                        ? first[0] + "," + first[1] + ",0"
                        : first[0] + "," + first[1]
                );
            }
            return parts.join(" ");
        }

        function getBairroPolygonCentroidFromGeojson(geojson) {
            const main =
                getLargestBairroPolygonFeature(geojson) ||
                (getBairroPolygonFeatures(geojson)[0] || null);
            if (!main) return null;
            try {
                return turf.centroid(main).geometry.coordinates;
            } catch (_) {
                return null;
            }
        }

        /** KML «limpo» para DJI Pilot 2 — igual ao nucleo_urbano.kml (Placemark no Document, clampToGround, Z=0). */
        function buildKmlForBairroPilot2(job, opts) {
            opts = opts || {};
            if (!job || !job.geojson) {
                throw new Error("Bairro sem geometria.");
            }
            const meta = getDjiBairroMetaFromJob(job);
            const nome = sanitizePilot2XmlName(meta.nome || job.nome || "Bairro");
            const coords = polygonCoordinatesKmlFromGeojson(job.geojson, "pilot2");
            if (!coords) {
                throw new Error("Polígono inválido para «" + nome + "».");
            }
            return (
                '<?xml version="1.0" encoding="UTF-8"?>\n' +
                '<kml xmlns="http://www.opengis.net/kml/2.2">\n' +
                "  <Document>\n" +
                "    <name>" +
                escapeXmlText(nome) +
                "</name>\n" +
                "    <Placemark>\n" +
                "      <name>" +
                escapeXmlText(nome) +
                "</name>\n" +
                "      <Polygon>\n" +
                "        <altitudeMode>clampToGround</altitudeMode>\n" +
                "        <outerBoundaryIs>\n" +
                "          <LinearRing>\n" +
                "            <coordinates>\n" +
                "              " +
                coords +
                "\n" +
                "            </coordinates>\n" +
                "          </LinearRing>\n" +
                "        </outerBoundaryIs>\n" +
                "      </Polygon>\n" +
                "    </Placemark>\n" +
                "  </Document>\n" +
                "</kml>"
            );
        }

        /** template.kml WPML mapping2d — estrutura wpmz/ exigida pelo Pilot 2 (Importar rota KMZ). */
        function buildWpmlTemplateKmlForBairroPilot2(job, opts) {
            opts = opts || {};
            if (!job || !job.geojson) {
                throw new Error("Bairro sem geometria.");
            }
            const mission = getDjiPilot2MissionParamsFromDom();
            const wpmlCfg = getDjiWpmlConfigFromActiveProfile();
            const alt =
                opts.altitudeM != null
                    ? Number(opts.altitudeM)
                    : mission.altitudeM;
            const speed =
                opts.speedMs != null ? Number(opts.speedMs) : mission.speedMs;
            const overlapH =
                opts.overlapH != null ? Number(opts.overlapH) : mission.overlapH;
            const overlapW =
                opts.overlapW != null ? Number(opts.overlapW) : mission.overlapW;
            const lidarOverlapW =
                opts.lidarOverlapW != null
                    ? Number(opts.lidarOverlapW)
                    : mission.lidarOverlapW;
            const marginM =
                opts.marginM != null ? Number(opts.marginM) : mission.marginM;
            const courseDeg =
                opts.courseAngleDeg != null
                    ? Number(opts.courseAngleDeg)
                    : mission.courseAngleDeg;
            const takeOffSafe =
                wpmlCfg.takeOffSecurityHeight != null
                    ? wpmlCfg.takeOffSecurityHeight
                    : activeProfile.safeTakeoffAltM || 20;
            const transitSpeed = Math.min(
                activeProfile.takeOffSpeedMps || 25,
                activeProfile.maxHorizontalSpeedMps || 25
            );
            const caliFlight =
                wpmlCfg.caliFlightEnable != null
                    ? Number(wpmlCfg.caliFlightEnable)
                    : mission.imuCalibration
                      ? 1
                      : 0;
            const meta = getDjiBairroMetaFromJob(job);
            const nome = sanitizePilot2XmlName(meta.nome || job.nome || "Bairro");
            const coords = polygonCoordinatesKmlFromGeojson(job.geojson, "wpml");
            if (!coords) {
                throw new Error("Polígono inválido para «" + nome + "».");
            }
            const centroid = getBairroPolygonCentroidFromGeojson(job.geojson);
            const takeOffRef = centroid
                ? centroid[1] +
                  "," +
                  centroid[0] +
                  "," +
                  Math.round(alt)
                : "";
            const surfaceFollow = wpmlCfg.surfaceFollowModeEnable ? 1 : 0;
            const payloadParamXml = buildWpmlPayloadParamXml(wpmlCfg);
            const now = Date.now();
            return (
                '<?xml version="1.0" encoding="UTF-8"?>\n' +
                '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="http://www.dji.com/wpmz/1.0.2">\n' +
                "<Document>\n" +
                "  <wpml:author>AeroPlan</wpml:author>\n" +
                "  <wpml:createTime>" +
                now +
                "</wpml:createTime>\n" +
                "  <wpml:updateTime>" +
                now +
                "</wpml:updateTime>\n" +
                "  <wpml:missionConfig>\n" +
                "    <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>\n" +
                "    <wpml:finishAction>goHome</wpml:finishAction>\n" +
                "    <wpml:exitOnRCLost>goContinue</wpml:exitOnRCLost>\n" +
                "    <wpml:executeRCLostAction>hover</wpml:executeRCLostAction>\n" +
                "    <wpml:takeOffSecurityHeight>" +
                takeOffSafe +
                "</wpml:takeOffSecurityHeight>\n" +
                (takeOffRef
                    ? "    <wpml:takeOffRefPoint>" +
                      takeOffRef +
                      "</wpml:takeOffRefPoint>\n" +
                      "    <wpml:takeOffRefPointAGLHeight>" +
                      Math.round(alt) +
                      "</wpml:takeOffRefPointAGLHeight>\n"
                    : "") +
                "    <wpml:globalTransitionalSpeed>" +
                transitSpeed +
                "</wpml:globalTransitionalSpeed>\n" +
                "    <wpml:droneInfo>\n" +
                "      <wpml:droneEnumValue>" +
                wpmlCfg.droneEnumValue +
                "</wpml:droneEnumValue>\n" +
                "      <wpml:droneSubEnumValue>" +
                wpmlCfg.droneSubEnumValue +
                "</wpml:droneSubEnumValue>\n" +
                "    </wpml:droneInfo>\n" +
                "    <wpml:payloadInfo>\n" +
                "      <wpml:payloadEnumValue>" +
                wpmlCfg.payloadEnumValue +
                "</wpml:payloadEnumValue>\n" +
                "      <wpml:payloadPositionIndex>" +
                wpmlCfg.payloadPositionIndex +
                "</wpml:payloadPositionIndex>\n" +
                "    </wpml:payloadInfo>\n" +
                "  </wpml:missionConfig>\n" +
                "  <Folder>\n" +
                "    <wpml:templateType>mapping2d</wpml:templateType>\n" +
                "    <wpml:templateId>0</wpml:templateId>\n" +
                "    <wpml:waylineCoordinateSysParam>\n" +
                "      <wpml:coordinateMode>WGS84</wpml:coordinateMode>\n" +
                "      <wpml:heightMode>" +
                escapeXmlText(wpmlCfg.heightMode) +
                "</wpml:heightMode>\n" +
                "      <wpml:globalShootHeight>" +
                alt +
                "</wpml:globalShootHeight>\n" +
                "      <wpml:positioningType>GPS</wpml:positioningType>\n" +
                "      <wpml:surfaceFollowModeEnable>" +
                surfaceFollow +
                "</wpml:surfaceFollowModeEnable>\n" +
                (surfaceFollow
                    ? "      <wpml:surfaceRelativeHeight>" +
                      alt +
                      "</wpml:surfaceRelativeHeight>\n"
                    : "") +
                "    </wpml:waylineCoordinateSysParam>\n" +
                payloadParamXml +
                "    <wpml:autoFlightSpeed>" +
                speed +
                "</wpml:autoFlightSpeed>\n" +
                "    <wpml:shootType>time</wpml:shootType>\n" +
                "    <wpml:direction>" +
                Math.round(courseDeg) +
                "</wpml:direction>\n" +
                "    <wpml:margin>" +
                Math.round(marginM) +
                "</wpml:margin>\n" +
                "    <wpml:overlap>\n" +
                "      <wpml:orthoLidarOverlapH>" +
                Math.round(overlapH) +
                "</wpml:orthoLidarOverlapH>\n" +
                "      <wpml:orthoLidarOverlapW>" +
                Math.round(lidarOverlapW) +
                "</wpml:orthoLidarOverlapW>\n" +
                "      <wpml:orthoCameraOverlapH>" +
                Math.round(overlapH) +
                "</wpml:orthoCameraOverlapH>\n" +
                "      <wpml:orthoCameraOverlapW>" +
                Math.round(overlapW) +
                "</wpml:orthoCameraOverlapW>\n" +
                "    </wpml:overlap>\n" +
                "    <wpml:elevationOptimizeEnable>0</wpml:elevationOptimizeEnable>\n" +
                "    <wpml:caliFlightEnable>" +
                caliFlight +
                "</wpml:caliFlightEnable>\n" +
                "    <wpml:ellipsoidHeight>" +
                alt +
                "</wpml:ellipsoidHeight>\n" +
                "    <wpml:height>" +
                alt +
                "</wpml:height>\n" +
                "    <Placemark>\n" +
                "      <name>" +
                escapeXmlText(nome) +
                "</name>\n" +
                "      <Polygon>\n" +
                "        <outerBoundaryIs>\n" +
                "          <LinearRing>\n" +
                "            <coordinates>" +
                coords +
                "</coordinates>\n" +
                "          </LinearRing>\n" +
                "        </outerBoundaryIs>\n" +
                "      </Polygon>\n" +
                "    </Placemark>\n" +
                "  </Folder>\n" +
                "</Document>\n" +
                "</kml>"
            );
        }

        function getBairroPolygonFeatures(geojson) {
            const polys = [];
            if (!geojson) return polys;
            try {
                turf.flatten(geojson).features.forEach((f) => {
                    if (
                        f.geometry &&
                        (f.geometry.type === "Polygon" ||
                            f.geometry.type === "MultiPolygon")
                    ) {
                        polys.push(f);
                    }
                });
            } catch (_) {}
            return polys;
        }

        function getLargestBairroPolygonFeature(geojson) {
            const polys = getBairroPolygonFeatures(geojson);
            if (!polys.length) return null;
            let main = polys[0];
            let mainArea = turf.area(main);
            for (let i = 1; i < polys.length; i++) {
                const a = turf.area(polys[i]);
                if (a > mainArea) {
                    mainArea = a;
                    main = polys[i];
                }
            }
            return main;
        }

        function pointInBairroPolygons(lng, lat, polys) {
            if (!polys || !polys.length) return true;
            if (!Number.isFinite(lng) || !Number.isFinite(lat)) return false;
            try {
                const pt = turf.point([lng, lat]);
                return polys.some((poly) => turf.booleanPointInPolygon(pt, poly));
            } catch (_) {
                return false;
            }
        }

        /**
         * Ponto do rótulo 01, 02… dentro do polígono principal do bairro (não o centróide
         * matemático da coleção, que pode cair no mar ou fora de multipolígonos).
         */
        function getBairroLabelLatLng(geojson) {
            const polys = getBairroPolygonFeatures(geojson);
            if (!polys.length) return null;
            const main = getLargestBairroPolygonFeature(geojson) || polys[0];
            const tries = [];

            function pushTry(pt) {
                if (!pt || !pt.geometry) return;
                tries.push(pt);
            }
            try {
                pushTry(turf.pointOnFeature(main));
            } catch (_) {}
            try {
                pushTry(turf.centerOfMass(main));
            } catch (_) {}
            try {
                pushTry(turf.centroid(main));
            } catch (_) {}
            sampleInteriorLabelLatLngs(polys, null, 12).forEach((p) => {
                try {
                    pushTry(turf.point([p.lng, p.lat]));
                } catch (_) {}
            });

            for (let i = 0; i < tries.length; i++) {
                const lng = tries[i].geometry.coordinates[0];
                const lat = tries[i].geometry.coordinates[1];
                if (pointInBairroPolygons(lng, lat, polys)) {
                    return { lat, lng };
                }
            }
            try {
                const bbox = turf.bbox(turf.featureCollection(polys));
                const lng = (bbox[0] + bbox[2]) / 2;
                const lat = (bbox[1] + bbox[3]) / 2;
                if (pointInBairroPolygons(lng, lat, polys)) {
                    return { lat, lng };
                }
            } catch (_) {}
            return null;
        }

        window.getBairroLabelLatLng = getBairroLabelLatLng;

        function buildChoroplethMarkerTooltip(job, seqNum, areaTxt, daysTxt) {
            const nome = job && job.nome ? String(job.nome) : "Bairro";
            return (
                "<div style='font-size:10px;line-height:1.35;min-width:120px;'>" +
                "<b style='color:#312e81;'>" +
                String(seqNum).padStart(2, "0") +
                " · " +
                nome.replace(/</g, "&lt;") +
                "</b><br/>" +
                "<span style='color:#059669;font-weight:700;'>" +
                areaTxt +
                "</span><br/>" +
                daysTxt +
                "</div>"
            );
        }

        function buildChoroplethMarkerIconHtml(spec) {
            const seqStr = String(spec.seqNum).padStart(2, "0");
            if (spec.exportMode && spec.usePill) {
                const cls =
                    "bairro-seq-marker__pill" +
                    (spec.exportMode ? " bairro-seq-marker__pill--export" : "") +
                    (spec.isPriority ? " bairro-seq-marker__pill--priority" : "");
                return (
                    '<div class="' +
                    cls +
                    '">' +
                    '<span class="bairro-seq-marker__pill-seq">' +
                    seqStr +
                    (spec.isPriority ? " ★" : "") +
                    "</span>" +
                    (spec.daysShort
                        ? '<span class="bairro-seq-marker__pill-sub">' +
                          spec.daysShort +
                          "</span>"
                        : "") +
                    "</div>"
                );
            }
            const cls =
                "bairro-seq-marker__badge" +
                (spec.exportMode ? " bairro-seq-marker__badge--export" : "") +
                (spec.isPriority ? " bairro-seq-marker__badge--priority" : "");
            return (
                '<div class="' +
                cls +
                '">' +
                seqStr +
                (spec.isPriority
                    ? '<span class="bairro-seq-marker__star">★</span>'
                    : "") +
                "</div>"
            );
        }

        function getChoroplethMarkerIconSize(spec) {
            if (spec.markerSize) return spec.markerSize;
            if (spec.exportMode && spec.usePill) {
                return { w: 48, h: spec.daysShort ? 36 : 28 };
            }
            if (spec.exportMode) {
                return { w: 28, h: 28 };
            }
            return { w: 22, h: 22 };
        }

        function choroplethCandidateAcceptable(map, cand, size, polys, mode) {
            if (mode === "center") {
                return choroplethMarkerInsidePolygons(
                    map,
                    cand.lat,
                    cand.lng,
                    size,
                    polys,
                    { centerOnly: true }
                );
            }
            if (mode === "relaxed") {
                return choroplethMarkerInsidePolygons(
                    map,
                    cand.lat,
                    cand.lng,
                    size,
                    polys,
                    { relaxed: true }
                );
            }
            return choroplethMarkerInsidePolygons(
                map,
                cand.lat,
                cand.lng,
                size,
                polys
            );
        }

        function choroplethMarkerScreenRect(map, lat, lng, size, pad) {
            pad = pad == null ? 3 : pad;
            const base = map.latLngToContainerPoint([lat, lng]);
            return {
                x: base.x - size.w / 2 - pad,
                y: base.y - size.h / 2 - pad,
                w: size.w + pad * 2,
                h: size.h + pad * 2,
            };
        }

        function choroplethRectsOverlap(a, b) {
            return !(
                a.x + a.w < b.x ||
                b.x + b.w < a.x ||
                a.y + a.h < b.y ||
                b.y + b.h < a.y
            );
        }

        function choroplethMarkerInsidePolygons(map, lat, lng, size, polys, opts) {
            opts = opts || {};
            if (!polys || !polys.length) return true;
            if (!pointInBairroPolygons(lng, lat, polys)) return false;
            if (opts.centerOnly) return true;
            try {
                const base = map.latLngToContainerPoint([lat, lng]);
                const inset = opts.relaxed ? 1 : 2;
                const corners = [
                    [base.x - size.w / 2 + inset, base.y - size.h / 2 + inset],
                    [base.x + size.w / 2 - inset, base.y - size.h / 2 + inset],
                    [base.x - size.w / 2 + inset, base.y + size.h / 2 - inset],
                    [base.x + size.w / 2 - inset, base.y + size.h / 2 - inset],
                ];
                let inside = 0;
                for (let i = 0; i < corners.length; i++) {
                    const ll = map.containerPointToLatLng(
                        L.point(corners[i][0], corners[i][1])
                    );
                    if (pointInBairroPolygons(ll.lng, ll.lat, polys)) {
                        inside++;
                    }
                }
                if (opts.relaxed) {
                    return inside >= 2;
                }
                return inside === corners.length;
            } catch (_) {
                return pointInBairroPolygons(lng, lat, polys);
            }
        }

        function choroplethMarkerSizeCandidates(spec) {
            const base = getChoroplethMarkerIconSize(spec);
            const out = [base];
            if (spec.exportMode) {
                out.push(
                    { w: 22, h: 22 },
                    { w: 18, h: 18 },
                    { w: 16, h: 16 }
                );
            } else {
                out.push({ w: 18, h: 18 }, { w: 16, h: 16 });
            }
            return out;
        }

        function sampleInteriorLabelLatLngs(polys, anchor, maxCount) {
            maxCount = maxCount || 48;
            if (!polys.length) return [];
            const out = [];
            try {
                const fc = turf.featureCollection(polys);
                const bbox = turf.bbox(fc);
                const cols = Math.min(10, Math.max(4, Math.ceil(Math.sqrt(maxCount))));
                const rows = cols;
                const dx = (bbox[2] - bbox[0]) / cols;
                const dy = (bbox[3] - bbox[1]) / rows;
                for (let r = 0; r < rows; r++) {
                    for (let c = 0; c < cols; c++) {
                        const lng = bbox[0] + (c + 0.5) * dx;
                        const lat = bbox[1] + (r + 0.5) * dy;
                        if (pointInBairroPolygons(lng, lat, polys)) {
                            out.push({ lat, lng });
                        }
                    }
                }
            } catch (_) {}
            if (anchor && Number.isFinite(anchor.lat) && Number.isFinite(anchor.lng)) {
                out.sort((a, b) => {
                    const da =
                        (a.lat - anchor.lat) * (a.lat - anchor.lat) +
                        (a.lng - anchor.lng) * (a.lng - anchor.lng);
                    const db =
                        (b.lat - anchor.lat) * (b.lat - anchor.lat) +
                        (b.lng - anchor.lng) * (b.lng - anchor.lng);
                    return da - db;
                });
            }
            return out;
        }

        function buildChoroplethLabelOffsetPts() {
            const offsetPts = [[0, 0]];
            for (let ring = 1; ring <= 8; ring++) {
                const step = ring <= 4 ? 24 : ring <= 6 ? 18 : 14;
                for (let a = 0; a < 360; a += step) {
                    const rad = (a * Math.PI) / 180;
                    offsetPts.push([
                        Math.round(ring * 12 * Math.sin(rad)),
                        Math.round(ring * 12 * Math.cos(rad)),
                    ]);
                }
            }
            return offsetPts;
        }

        /** Posiciona rótulos dentro do polígono do bairro e sem sobreposição em ecrã. */
        function resolveChoroplethLabelPositions(specs, exportMode) {
            if (!map || !specs || !specs.length) return specs;
            map.invalidateSize();
            const offsetPts = buildChoroplethLabelOffsetPts();
            const sorted = specs
                .map((spec, idx) => {
                    const polys = spec.geojson
                        ? getBairroPolygonFeatures(spec.geojson)
                        : [];
                    let area = Infinity;
                    try {
                        if (polys.length) {
                            area = turf.area(turf.featureCollection(polys));
                        }
                    } catch (_) {}
                    return { spec, idx, polys, area };
                })
                .sort((a, b) => a.area - b.area || a.idx - b.idx);

            const placed = [];

            sorted.forEach(({ spec, polys }) => {
                const sizeOptions = choroplethMarkerSizeCandidates(spec);
                const anchor = { lat: spec.lat, lng: spec.lng };
                const candidates = [];
                const seen = {};

                function pushCandidate(lat, lng) {
                    const key = lat.toFixed(6) + "," + lng.toFixed(6);
                    if (seen[key]) return;
                    seen[key] = true;
                    candidates.push({ lat, lng });
                }

                pushCandidate(anchor.lat, anchor.lng);
                const base = map.latLngToContainerPoint([anchor.lat, anchor.lng]);
                for (let i = 0; i < offsetPts.length; i++) {
                    const fp = L.point(
                        base.x + offsetPts[i][0],
                        base.y + offsetPts[i][1]
                    );
                    const ll = map.containerPointToLatLng(fp);
                    pushCandidate(ll.lat, ll.lng);
                }
                sampleInteriorLabelLatLngs(polys, anchor, 96).forEach((p) =>
                    pushCandidate(p.lat, p.lng)
                );

                const fitModes = ["strict", "relaxed", "center"];
                let resolved = false;

                for (let si = 0; si < sizeOptions.length && !resolved; si++) {
                    const size = sizeOptions[si];
                    for (let mi = 0; mi < fitModes.length && !resolved; mi++) {
                        const mode = fitModes[mi];
                        for (let c = 0; c < candidates.length; c++) {
                            const cand = candidates[c];
                            if (
                                !choroplethCandidateAcceptable(
                                    map,
                                    cand,
                                    size,
                                    polys,
                                    mode
                                )
                            ) {
                                continue;
                            }
                            const rect = choroplethMarkerScreenRect(
                                map,
                                cand.lat,
                                cand.lng,
                                size
                            );
                            let clash = false;
                            for (let p = 0; p < placed.length; p++) {
                                if (choroplethRectsOverlap(rect, placed[p])) {
                                    clash = true;
                                    break;
                                }
                            }
                            if (clash) continue;
                            spec.lat = cand.lat;
                            spec.lng = cand.lng;
                            spec.markerSize = size;
                            placed.push(rect);
                            resolved = true;
                            break;
                        }
                    }
                }

                if (!resolved) {
                    let best = null;
                    let bestScore = Infinity;
                    for (let si = 0; si < sizeOptions.length; si++) {
                        const size = sizeOptions[si];
                        for (let mi = fitModes.length - 1; mi >= 0; mi--) {
                            const mode = fitModes[mi];
                            for (let c = 0; c < candidates.length; c++) {
                                const cand = candidates[c];
                                if (
                                    !choroplethCandidateAcceptable(
                                        map,
                                        cand,
                                        size,
                                        polys,
                                        mode
                                    )
                                ) {
                                    continue;
                                }
                                const rect = choroplethMarkerScreenRect(
                                    map,
                                    cand.lat,
                                    cand.lng,
                                    size
                                );
                                let overlap = 0;
                                for (let p = 0; p < placed.length; p++) {
                                    if (choroplethRectsOverlap(rect, placed[p])) {
                                        overlap++;
                                    }
                                }
                                const dist =
                                    (cand.lat - anchor.lat) *
                                        (cand.lat - anchor.lat) +
                                    (cand.lng - anchor.lng) *
                                        (cand.lng - anchor.lng);
                                const score =
                                    overlap * 1e6 +
                                    dist +
                                    si * 100 +
                                    mi * 10;
                                if (score < bestScore) {
                                    bestScore = score;
                                    best = { cand, rect, size };
                                }
                            }
                        }
                    }
                    if (best) {
                        spec.lat = best.cand.lat;
                        spec.lng = best.cand.lng;
                        spec.markerSize = best.size;
                        placed.push(best.rect);
                        resolved = true;
                    }
                }

                if (!resolved) {
                    spec.markerSize = sizeOptions[sizeOptions.length - 1];
                    placed.push(
                        choroplethMarkerScreenRect(
                            map,
                            spec.lat,
                            spec.lng,
                            spec.markerSize
                        )
                    );
                }
            });
            return specs;
        }

        function setCampaignAoiFromPolys(polys) {
            rawCampaignAOIFeatures = polys.map((f) => turf.clone(f));
            campaignAoiFC = turf.featureCollection(rawCampaignAOIFeatures);
            campaignAreaKm2 = turf.area(campaignAoiFC) / 1000000;
            redrawCampaignAoiLayer();
            updateCampaignAreaUi();
            if (campaignAreaKm2 > 0) {
                const profile = document.getElementById("area-profile");
                if (profile) updateRecommendedPoints();
            }
        }

        function setCampaignAoiFromCurrent() {
            if (!rawAOIFeatures.length) return false;
            setCampaignAoiFromPolys(rawAOIFeatures);
            return true;
        }

        function redrawCampaignAoiLayer() {
            campaignLayerGroup.clearLayers();
            if (!campaignAoiFC || !rawCampaignAOIFeatures.length) return;
            L.geoJSON(campaignAoiFC, {
                pane: "pane_campaign",
                style: {
                    color: "#38bdf8",
                    weight: 2,
                    fillColor: "#38bdf8",
                    fillOpacity: 0.04,
                    dashArray: "8, 6",
                },
            }).addTo(campaignLayerGroup);
            applyInteractiveMapLayerVisibility();
        }

        function getAoiFcForControlPoints() {
            return campaignAoiFC || aoiFC;
        }

        function getRawPolysForControlPoints() {
            return rawCampaignAOIFeatures.length ? rawCampaignAOIFeatures : rawAOIFeatures;
        }

        function updateCampaignAreaUi() {
            const hint = document.getElementById("campaign-points-hint");
            const line = document.getElementById("campaign-area-line");
            if (!hint) return;
            const legRow = document.getElementById("legend-row-campaign");
            const legKm = document.getElementById("legend-campaign-km2");
            if (campaignAoiFC && campaignAreaKm2 > 0) {
                hint.classList.remove("hidden");
                if (line) {
                    line.classList.remove("hidden");
                    line.textContent =
                        "Área do levantamento (GCP/Check): " +
                        campaignAreaKm2.toFixed(2) +
                        " km² · malha de voo calculada por bairro";
                }
                if (legRow) legRow.classList.remove("hidden");
                if (legKm) legKm.textContent = campaignAreaKm2.toFixed(2) + " km²";
            } else {
                hint.classList.add("hidden");
                if (line) line.classList.add("hidden");
                if (legRow) legRow.classList.add("hidden");
                if (legKm) legKm.textContent = "—";
            }
        }

        function clampControlPointLatLng(lat, lng) {
            const polys = getRawPolysForControlPoints();
            if (!polys || !polys.length) return L.latLng(lat, lng);
            const pt = turf.point([lng, lat]);
            for (let i = 0; i < polys.length; i++) {
                const f = polys[i];
                try {
                    if (
                        f &&
                        f.geometry &&
                        (f.geometry.type === "Polygon" ||
                            f.geometry.type === "MultiPolygon") &&
                        turf.booleanPointInPolygon(pt, f)
                    ) {
                        return L.latLng(lat, lng);
                    }
                } catch (_) {}
            }
            let best = null;
            let bestDist = Infinity;
            polys.forEach((f) => {
                try {
                    if (
                        !f ||
                        !f.geometry ||
                        (f.geometry.type !== "Polygon" &&
                            f.geometry.type !== "MultiPolygon")
                    ) {
                        return;
                    }
                    const line = turf.polygonToLine(f);
                    const parts =
                        line && line.type === "FeatureCollection"
                            ? line.features
                            : [line];
                    parts.forEach((part) => {
                        if (!part || !part.geometry) return;
                        const snap = turf.nearestPointOnLine(part, pt);
                        if (!snap || !snap.geometry) return;
                        const dist = turf.distance(pt, snap, {
                            units: "kilometers",
                        });
                        if (dist < bestDist) {
                            bestDist = dist;
                            const c = snap.geometry.coordinates;
                            best = L.latLng(c[1], c[0]);
                        }
                    });
                } catch (_) {}
            });
            return best || L.latLng(lat, lng);
        }

        function applyControlPointMove(ptId, lat, lng, sourceMarker) {
            const feat = pointsGeoJSON.features.find(
                (f) => f.properties && f.properties.id === ptId
            );
            if (!feat) return;
            feat.geometry.coordinates = [lng, lat];
            const syncGroup = function (group) {
                if (!group) return;
                group.eachLayer((layer) => {
                    if (layer === sourceMarker) return;
                    if (layer.ptId === ptId && layer.setLatLng) {
                        layer.setLatLng([lat, lng]);
                    }
                });
            };
            syncGroup(pointsLayerGroup);
            syncGroup(bairrosChoroplethLayerGroup);
            updatePointCounts();
        }

        function bindControlPointDrag(marker) {
            if (!marker) return;
            marker.on("click", function (ev) {
                L.DomEvent.stopPropagation(ev);
            });
            marker.on("dragstart", function () {
                window.__controlPointDragLock = true;
                try {
                    marker.closePopup();
                } catch (_) {}
            });
            marker.on("dragend", function (ev) {
                const ll = ev.target.getLatLng();
                const clamped = clampControlPointLatLng(ll.lat, ll.lng);
                ev.target.setLatLng(clamped);
                applyControlPointMove(
                    marker.ptId,
                    clamped.lat,
                    clamped.lng,
                    ev.target
                );
                setTimeout(function () {
                    window.__controlPointDragLock = false;
                }, 280);
            });
        }

        function attachPointMarkerFromFeature(f) {
            const c = f.geometry.coordinates;
            const lat = c[1];
            const lng = c[0];
            const type = f.properties.type;
            const name = f.properties.name;
            const ptId = f.properties.id;
            const isGCP = type === "GCP";
            const iconClass = isGCP ? "gcp-marker" : "check-marker";
            const popupContent =
                `<div class="text-center p-1 min-w-[110px]">` +
                `<b class="text-[10px] uppercase block mb-1 text-slate-800">${name}</b>` +
                `<span class="block text-[8px] text-slate-500 mb-2 font-bold uppercase tracking-wide">Arraste para mover</span>` +
                `<button onclick="removePoint('${ptId}')" class="w-full bg-red-100 text-red-600 hover:bg-red-500 hover:text-white border border-red-200 hover:border-red-500 px-2 py-1.5 rounded text-[9px] font-black uppercase transition-colors">Excluir Ponto</button>` +
                `</div>`;
            const marker = L.marker([lat, lng], {
                draggable: true,
                autoPan: true,
                zIndexOffset: isGCP ? 820 : 860,
                title: name + " — arraste para reposicionar",
                icon: L.divIcon({
                    className: iconClass,
                    iconSize: [16, 16],
                    iconAnchor: [8, 8],
                }),
            }).bindPopup(popupContent);
            marker.ptId = ptId;
            bindControlPointDrag(marker);
            marker.addTo(pointsLayerGroup);
        }

        function redrawAllControlPointsOnMap() {
            pointsLayerGroup.clearLayers();
            pointsGeoJSON.features.forEach((f) => attachPointMarkerFromFeature(f));
            updatePointCounts();
        }

        // Função de Extração Segura de Coordenadas de Turf
        function getLonLat(ptFeature) {
            return ptFeature.geometry.coordinates;
        }

        // --- RBMC: catálogo IBGE (rbmc_stations.json); só estações com distância ao centróide ≤50 km; baseline ao centróide ---
        const RBMC_CATALOG_MINIMUM = [
            { code: "BRAZ", name: "Brasília (DF)", lat: -15.947475, lon: -47.877869, source: "igs" },
            { code: "POAL", name: "Porto Alegre (RS)", lat: -30.074042, lon: -51.119764, source: "igs" },
            { code: "BRFT", name: "Eusébio / Fortaleza (CE)", lat: -3.877447, lon: -38.425536, source: "igs" },
            { code: "BELE", name: "Belém (PA)", lat: -1.408794, lon: -48.462547, source: "igs" },
            { code: "BOAV", name: "Boa Vista (RR)", lat: 2.845181, lon: -60.701114, source: "igs" },
            { code: "TOPL", name: "Palmas (TO)", lat: -10.171053, lon: -48.330678, source: "igs" },
            { code: "NAUS", name: "Manaus (AM)", lat: -3.022919, lon: -60.055014, source: "igs" },
            { code: "CUIB", name: "Cuiabá (MT)", lat: -15.555261, lon: -56.069864, source: "igs" },
            { code: "RECF", name: "Recife (PE)", lat: -8.050964, lon: -34.951516, source: "igs" },
            { code: "PBPT", name: "Patos (PB)", lat: -7.07489293, lon: -37.2863129, mountpoint: "PBPT0", source: "ibge_csv" },
            { code: "PEAF", name: "Afogados da Ingazeira (PE)", lat: -7.76411208, lon: -37.63195523, mountpoint: "PEAF0", source: "ibge_csv" },
            { code: "PBCG", name: "Campina Grande (PB)", lat: -7.213748, lon: -35.9071, mountpoint: "PBCG0", source: "ibge_csv" },
            { code: "CEFE", name: "Vitória CEFET (ES)", lat: -20.31079446, lon: -40.31945489, mountpoint: "CEFE0", source: "ibge_csv" },
            { code: "ESNV", name: "Nova Venécia (ES)", lat: -18.71351505, lon: -40.37771068, mountpoint: "ESNV0", source: "ibge_csv" },
        ];

        let __rbmcCatalogCache = null;
        async function loadRbmcOfficialCatalog() {
            if (__rbmcCatalogCache) return __rbmcCatalogCache;
            try {
                const res = await fetch("rbmc_stations.json", { cache: "no-store" });
                if (res.ok) {
                    const j = await res.json();
                    if (j.stations && j.stations.length > 0) {
                        __rbmcCatalogCache = j.stations;
                        return __rbmcCatalogCache;
                    }
                }
            } catch (_) {}
            __rbmcCatalogCache = RBMC_CATALOG_MINIMUM;
            return __rbmcCatalogCache;
        }

        const GEOPLUS_CATALOG_MINIMUM = [
            { code: "ALMC", name: "Maceió", lat: -9.465279, lon: -35.82654, source: "rbmc_code" },
            { code: "ESVT", name: "Vitória", lat: -20.315, lon: -40.312, source: "city" },
            { code: "PBPT", name: "Patos", lat: -7.074893, lon: -37.286313, source: "rbmc_code" },
            { code: "PEAF", name: "Afogados da Ingazeira", lat: -7.764112, lon: -37.631955, source: "rbmc_code" },
            { code: "PBCG", name: "Campina Grande", lat: -7.213748, lon: -35.9071, source: "rbmc_code" },
            { code: "PERE", name: "Recife", lat: -8.050964, lon: -34.951516, source: "rbmc_code" },
            { code: "PEPE", name: "Petrolina", lat: -9.384418, lon: -40.506124, source: "rbmc_code" },
            { code: "RNMS", name: "Mossoró", lat: -5.24549, lon: -37.320398, source: "geoplus_monografia" },
        ];
        let __geoplusCatalogCache = null;
        async function loadGeoplusOfficialCatalog() {
            if (__geoplusCatalogCache) return __geoplusCatalogCache;
            try {
                const res = await fetch("geoplus_stations.json", { cache: "no-store" });
                if (res.ok) {
                    const j = await res.json();
                    warnIfCatalogStale("Geo+", j);
                    if (j.stations && j.stations.length > 0) {
                        __geoplusCatalogCache = j.stations;
                        return __geoplusCatalogCache;
                    }
                }
            } catch (_) {}
            __geoplusCatalogCache = GEOPLUS_CATALOG_MINIMUM;
            return __geoplusCatalogCache;
        }

        const GEODNET_CATALOG_MINIMUM = [
            { code: "40D95A56A8B4", name: "Parelhas (RN)", lat: -6.68196, lon: -36.667426, status: "ACTIVE" },
            { code: "40D95A56E682", name: "Acari (RN)", lat: -6.528951, lon: -36.642293, status: "ACTIVE" },
            { code: "40D95A56E5C8", name: "Queimadas (PB)", lat: -7.38936, lon: -35.978207, status: "ACTIVE" },
        ];
        let __geodnetCatalogCache = null;
        async function loadGeodnetOfficialCatalog() {
            if (__geodnetCatalogCache) return __geodnetCatalogCache;
            try {
                const res = await fetch("geodnet_stations.json", { cache: "no-store" });
                if (res.ok) {
                    const j = await res.json();
                    warnIfCatalogStale("GEODNET", j);
                    if (j.stations && j.stations.length > 0) {
                        __geodnetCatalogCache = j.stations;
                        return __geodnetCatalogCache;
                    }
                }
            } catch (_) {}
            __geodnetCatalogCache = GEODNET_CATALOG_MINIMUM;
            return __geodnetCatalogCache;
        }

        function geoplusSourceNote(source, online) {
            let note = "Catálogo Geo+ (sede municipal)";
            if (source === "rbmc_code") note = "Catálogo Geo+ (coord. RBMC)";
            else if (source === "geoplus_monografia") note = "Catálogo Geo+ (monografia)";
            if (online === true) note += " · online";
            else if (online === false) note += " · offline";
            return note;
        }

        function selectRbmcStationsForAoi(centroid, catalog) {
            const RADIUS_KM = 50;
            const ranked = catalog
                .map((s) => {
                    const p = turf.point([s.lon, s.lat]);
                    const distKm = turf.distance(centroid, p, { units: "kilometers" });
                    let sourceNote = "Catálogo ref.";
                    if (s.source === "igs") sourceNote = "Coord. IGS (fallback)";
                    else if (s.source === "ibge_csv") sourceNote = "RBMC IBGE (CSV)";
                    return {
                        code: s.code,
                        name: `${s.code} — ${s.name}`,
                        lat: s.lat,
                        lon: s.lon,
                        elev: "",
                        typeLabel: "Estação RBMC (NTRIP)",
                        sourceNote,
                        distKm,
                    };
                })
                .filter((x) => x.distKm <= RADIUS_KM)
                .sort((a, b) => a.distKm - b.distKm);
            const seen = new Set();
            return ranked.filter((x) => {
                if (seen.has(x.code)) return false;
                seen.add(x.code);
                return true;
            });
        }

        const NTRIP_RADIUS_KM = 50;
        const NTRIP_NETWORKS = [
            {
                id: "rbmc",
                label: "RBMC IBGE",
                color: "#22C55E",
                casters: [
                    { host: "gps-ntrip.ibge.gov.br", port: 2101 },
                    { host: "170.84.40.52", port: 2101 },
                ],
            },
            {
                id: "geodnet",
                label: "GEODNET",
                color: "#22d3ee",
                casters: [
                    { host: "rtk.geodnet.com", port: 2101 },
                    { host: "ntrip.geodnet.com", port: 2101 },
                    { host: "caster.geodnet.com", port: 2101 },
                ],
                coverageApi: "https://rtk.geodnet.com/api/v3/coverage/list",
                qualityApi: "https://rtk.geodnet.com/api/v3/coverage/quality",
                stationListApi: "https://rtk.geodnet.com/api/v3/station/list",
                stationInfoApi: "https://rtk.geodnet.com/api/v3/station/info",
                httpsApis: [
                    "https://rawdata.geodnet.com/api/rawdata/v1/stations",
                ],
            },
            {
                id: "geoplus",
                label: "Geo+ Guandalini",
                color: "#f59e0b",
                casters: [
                    { host: "ntrip.geoplusbrasil.com", port: 2101 },
                    { host: "caster.geoplusbrasil.com", port: 2101 },
                    { host: "rtk.geoplusbrasil.com", port: 2101 },
                    { host: "gnss.geoplusbrasil.com", port: 2101 },
                    { host: "ntrip.guandalinibr.com", port: 2101 },
                    { host: "ntrip.guandalini.com.br", port: 2101 },
                    { host: "br.hxgnsmartnet.com", port: 2101 },
                ],
            },
        ];

        function ntripSkipEphemerisMount(mp) {
            return /^(SIRGAS|IGS|RTCM3EPH|SSRA|BCEP|CLK|EPH|BRDC|AUTO|NATRF)/i.test(
                String(mp || "")
            );
        }

        function rbmcStationCodeFromMount(mp) {
            const m = String(mp || "").trim().toUpperCase();
            if (m && (m.endsWith("0") || m.endsWith("1"))) return m.slice(0, -1);
            return m;
        }

        function rbmcStreamScore(s) {
            const fmt = String(s.format || "");
            const nav = String(s.nav || "");
            let score = 0;
            if (/3\.3/.test(fmt)) score += 30;
            else if (/3\.2/.test(fmt)) score += 20;
            else if (/3\.[01]/.test(fmt)) score += 10;
            score += (nav.match(/\+/g) || []).length;
            if (/GAL/i.test(nav)) score += 2;
            if (/BDS/i.test(nav)) score += 2;
            if (/0$/i.test(String(s.mountpoint || s.code || ""))) score += 1;
            return score;
        }

        function collapseRbmcNtripStreams(stations) {
            const by = new Map();
            (stations || []).forEach((s) => {
                const key = rbmcStationCodeFromMount(s.mountpoint || s.code);
                if (!key) return;
                const prev = by.get(key);
                const mp = s.mountpoint || s.code;
                if (!prev) {
                    s.stationCode = key;
                    s.altMounts = mp ? [mp] : [];
                    by.set(key, s);
                    return;
                }
                const alt = prev.altMounts || [];
                if (mp && alt.indexOf(mp) < 0) alt.push(mp);
                prev.altMounts = alt;
                if (rbmcStreamScore(s) > rbmcStreamScore(prev)) {
                    s.stationCode = key;
                    s.altMounts = alt;
                    by.set(key, s);
                }
            });
            return Array.from(by.values());
        }

        function mapRbmcCatalogStation(s, network) {
            const mp = s.mountpoint || s.code;
            const alts = (s.altMounts || []).filter((m) => m && m !== mp);
            const live = s.ntripLive !== false;
            return {
                code: s.code || rbmcStationCodeFromMount(mp),
                stationCode: s.code || rbmcStationCodeFromMount(mp),
                mountpoint: mp,
                altMounts: s.altMounts && s.altMounts.length ? s.altMounts : [mp],
                name: mp + " — " + (s.name || s.code || mp),
                lat: s.lat,
                lon: s.lon,
                format: s.format || "",
                nav: s.nav || "",
                networkId: network.id,
                networkLabel: network.label,
                color: network.color,
                casterHost: "gps-ntrip.ibge.gov.br:2101",
                typeLabel: network.label + " (NTRIP)",
                sourceNote: live
                    ? "NTRIP IBGE" +
                      (s.format ? " · " + s.format : "") +
                      (s.nav ? " · " + s.nav : "") +
                      (alts.length ? " · também " + alts.join(", ") : "")
                    : "Catálogo RBMC (sem mount no caster actual)",
            };
        }

        // Aviso (uma vez por catálogo) quando o JSON local tem mais de 30 dias.
        // A data vem de "updated" (ISO) ou de AAAAMMDD no campo "version".
        const CATALOG_MAX_AGE_DAYS = 30;
        function warnIfCatalogStale(name, j) {
            try {
                let d = j && j.updated ? new Date(j.updated) : null;
                if (!d || isNaN(d)) {
                    const m = String((j && j.version) || "").match(/(20\d{2})(\d{2})(\d{2})/);
                    d = m ? new Date(m[1] + "-" + m[2] + "-" + m[3] + "T00:00:00Z") : null;
                }
                if (!d || isNaN(d)) return;
                const days = Math.floor((Date.now() - d.getTime()) / 86400000);
                if (days > CATALOG_MAX_AGE_DAYS) {
                    console.warn(
                        "[AeroPlan] Catálogo " + name + " com " + days +
                            " dias — execute update_catalogs.bat para actualizar."
                    );
                    window.__staleCatalogs = (window.__staleCatalogs || []).concat([{ name, days }]);
                    showStaleCatalogBanner();
                }
            } catch (_) {}
        }

        // Faixa discreta e dispensável no rodapé do painel lateral quando há catálogos antigos.
        function showStaleCatalogBanner() {
            try {
                const list = window.__staleCatalogs || [];
                if (!list.length || sessionStorage.getItem("aeroplan_stale_dismissed")) return;
                let el = document.getElementById("stale-catalog-banner");
                if (!el) {
                    el = document.createElement("div");
                    el.id = "stale-catalog-banner";
                    el.style.cssText =
                        "position:fixed;left:12px;bottom:12px;z-index:99998;max-width:360px;background:#78350f;color:#fef3c7;border:1px solid #f59e0b;border-radius:10px;padding:8px 28px 8px 10px;font:11px/1.4 sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.5)";
                    document.body.appendChild(el);
                }
                const worst = Math.max.apply(null, list.map((x) => x.days));
                el.innerHTML =
                    "<b>Catálogos de estações desatualizados</b> (" +
                    escHtml(list.map((x) => x.name).join(", ")) +
                    ", até " + worst + " dias). Execute <code>update_catalogs.bat</code>." +
                    '<button type="button" aria-label="Fechar" style="position:absolute;top:4px;right:8px;background:none;border:0;color:inherit;font-size:14px;cursor:pointer">×</button>';
                el.querySelector("button").onclick = () => {
                    try { sessionStorage.setItem("aeroplan_stale_dismissed", "1"); } catch (_) {}
                    el.remove();
                };
            } catch (_) {}
        }

        let __rbmcNtripCatalogCache = null;
        async function loadRbmcNtripCatalog() {
            if (__rbmcNtripCatalogCache) return __rbmcNtripCatalogCache;
            try {
                const res = await fetch("rbmc_ntrip.json", { cache: "no-store" });
                if (res.ok) {
                    const j = await res.json();
                    warnIfCatalogStale("RBMC", j);
                    if (j.stations && j.stations.length) {
                        __rbmcNtripCatalogCache = j.stations;
                        return __rbmcNtripCatalogCache;
                    }
                }
            } catch (_) {}
            __rbmcNtripCatalogCache = [];
            return __rbmcNtripCatalogCache;
        }

        function parseNtripSourcetable(text, network) {
            const out = [];
            String(text || "")
                .split(/\r?\n/)
                .forEach((line) => {
                    if (!/^STR;/i.test(line)) return;
                    const p = line.split(";");
                    const mount = (p[1] || "").trim();
                    if (!mount || ntripSkipEphemerisMount(mount)) return;
                    const lat = parseFloat(p[9]);
                    const lon = parseFloat(p[10]);
                    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
                    if (Math.abs(lat) < 0.05 && Math.abs(lon) < 0.05) return;
                    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return;
                    const nmea = String(p[11] || "0").trim();
                    const ident = (p[2] || mount).trim();
                    const format = (p[3] || "").trim();
                    const nav = (p[6] || "").trim();
                    out.push({
                        code: mount,
                        mountpoint: mount,
                        name: ident && ident !== mount ? mount + " — " + ident : mount,
                        lat,
                        lon,
                        format,
                        nav,
                        nmea: nmea === "1",
                        networkId: network.id,
                        networkLabel: network.label,
                        color: network.color,
                        casterHost: network._lastHost || "",
                        typeLabel: network.label + " (NTRIP)",
                        sourceNote:
                            "Sourcetable " +
                            (network._lastHost || "") +
                            (format ? " · " + format : "") +
                            (nav ? " · " + nav : "") +
                            (nmea === "1" ? " · VRS/NMEA" : " · base física"),
                    });
                });
            return out;
        }

        const GEODNET_CREDS_ID_KEY = "aeroplan.geodnet.appId";
        const GEODNET_CREDS_KEY_KEY = "aeroplan.geodnet.appKey";

        function md5Hex(str) {
            function add32(a, b) {
                return (a + b) & 0xffffffff;
            }
            function cmn(q, a, b, x, s, t) {
                a = add32(add32(a, q), add32(x, t));
                return add32((a << s) | (a >>> (32 - s)), b);
            }
            function ff(a, b, c, d, x, s, t) {
                return cmn((b & c) | (~b & d), a, b, x, s, t);
            }
            function gg(a, b, c, d, x, s, t) {
                return cmn((b & d) | (c & ~d), a, b, x, s, t);
            }
            function hh(a, b, c, d, x, s, t) {
                return cmn(b ^ c ^ d, a, b, x, s, t);
            }
            function ii(a, b, c, d, x, s, t) {
                return cmn(c ^ (b | ~d), a, b, x, s, t);
            }
            function md5cycle(x, k) {
                let a = x[0],
                    b = x[1],
                    c = x[2],
                    d = x[3];
                a = ff(a, b, c, d, k[0], 7, -680876936);
                d = ff(d, a, b, c, k[1], 12, -389564586);
                c = ff(c, d, a, b, k[2], 17, 606105819);
                b = ff(b, c, d, a, k[3], 22, -1044525330);
                a = ff(a, b, c, d, k[4], 7, -176418897);
                d = ff(d, a, b, c, k[5], 12, 1200080426);
                c = ff(c, d, a, b, k[6], 17, -1473231341);
                b = ff(b, c, d, a, k[7], 22, -45705983);
                a = ff(a, b, c, d, k[8], 7, 1770035416);
                d = ff(d, a, b, c, k[9], 12, -1958414417);
                c = ff(c, d, a, b, k[10], 17, -42063);
                b = ff(b, c, d, a, k[11], 22, -1990404162);
                a = ff(a, b, c, d, k[12], 7, 1804603682);
                d = ff(d, a, b, c, k[13], 12, -40341101);
                c = ff(c, d, a, b, k[14], 17, -1502002290);
                b = ff(b, c, d, a, k[15], 22, 1236535329);
                a = gg(a, b, c, d, k[1], 5, -165796510);
                d = gg(d, a, b, c, k[6], 9, -1069501632);
                c = gg(c, d, a, b, k[11], 14, 643717713);
                b = gg(b, c, d, a, k[0], 20, -373897302);
                a = gg(a, b, c, d, k[5], 5, -701558691);
                d = gg(d, a, b, c, k[10], 9, 38016083);
                c = gg(c, d, a, b, k[15], 14, -660478335);
                b = gg(b, c, d, a, k[4], 20, -405537848);
                a = gg(a, b, c, d, k[9], 5, 568446438);
                d = gg(d, a, b, c, k[14], 9, -1019803690);
                c = gg(c, d, a, b, k[3], 14, -187363961);
                b = gg(b, c, d, a, k[8], 20, 1163531501);
                a = gg(a, b, c, d, k[13], 5, -1444681467);
                d = gg(d, a, b, c, k[2], 9, -51403784);
                c = gg(c, d, a, b, k[7], 14, 1735328473);
                b = gg(b, c, d, a, k[12], 20, -1926607734);
                a = hh(a, b, c, d, k[5], 4, -378558);
                d = hh(d, a, b, c, k[8], 11, -2022574463);
                c = hh(c, d, a, b, k[11], 16, 1839030562);
                b = hh(b, c, d, a, k[14], 23, -35309556);
                a = hh(a, b, c, d, k[1], 4, -1530992060);
                d = hh(d, a, b, c, k[4], 11, 1272893353);
                c = hh(c, d, a, b, k[7], 16, -155497632);
                b = hh(b, c, d, a, k[10], 23, -1094730640);
                a = hh(a, b, c, d, k[13], 4, 681279174);
                d = hh(d, a, b, c, k[0], 11, -358537222);
                c = hh(c, d, a, b, k[3], 16, -722521979);
                b = hh(b, c, d, a, k[6], 23, 76029189);
                a = hh(a, b, c, d, k[9], 4, -640364487);
                d = hh(d, a, b, c, k[12], 11, -421815835);
                c = hh(c, d, a, b, k[15], 16, 530742520);
                b = hh(b, c, d, a, k[2], 23, -995338651);
                a = ii(a, b, c, d, k[0], 6, -198630844);
                d = ii(d, a, b, c, k[7], 10, 1126891415);
                c = ii(c, d, a, b, k[14], 15, -1416354905);
                b = ii(b, c, d, a, k[5], 21, -57434055);
                a = ii(a, b, c, d, k[12], 6, 1700485571);
                d = ii(d, a, b, c, k[3], 10, -1894986606);
                c = ii(c, d, a, b, k[10], 15, -1051523);
                b = ii(b, c, d, a, k[1], 21, -2054922799);
                a = ii(a, b, c, d, k[8], 6, 1873313359);
                d = ii(d, a, b, c, k[15], 10, -30611744);
                c = ii(c, d, a, b, k[6], 15, -1560198380);
                b = ii(b, c, d, a, k[13], 21, 1309151649);
                a = ii(a, b, c, d, k[4], 6, -145523070);
                d = ii(d, a, b, c, k[11], 10, -1120210379);
                c = ii(c, d, a, b, k[2], 15, 718787259);
                b = ii(b, c, d, a, k[9], 21, -343485551);
                x[0] = add32(a, x[0]);
                x[1] = add32(b, x[1]);
                x[2] = add32(c, x[2]);
                x[3] = add32(d, x[3]);
            }
            function md5blk(s) {
                const md5blks = [];
                for (let i = 0; i < 64; i += 4) {
                    md5blks[i >> 2] =
                        s.charCodeAt(i) +
                        (s.charCodeAt(i + 1) << 8) +
                        (s.charCodeAt(i + 2) << 16) +
                        (s.charCodeAt(i + 3) << 24);
                }
                return md5blks;
            }
            function rhex(n) {
                const hex = "0123456789abcdef";
                let s = "";
                for (let j = 0; j < 4; j++) {
                    s += hex.charAt((n >> (j * 8 + 4)) & 0x0f) + hex.charAt((n >> (j * 8)) & 0x0f);
                }
                return s;
            }
            str = unescape(encodeURIComponent(String(str || "")));
            const n = str.length;
            const state = [1732584193, -271733879, -1732584194, 271733878];
            let i;
            for (i = 64; i <= n; i += 64) md5cycle(state, md5blk(str.substring(i - 64, i)));
            str = str.substring(i - 64);
            const tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            for (i = 0; i < str.length; i++) tail[i >> 2] |= str.charCodeAt(i) << ((i % 4) * 8);
            tail[i >> 2] |= 0x80 << ((i % 4) * 8);
            if (i > 55) {
                md5cycle(state, tail);
                for (i = 0; i < 16; i++) tail[i] = 0;
            }
            tail[14] = n * 8;
            md5cycle(state, tail);
            return rhex(state[0]) + rhex(state[1]) + rhex(state[2]) + rhex(state[3]);
        }

        function getGeodnetApiCreds() {
            let appId = "";
            let appKey = "";
            try {
                appId = String(localStorage.getItem(GEODNET_CREDS_ID_KEY) || "").trim();
                appKey = String(localStorage.getItem(GEODNET_CREDS_KEY_KEY) || "").trim();
            } catch (_) {}
            if (!appId || !appKey) return null;
            return { appId, appKey };
        }

        function bindGeodnetCredsUi() {
            const idEl = document.getElementById("geodnet-app-id");
            const keyEl = document.getElementById("geodnet-app-key");
            if (!idEl || !keyEl) return;
            try {
                idEl.value = localStorage.getItem(GEODNET_CREDS_ID_KEY) || "";
                keyEl.value = localStorage.getItem(GEODNET_CREDS_KEY_KEY) || "";
            } catch (_) {}
            const persist = () => {
                try {
                    localStorage.setItem(GEODNET_CREDS_ID_KEY, String(idEl.value || "").trim());
                    localStorage.setItem(GEODNET_CREDS_KEY_KEY, String(keyEl.value || "").trim());
                } catch (_) {}
            };
            idEl.addEventListener("change", persist);
            keyEl.addEventListener("change", persist);
            idEl.addEventListener("blur", persist);
            keyEl.addEventListener("blur", persist);
        }

        function buildGeodnetSign(params, appKey) {
            const keys = Object.keys(params)
                .filter((k) => k !== "sign" && k !== "appKey")
                .sort();
            const concat = keys.map((k) => String(params[k])).join("") + String(appKey || "");
            return md5Hex(concat);
        }

        function geodnetQualityLabel(q) {
            const n = Number(q);
            if (n === 1) return "não recomendada";
            if (n === 2) return "aceitável";
            if (n === 3) return "boa";
            if (n === 4) return "excelente";
            return "";
        }

        async function fetchJsonPostTimeout(url, bodyObj, ms) {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), ms || 10000);
            try {
                const res = await fetch(url, {
                    method: "POST",
                    signal: ctrl.signal,
                    headers: { "Content-Type": "application/json", Accept: "application/json" },
                    body: JSON.stringify(bodyObj),
                });
                if (!res.ok) return null;
                return await res.json();
            } catch (_) {
                return null;
            } finally {
                clearTimeout(t);
            }
        }

        function buildGeodnetSignedBody(creds, extras) {
            const params = Object.assign(
                {
                    appId: creds.appId,
                    time: Date.now(),
                },
                extras || {}
            );
            Object.keys(params).forEach((k) => {
                if (params[k] == null || params[k] === "") delete params[k];
            });
            return Object.assign({}, params, {
                sign: buildGeodnetSign(params, creds.appKey),
            });
        }

        function geodnetRegionFromLatLng(lat, lng) {
            if (isBrazilCoordinates(lat, lng)) return "BRA";
            return "";
        }

        function mergeGeodnetCatalog(stations, catalog, qualityRows) {
            const out = (stations || []).slice();
            const have = new Set(
                out.map((s) =>
                    String(s.mountpoint || s.code || s.name || "").toUpperCase()
                )
            );
            const catByName = new Map();
            (catalog || []).forEach((s) => {
                const key = String(s.mountpoint || s.code || s.name || "").toUpperCase();
                if (key) catByName.set(key, s);
            });
            (qualityRows || []).forEach((r) => {
                const key = String(r.name || "").toUpperCase();
                if (!key || have.has(key)) return;
                const cat = catByName.get(key);
                if (!cat) return;
                out.push(cat);
                have.add(key);
            });
            if (!out.length && catalog && catalog.length) return catalog;
            return out;
        }

        function parseGeodnetQualityRows(payload) {
            if (!payload || Number(payload.code) !== 1000) return null;
            const rows = Array.isArray(payload.data) ? payload.data : [];
            return rows
                .map((s) => {
                    const name = String(s.name || s.mountpoint || "").trim();
                    const quality = Number(s.quality);
                    const distance = Number(s.distance);
                    if (!name) return null;
                    return {
                        name,
                        quality: Number.isFinite(quality) ? quality : null,
                        distance: Number.isFinite(distance) ? distance : null,
                    };
                })
                .filter(Boolean);
        }

        function summarizeGeodnetQuality(rows, radiusKm) {
            const list = rows || [];
            const near = list.filter(
                (r) => r.distance == null || r.distance <= radiusKm
            );
            const pool = near.length ? near : list;
            if (!pool.length) {
                return { queried: true, hasCoverage: false, best: null, count: 0 };
            }
            const best = pool.reduce((a, b) =>
                Number(b.quality || 0) > Number(a.quality || 0) ? b : a
            );
            return {
                queried: true,
                hasCoverage: true,
                best,
                count: pool.length,
            };
        }

        function geodnetQualityNote(quality) {
            const qLabel = geodnetQualityLabel(quality);
            if (!Number.isFinite(quality) || quality <= 0) return "";
            return "Q" + quality + (qLabel ? " " + qLabel : "");
        }

        function refreshGeodnetSourceNote(s) {
            const noteParts = [s.casterHost || "API GEODNET"];
            if (s.stationStatus) noteParts.push(s.stationStatus);
            if (Number.isFinite(s.stationHeight)) {
                noteParts.push(s.stationHeight.toFixed(1) + " m");
            }
            const cov = geodnetQualityNote(s.coverageQuality);
            const st = geodnetQualityNote(s.stationQuality);
            if (cov) noteParts.push(cov + " no ponto");
            else if (st) noteParts.push(st);
            if (
                cov &&
                st &&
                s.coverageQuality !== s.stationQuality
            ) {
                noteParts.push("base " + st);
            }
            s.sourceNote = noteParts.join(" · ");
            return s;
        }

        function mergeGeodnetQuality(stations, qualityRows) {
            if (!qualityRows || !qualityRows.length || !stations || !stations.length) {
                return stations || [];
            }
            const byName = new Map();
            qualityRows.forEach((r) => byName.set(r.name.toUpperCase(), r));
            return stations.map((s) => {
                const key = String(s.mountpoint || s.code || s.name || "").toUpperCase();
                const hit = byName.get(key);
                if (!hit) return s;
                s.coverageQuality = hit.quality;
                if (hit.distance != null && s.distKm == null) s.apiDistanceKm = hit.distance;
                if (s.stationQuality == null) s.stationQuality = hit.quality;
                return refreshGeodnetSourceNote(s);
            });
        }

        async function fetchGeodnetCoverageBundle(lat, lng, network) {
            const empty = { stations: [], qualityRows: null, summary: { queried: false } };
            const creds = getGeodnetApiCreds();
            if (!creds || !network) return empty;
            const latN = Number(Number(lat).toFixed(6));
            const lngN = Number(Number(lng).toFixed(6));
            const region = geodnetRegionFromLatLng(latN, lngN);
            const listBody = network.coverageApi
                ? buildGeodnetSignedBody(creds, {
                      lat: latN,
                      lng: lngN,
                      radius: Math.min(200, Math.max(NTRIP_RADIUS_KM, 100)),
                      amount: 50,
                  })
                : null;
            const qualityBody = network.qualityApi
                ? buildGeodnetSignedBody(creds, {
                      lat: latN,
                      lng: lngN,
                      radius: Math.min(100, Math.max(NTRIP_RADIUS_KM, 100)),
                      amount: 20,
                  })
                : null;
            const catalogBody = network.stationListApi
                ? buildGeodnetSignedBody(creds, region ? { region: region } : {})
                : null;
            const [listJson, qualityJson, catalogJson] = await Promise.all([
                listBody
                    ? fetchJsonPostTimeout(network.coverageApi, listBody, 12000)
                    : Promise.resolve(null),
                qualityBody
                    ? fetchJsonPostTimeout(network.qualityApi, qualityBody, 12000)
                    : Promise.resolve(null),
                catalogBody
                    ? fetchJsonPostTimeout(network.stationListApi, catalogBody, 15000)
                    : Promise.resolve(null),
            ]);
            let stations = [];
            if (listJson && Number(listJson.code) === 1000) {
                stations = parseGeodnetStationsJson(listJson, network, "API cobertura");
            }
            let catalog = [];
            if (catalogJson && Number(catalogJson.code) === 1000) {
                catalog = parseGeodnetStationsJson(
                    catalogJson,
                    network,
                    region ? "API catálogo " + region : "API catálogo"
                );
            }
            const qualityRows = parseGeodnetQualityRows(qualityJson);
            const summary =
                qualityRows == null
                    ? { queried: false }
                    : summarizeGeodnetQuality(qualityRows, NTRIP_RADIUS_KM);
            stations = mergeGeodnetCatalog(stations, catalog, qualityRows || []);
            stations = mergeGeodnetQuality(stations, qualityRows || []);
            return { stations, qualityRows, summary };
        }

        function parseGeodnetStationsJson(payload, network, sourceLabel) {
            let rows = [];
            if (Array.isArray(payload)) rows = payload;
            else if (payload && Array.isArray(payload.data)) rows = payload.data;
            else if (payload && payload.data && Array.isArray(payload.data.stations))
                rows = payload.data.stations;
            else if (payload && Array.isArray(payload.stations))
                rows = payload.stations;
            const fonte = sourceLabel || "API GEODNET";
            return rows
                .map((s) => {
                    const mount = String(
                        s.name || s.mountpoint || s.station || s.id || ""
                    ).trim();
                    const lat = Number(
                        s.latitude != null ? s.latitude : s.lat != null ? s.lat : s.Lat
                    );
                    const lon = Number(
                        s.longitude != null
                            ? s.longitude
                            : s.lng != null
                              ? s.lng
                              : s.lon != null
                                ? s.lon
                                : s.Lng
                    );
                    if (!mount || !Number.isFinite(lat) || !Number.isFinite(lon))
                        return null;
                    const status = String(s.status || "").toUpperCase();
                    const quality = Number(s.quality);
                    const height = Number(s.height);
                    const row = {
                        code: mount,
                        mountpoint: mount,
                        name: mount,
                        lat,
                        lon,
                        format: "",
                        nav: "",
                        nmea: false,
                        networkId: network.id,
                        networkLabel: network.label,
                        color: network.color,
                        casterHost: fonte,
                        typeLabel: network.label + " (NTRIP)",
                        stationStatus: status,
                        stationHeight: Number.isFinite(height) ? height : null,
                        stationQuality: Number.isFinite(quality) && quality > 0 ? quality : null,
                        coverageQuality: null,
                    };
                    return refreshGeodnetSourceNote(row);
                })
                .filter(Boolean);
        }

        async function fetchTextTimeout(url, ms) {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), ms || 8000);
            try {
                const res = await fetch(url, {
                    signal: ctrl.signal,
                    headers: {
                        Accept: "text/plain,*/*",
                        "Ntrip-Version": "Ntrip/2.0",
                    },
                });
                if (!res.ok) return "";
                return await res.text();
            } catch (_) {
                return "";
            } finally {
                clearTimeout(t);
            }
        }

        async function fetchJsonTimeout(url, ms) {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), ms || 8000);
            try {
                const res = await fetch(url, { signal: ctrl.signal });
                if (!res.ok) return null;
                return await res.json();
            } catch (_) {
                return null;
            } finally {
                clearTimeout(t);
            }
        }

        // Proxy local (main.py /__ntrip) em vez de proxies públicos de terceiros.
        function ntripProxyUrls(host, port) {
            const direct = "http://" + host + ":" + port + "/";
            const urls = [];
            if (/^https?:$/.test(location.protocol)) {
                urls.push(
                    "/__ntrip?host=" + encodeURIComponent(host) + "&port=" + encodeURIComponent(port)
                );
            }
            urls.push(direct);
            return urls;
        }

        async function fetchCasterSourcetable(host, port) {
            for (const url of ntripProxyUrls(host, port || 2101)) {
                const text = await fetchTextTimeout(url, 9000);
                if (text && /(?:^|\n)STR;/i.test(text)) return text;
            }
            return "";
        }

        function dedupeNtripStations(list) {
            const seen = new Set();
            const out = [];
            list.forEach((s) => {
                const st = rbmcStationCodeFromMount(s.stationCode || s.mountpoint || s.code);
                const key =
                    s.networkId === "rbmc" && st
                        ? "rbmc|" + st
                        : (s.networkId || "") +
                          "|" +
                          s.lat.toFixed(4) +
                          "|" +
                          s.lon.toFixed(4);
                if (seen.has(key)) return;
                seen.add(key);
                out.push(s);
            });
            return out;
        }

        function rankNtripStations(centroid, stations, radiusKm) {
            const ranked = stations
                .map((s) => {
                    const distKm = turf.distance(
                        centroid,
                        turf.point([s.lon, s.lat]),
                        { units: "kilometers" }
                    );
                    return Object.assign({}, s, { distKm });
                })
                .sort((a, b) => a.distKm - b.distKm);
            const near = ranked.filter((s) => s.distKm <= radiusKm);
            if (near.length) return near;
            return ranked.slice(0, 2).map((s) =>
                Object.assign({}, s, { beyondRadius: true })
            );
        }

        function ntripStationDisplayQuality(b) {
            return b.coverageQuality || b.stationQuality || null;
        }

        function ntripStationExtraLabel(b) {
            const bits = [];
            if (b.stationStatus) bits.push(b.stationStatus);
            const qUse = ntripStationDisplayQuality(b);
            const qn = geodnetQualityNote(qUse);
            if (qn) bits.push(qn);
            return bits.length ? " · " + bits.join(" · ") : "";
        }

        const GEODNET_SAT_SYS = [
            ["satinfoG", "GPS"],
            ["satinfoR", "GLO"],
            ["satinfoE", "GAL"],
            ["satinfoC", "BDS"],
            ["satinfoJ", "QZSS"],
            ["satinfoI", "NavIC"],
        ];
        const geodnetStationInfoCache = new Map();

        function summarizeGeodnetUptimes(uptimes) {
            if (!Array.isArray(uptimes) || !uptimes.length) return null;
            const rates = uptimes
                .map((u) => Number(u && u.rate))
                .filter((n) => Number.isFinite(n));
            if (!rates.length) return null;
            const avg = rates.reduce((a, b) => a + b, 0) / rates.length;
            return { avg, last: rates[rates.length - 1], hours: rates.length };
        }

        function summarizeGeodnetSatInfo(satInfo) {
            const src = satInfo && typeof satInfo === "object" ? satInfo : {};
            const parts = [];
            let total = 0;
            GEODNET_SAT_SYS.forEach(([key, label]) => {
                const arr = Array.isArray(src[key]) ? src[key] : [];
                if (!arr.length) return;
                parts.push(label + " " + arr.length);
                total += arr.length;
            });
            return { total, parts };
        }

        function parseGeodnetStationInfo(payload) {
            if (!payload || Number(payload.code) !== 1000 || !payload.data) return null;
            const data = payload.data;
            return {
                uptime: summarizeGeodnetUptimes(data.uptimes),
                sats: summarizeGeodnetSatInfo(data.satInfo || data),
            };
        }

        async function fetchGeodnetStationInfo(name) {
            const creds = getGeodnetApiCreds();
            const network = NTRIP_NETWORKS.find((n) => n.id === "geodnet");
            const mount = String(name || "").trim();
            if (!creds || !network || !network.stationInfoApi || !mount) return null;
            const cacheKey = mount.toUpperCase();
            if (geodnetStationInfoCache.has(cacheKey)) {
                return geodnetStationInfoCache.get(cacheKey);
            }
            const json = await fetchJsonPostTimeout(
                network.stationInfoApi,
                buildGeodnetSignedBody(creds, { name: mount }),
                12000
            );
            const info = parseGeodnetStationInfo(json);
            if (info) geodnetStationInfoCache.set(cacheKey, info);
            return info;
        }

        function geodnetStationInfoLine(info) {
            if (!info) return "";
            const bits = [];
            if (info.uptime) {
                bits.push(
                    "uptime 72h " +
                        info.uptime.avg.toFixed(0) +
                        "%" +
                        (info.uptime.last != null
                            ? " · última hora " + info.uptime.last.toFixed(0) + "%"
                            : "")
                );
            }
            if (info.sats && info.sats.total) {
                bits.push(
                    info.sats.total +
                        " sats" +
                        (info.sats.parts.length ? " (" + info.sats.parts.join(" · ") + ")" : "")
                );
            }
            return bits.join("<br>");
        }

        function ntripStationPopupHtml(b, colorHex) {
            const mp = b.mountpoint || b.code || "";
            const extra = b.beyondRadius ? " (mais próxima)" : "";
            const dist =
                b.distKm != null && Number.isFinite(b.distKm)
                    ? b.distKm.toFixed(1) + " km" + extra
                    : "";
            const infoLine = geodnetStationInfoLine(b.stationInfo);
            return `<div style="text-align:center;"><b style="color:#0f172a; font-size:10px; text-transform:uppercase;">${escHtml(b.name)}</b><br><span style="font-size:9px; color:#64748b; font-weight:bold;">${escHtml(b.networkLabel || b.typeLabel)} · mountpoint <b>${escHtml(mp)}</b>${escHtml(ntripStationExtraLabel(b))}</span><br><span style="font-size:8px; color:#64748b;">${b.sourceNote || ""}</span>${infoLine ? "<br><span style=\"font-size:8px; color:#0e7490;\">" + infoLine + "</span>" : ""}<br><span style="font-size:8px; color:${colorHex};">Baseline: ${dist}</span></div>`;
        }

        async function exploreNtripNetwork(network, centroid) {
            let stations = [];
            network._qualitySummary = { queried: false };
            network._qualityRows = null;
            if (network.id === "geodnet" && centroid && centroid.geometry) {
                const pt = centroid.geometry.coordinates;
                const bundle = await fetchGeodnetCoverageBundle(pt[1], pt[0], network);
                stations = bundle.stations || [];
                network._qualityRows = bundle.qualityRows;
                network._qualitySummary = bundle.summary || { queried: false };
            }
            if (!stations.length) {
                const casterHits = await Promise.all(
                    (network.casters || []).map(async (c) => {
                        const hostLabel = c.host + ":" + (c.port || 2101);
                        const text = await fetchCasterSourcetable(c.host, c.port);
                        return { hostLabel, text };
                    })
                );
                for (const hit of casterHits) {
                    if (!hit.text) continue;
                    network._lastHost = hit.hostLabel;
                    stations = parseNtripSourcetable(hit.text, network);
                    if (stations.length) break;
                }
            }
            if (!stations.length && network.httpsApis) {
                for (const api of network.httpsApis) {
                    const json = await fetchJsonTimeout(api, 8000);
                    if (!json) continue;
                    stations = parseGeodnetStationsJson(json, network);
                    if (stations.length) break;
                }
            }
            if (network.id === "rbmc") {
                if (stations.length) {
                    stations = collapseRbmcNtripStreams(stations);
                }
                if (!stations.length) {
                    const localTxt = await fetchTextTimeout("rbmc_sourcetable.txt", 5000);
                    if (localTxt && /(?:^|\n)STR;/i.test(localTxt)) {
                        network._lastHost = "gps-ntrip.ibge.gov.br:2101";
                        stations = collapseRbmcNtripStreams(
                            parseNtripSourcetable(localTxt, network)
                        );
                    }
                }
                const ntripCat = await loadRbmcNtripCatalog();
                const byCode = new Map();
                stations.forEach((s) => {
                    byCode.set(
                        rbmcStationCodeFromMount(s.mountpoint || s.code),
                        s
                    );
                });
                const mergeRows = (rows, viaMapper) => {
                    (rows || []).forEach((row) => {
                        const mapped = viaMapper
                            ? mapRbmcCatalogStation(row, network)
                            : {
                                  code: row.code,
                                  stationCode: row.code,
                                  mountpoint: row.mountpoint || row.code,
                                  name: (row.mountpoint || row.code) + " — " + row.name,
                                  lat: row.lat,
                                  lon: row.lon,
                                  networkId: "rbmc",
                                  networkLabel: network.label,
                                  color: network.color,
                                  casterHost: "catálogo IBGE",
                                  typeLabel: "Estação RBMC (NTRIP)",
                                  sourceNote:
                                      row.source === "ibge_csv"
                                          ? "Catálogo RBMC IBGE (CSV)"
                                          : "Catálogo ref. (fallback)",
                              };
                        const key = mapped.stationCode || mapped.code;
                        const prev = byCode.get(key);
                        if (!prev) {
                            stations.push(mapped);
                            byCode.set(key, mapped);
                            return;
                        }
                        if (viaMapper) {
                            prev.lat = mapped.lat;
                            prev.lon = mapped.lon;
                            prev.mountpoint = mapped.mountpoint;
                            prev.altMounts = mapped.altMounts;
                            prev.format = mapped.format || prev.format;
                            prev.nav = mapped.nav || prev.nav;
                            prev.sourceNote = mapped.sourceNote;
                            prev.name = mapped.name;
                            prev.casterHost = mapped.casterHost;
                            prev.stationCode = mapped.stationCode;
                        }
                    });
                };
                if (ntripCat && ntripCat.length) mergeRows(ntripCat, true);
                const csvCat = await loadRbmcOfficialCatalog();
                mergeRows(csvCat, false);
            }
            if (network.id === "geoplus") {
                const catalog = await loadGeoplusOfficialCatalog();
                const have = new Set(
                    stations.map((s) => String(s.mountpoint || s.code || "").toUpperCase())
                );
                catalog.forEach((s) => {
                    const code = String(s.code || "").toUpperCase();
                    if (!code || have.has(code)) return;
                    have.add(code);
                    stations.push({
                        code: s.code,
                        mountpoint: s.code,
                        name: s.code + " — " + s.name,
                        lat: s.lat,
                        lon: s.lon,
                        networkId: "geoplus",
                        networkLabel: network.label,
                        color: network.color,
                        casterHost: "catálogo Geo+",
                        typeLabel: "Estação Geo+ (NTRIP)",
                        stationStatus: s.online === true ? "ONLINE" : s.online === false ? "OFFLINE" : "",
                        sourceNote: geoplusSourceNote(s.source, s.online),
                    });
                });
            }
            if (network.id === "geodnet") {
                const catalog = await loadGeodnetOfficialCatalog();
                const have = new Set(
                    stations.map((s) =>
                        String(s.mountpoint || s.code || s.name || "").toUpperCase()
                    )
                );
                catalog.forEach((s) => {
                    const code = String(s.code || s.name || "").toUpperCase();
                    if (!code || have.has(code)) return;
                    have.add(code);
                    const status = String(s.status || "").toUpperCase();
                    const row = {
                        code: s.code || s.name,
                        mountpoint: "AUTO",
                        name: s.name || s.code,
                        lat: s.lat,
                        lon: s.lon,
                        networkId: "geodnet",
                        networkLabel: network.label,
                        color: network.color,
                        casterHost: "rtk.geodnet.com:2101",
                        typeLabel: network.label + " (NTRIP)",
                        stationStatus: status,
                        sourceNote: "Catálogo GEODNET · mount AUTO",
                    };
                    stations.push(refreshGeodnetSourceNote(row));
                });
            }
            if (network._qualityRows && network._qualityRows.length) {
                stations = mergeGeodnetQuality(stations, network._qualityRows);
            }
            return rankNtripStations(
                centroid,
                dedupeNtripStations(stations),
                NTRIP_RADIUS_KM
            );
        }

        async function fetchRBMC(aoiFeatureCollection) {
            rbmcLayerGroup.clearLayers();
            document.getElementById("rbmc-count").innerText = "A explorar mountpoints NTRIP…";
            window.activeRBMCs = [];
            window.__geodnetPointCoverage = { queried: false };
            geodnetStationInfoCache.clear();

            try {
                const centroid = turf.centroid(aoiFeatureCollection);
                const pt = centroid.geometry.coordinates;
                const centLng = pt[0];
                const centLat = pt[1];

                const perNet = await Promise.all(
                    NTRIP_NETWORKS.map((net) => exploreNtripNetwork(net, centroid))
                );
                const rbmcBases = [];
                const netCounts = {};
                NTRIP_NETWORKS.forEach((net, i) => {
                    netCounts[net.id] = {
                        label: net.label,
                        color: net.color,
                        n: (perNet[i] || []).length,
                    };
                    (perNet[i] || []).forEach((s) => rbmcBases.push(s));
                });
                rbmcBases.sort((a, b) => a.distKm - b.distKm);
                window.activeRBMCs = rbmcBases;
                window.__rbmcCatalogFailed = false;
                window.__ntripNetCounts = netCounts;
                const geodNet = NTRIP_NETWORKS.find((n) => n.id === "geodnet");
                window.__geodnetPointCoverage = (geodNet && geodNet._qualitySummary) || {
                    queried: false,
                };

                const nLive = rbmcBases.length;
                const bits = NTRIP_NETWORKS.map((net) => {
                    const c = netCounts[net.id] && netCounts[net.id].n ? netCounts[net.id].n : 0;
                    return `<span style="color:${net.color}">${c} ${net.label}</span>`;
                });
                const geodQ = window.__geodnetPointCoverage;
                let geodBit = "";
                if (geodQ && geodQ.queried) {
                    if (!geodQ.hasCoverage) {
                        geodBit =
                            ' · <span class="text-amber-400 normal-case font-normal">GEODNET sem cobertura no centróide</span>';
                    } else if (geodQ.best) {
                        const qn = geodnetQualityNote(geodQ.best.quality);
                        geodBit = ` · <span style="color:#22d3ee" class="normal-case font-normal">GEODNET ${qn} no centróide</span>`;
                    }
                }
                document.getElementById("rbmc-count").innerHTML =
                    nLive === 0
                        ? '<span class="text-amber-400 font-bold">0 mountpoints</span> <span class="text-slate-500 normal-case font-normal">a ≤50 km (RBMC · GEODNET · Geo+)</span>' +
                          geodBit
                        : `<b class="text-white">${nLive}</b> NTRIP ≤50 km · ${bits.join(" · ")}` +
                          geodBit;

                const listContainer = document.getElementById("rbmc-list-container");
                const legendList = document.getElementById("rbmc-legend-list");

                rbmcBases.forEach((b) => {
                    const colorHex = b.color || "#22C55E";
                    L.polyline(
                        [
                            [b.lat, b.lon],
                            [centLat, centLng],
                        ],
                        {
                            color: colorHex,
                            weight: 1.5,
                            opacity: 0.8,
                            dashArray: "8,6",
                            pane: "pane_rbmc",
                        }
                    )
                        .bindPopup(
                            `<div style="font-size:10px;text-align:center;"><b>Baseline NTRIP</b><br>${b.name}<br>${b.distKm.toFixed(
                                2
                            )} km · ${b.networkLabel || "NTRIP"}</div>`
                        )
                        .addTo(rbmcLayerGroup);
                });

                let centroidGeod = "Referência das baselines NTRIP (RBMC · GEODNET · Geo+)";
                if (geodQ && geodQ.queried) {
                    if (!geodQ.hasCoverage) {
                        centroidGeod = "GEODNET: sem cobertura neste ponto";
                    } else if (geodQ.best) {
                        const qn = geodnetQualityNote(geodQ.best.quality);
                        const mp = geodQ.best.name ? " · " + geodQ.best.name : "";
                        centroidGeod = "GEODNET no centróide: " + qn + mp;
                    }
                }
                L.circleMarker([centLat, centLng], {
                    pane: "pane_rbmc",
                    radius: 6,
                    color: "#ec4899",
                    weight: 2,
                    fillColor: "#ec4899",
                    fillOpacity: 0.4,
                })
                    .bindPopup(
                        `<div style="text-align:center;font-size:10px;"><b>Centróide do polígono</b><br>${centroidGeod}</div>`
                    )
                    .addTo(rbmcLayerGroup);

                let htmlList = "";
                let legendHtml =
                    '<div class="text-[7.5px] font-bold text-slate-400 uppercase tracking-widest mb-1">Mountpoints NTRIP ≤50 km</div>';

                if (rbmcBases.length === 0) {
                    htmlList = `<div class="text-[8px] text-amber-400/90 font-mono border-b border-slate-700/50 pb-1">Nenhum mountpoint RBMC / GEODNET / Geo+ a ≤50 km. Se o caster Geo+ for privado, a sourcetable pode exigir conta.</div>`;
                    legendHtml += `<div class="text-[7px] text-slate-400 font-mono leading-tight">Nenhuma estação a ≤50 km.</div>`;
                } else {
                    rbmcBases.forEach((b) => {
                        const colorHex = b.color || "#22C55E";
                        const size = 22;
                        const ring = "border-[2.5px]";
                        const mp = b.mountpoint || b.code || "";
                        const iconHtml = `<div style="background:rgba(1,4,9,0.7); ${ring} border-color:${colorHex}; border-radius:50%; width:${size}px; height:${size}px; display:flex; align-items:center; justify-content:center; box-shadow:0 0 10px ${colorHex};"><div style="width:4px; height:4px; background:${colorHex}; border-radius:50%;"></div></div>`;
                        L.marker([b.lat, b.lon], {
                            pane: "pane_rbmc",
                            icon: L.divIcon({
                                html: iconHtml,
                                className: "",
                                iconSize: [size, size],
                                iconAnchor: [size / 2, size / 2],
                            }),
                        })
                            .bindPopup(ntripStationPopupHtml(b, colorHex))
                            .on("popupopen", async function () {
                                if (b.networkId !== "geodnet") return;
                                const info = await fetchGeodnetStationInfo(
                                    b.mountpoint || b.code || b.name
                                );
                                if (!info) return;
                                b.stationInfo = info;
                                this.setPopupContent(ntripStationPopupHtml(b, colorHex));
                            })
                            .addTo(rbmcLayerGroup);

                        htmlList += `
                            <div class="flex justify-between items-center text-[8px] font-mono text-slate-400 border-b border-slate-700/50 pb-1">
                                <span class="truncate pr-2" style="color:${colorHex}" title="${escHtml(b.name)}">${escHtml(b.networkLabel || "")} · ${escHtml(mp)}${ntripStationDisplayQuality(b) ? " Q" + escHtml(ntripStationDisplayQuality(b)) : ""}</span>
                                <span class="text-right whitespace-nowrap text-white font-bold">${b.distKm.toFixed(1)} km</span>
                            </div>`;

                        legendHtml += `
                            <div class="flex justify-between items-center text-[7.5px] font-mono text-slate-300">
                                <span class="truncate pr-2" style="max-width:150px; color:${colorHex};" title="${escHtml(b.name)}">• ${escHtml(b.networkLabel || "")} ${escHtml(mp)}${ntripStationDisplayQuality(b) ? " Q" + escHtml(ntripStationDisplayQuality(b)) : ""}</span>
                                <span>${b.distKm.toFixed(1)} km</span>
                            </div>`;
                    });
                }

                listContainer.innerHTML = htmlList;
                listContainer.classList.remove("hidden");
                listContainer.classList.add("flex");

                legendList.innerHTML = legendHtml;
                legendList.classList.remove("hidden");

                const nearestGeod = rbmcBases.find((s) => s.networkId === "geodnet");
                if (nearestGeod) {
                    fetchGeodnetStationInfo(
                        nearestGeod.mountpoint || nearestGeod.code || nearestGeod.name
                    ).then((info) => {
                        if (info) nearestGeod.stationInfo = info;
                    });
                }
            } catch (e) {
                console.warn("Falha ao montar camada RBMC", e);
                window.__rbmcCatalogFailed = true;
                window.activeRBMCs = [];
                window.__geodnetPointCoverage = { queried: false };
                document.getElementById("rbmc-count").innerHTML =
                    '<span class="text-red-400">Erro ao explorar NTRIP</span>';
                const listContainer = document.getElementById("rbmc-list-container");
                const legendList = document.getElementById("rbmc-legend-list");
                if (listContainer) {
                    listContainer.innerHTML = "";
                    listContainer.classList.add("hidden");
                    listContainer.classList.remove("flex");
                }
                if (legendList) {
                    legendList.innerHTML = "";
                    legendList.classList.add("hidden");
                }
            }
        }

        function flattenPolygonsFromFeatures(features) {
            const out = [];
            features.forEach((f) => {
                if (!f || !f.geometry) return;
                if (f.geometry.type === "Polygon") out.push(turf.polygon(f.geometry.coordinates));
                else if (f.geometry.type === "MultiPolygon") {
                    f.geometry.coordinates.forEach((rings) => out.push(turf.polygon(rings)));
                }
            });
            return out;
        }

        function formatAreaKm2TwoDecimals(km2) {
            if (km2 == null || km2 <= 0 || Number.isNaN(Number(km2))) return "—";
            return `${Number(km2).toFixed(2)} km²`;
        }

        function formatAreaHaOneDecimal(ha) {
            if (ha == null || ha <= 0 || Number.isNaN(Number(ha))) return "—";
            return `${Number(ha).toFixed(1)} ha`;
        }

        function formatAreaKm2Ha(km2, ha) {
            const km = Number(km2) || 0;
            const h = ha != null ? Number(ha) : km * 100;
            if (km <= 0 && h <= 0) return "—";
            return `${h.toFixed(1)} ha · ${km.toFixed(2)} km²`;
        }

        function updateLegendAreaQuantities() {
            const elFlight = document.getElementById("legend-area-flight-km2");
            const elOverlap = document.getElementById("legend-area-overlap-km2");
            let areaKm2 = stats.areaKm2;
            let areaHa = stats.areaHa;
            if (
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch() &&
                typeof window.computeCampaignMissionTotals === "function"
            ) {
                const camp = window.computeCampaignMissionTotals();
                if (camp && camp.totalAreaKm2 > 0) {
                    areaKm2 = camp.totalAreaKm2;
                    areaHa = camp.totalAreaHa;
                }
            }
            if (elFlight) {
                elFlight.textContent =
                    areaKm2 > 0
                        ? formatAreaKm2Ha(areaKm2, areaHa)
                        : "—";
            }
            if (elOverlap) {
                elOverlap.textContent =
                    stats.coneOverlapKm2 != null && stats.coneOverlapKm2 > 1e-10
                        ? formatAreaKm2TwoDecimals(stats.coneOverlapKm2)
                        : "—";
            }
        }

        /** Polígonos usados na detecção FlySafe — campanha inteira no lote de bairros. */
        function getAirspaceConflictPolys() {
            if (
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch() &&
                rawCampaignAOIFeatures.length
            ) {
                return rawCampaignAOIFeatures;
            }
            return rawAOIFeatures;
        }

        function getConeAoiOverlapMergedFeature() {
            if (!window.airportConePolys || !window.airportConePolys.length || !rawAOIFeatures.length) return null;
            const aoiPieces = flattenPolygonsFromFeatures(rawAOIFeatures);
            if (!aoiPieces.length) return null;
            let merged = null;
            aoiPieces.forEach((aoiPoly) => {
                window.airportConePolys.forEach((cone) => {
                    try {
                        const inter = turf.intersect(aoiPoly, cone);
                        if (inter && inter.geometry && turf.area(inter) > 0.05) {
                            merged = merged ? turf.union(merged, inter) : inter;
                        }
                    } catch (_) {}
                });
            });
            if (merged && merged.geometry && turf.area(merged) > 1e-8) return merged;
            return null;
        }

        function computeAirportConeOverlapAndHighlight() {
            coneOverlapLayerGroup.clearLayers();
            stats.coneOverlapKm2 = null;
            stats.coneOverlapHa = null;
            const merged = getConeAoiOverlapMergedFeature();
            if (merged && merged.geometry) {
                const km2 = turf.area(merged) / 1e6;
                if (km2 > 1e-8) {
                    stats.coneOverlapKm2 = km2;
                    stats.coneOverlapHa = km2 * 100;
                    L.geoJSON(merged, {
                        pane: "pane_cone_overlap",
                        style: {
                            color: "#f59e0b",
                            weight: 4,
                            fillColor: "#fbbf24",
                            fillOpacity: 0.55,
                            dashArray: "5,3",
                        },
                    }).addTo(coneOverlapLayerGroup);
                }
            }
            updateLegendAreaQuantities();
        }

        function turfBboxToLeafletBounds(bbox) {
            return L.latLngBounds(L.latLng(bbox[1], bbox[0]), L.latLng(bbox[3], bbox[2]));
        }

        function getPdfBoundsVisaoGeral() {
            if (!aoiLayer) return null;
            const pdfBounds = L.latLngBounds(aoiLayer.getBounds());
            try {
                [airspaceLayerGroup, rbmcLayerGroup, flightLayerGroup, coneOverlapLayerGroup, pointsLayerGroup].forEach((grp) => {
                    grp.eachLayer((ly) => {
                        if (ly.getBounds && ly.getBounds().isValid()) pdfBounds.extend(ly.getBounds());
                    });
                });
            } catch (_) {}
            return pdfBounds.isValid() ? pdfBounds : null;
        }

        /** Enquadramento centrado no AOI + malha de voo (sem NTRIP/cones distantes). */
        function getPdfBoundsAoiFlight() {
            return getPdfBoundsAreaVoo({ bairroOnly: true });
        }

        function getPdfBoundsAreaVoo(opts) {
            opts = opts || {};
            if (!aoiLayer) return null;
            const b = L.latLngBounds(aoiLayer.getBounds());
            try {
                flightLayerGroup.eachLayer((ly) => {
                    if (ly.getBounds && ly.getBounds().isValid()) b.extend(ly.getBounds());
                });
                if (!opts.bairroOnly) {
                    pointsLayerGroup.eachLayer((ly) => {
                        if (typeof ly.getLatLng === "function") {
                            const ll = ly.getLatLng();
                            if (ll) b.extend(ll);
                        }
                    });
                    [airspaceLayerGroup, rbmcLayerGroup, coneOverlapLayerGroup].forEach((grp) => {
                        grp.eachLayer((ly) => {
                            if (ly.getBounds && ly.getBounds().isValid()) b.extend(ly.getBounds());
                        });
                    });
                }
            } catch (_) {}
            return b.isValid() ? b : null;
        }

        /** Cones DJI cujo polígono intersecta a área de voo (não apenas “perto”). */
        function coneFeatureIntersectsAoi(cone) {
            if (!aoiFC || !cone) return false;
            try {
                if (turf.booleanIntersects(aoiFC, cone)) return true;
            } catch (_) {}
            try {
                const inter = turf.intersect(aoiFC, cone);
                return !!(inter && inter.geometry && turf.area(inter) > 1e-10);
            } catch (_) {}
            return false;
        }

        /** União da intersecção entre todos os polígonos AOI e um módulo de cone (para SIG / GPKG). */
        function mergeConeAoiIntersectionGeom(cone) {
            if (!cone || !rawAOIFeatures || !rawAOIFeatures.length) return null;
            let merged = null;
            rawAOIFeatures.forEach((poly) => {
                try {
                    const inter = turf.intersect(poly, cone);
                    if (inter && inter.geometry && turf.area(inter) > 1e-10) {
                        merged = merged ? turf.union(merged, inter) : inter;
                    }
                } catch (_) {}
            });
            if (!merged || !merged.geometry || turf.area(merged) < 1e-10) return null;
            return merged;
        }

        /** Bbox em enquadramento total: só cones que cobrem / cruzam o polígono de voo. */
        function getPdfBoundsCones() {
            if (!window.airportConePolys || !window.airportConePolys.length || !aoiFC) return null;
            try {
                const overlapping = window.airportConePolys.filter(coneFeatureIntersectsAoi);
                if (overlapping.length === 0) return null;
                const bb = turf.bbox(turf.featureCollection(overlapping));
                return turfBboxToLeafletBounds(bb);
            } catch (_) {
                return null;
            }
        }

        /** Enquadramento total da zona onde cone e área de voo se intersectam (mínima margem). */
        function getPdfBoundsOverlapContext() {
            const merged = getConeAoiOverlapMergedFeature();
            if (!merged) return null;
            try {
                let feat = merged;
                try {
                    const buff = turf.buffer(merged, 0.1, { units: "kilometers", steps: 8 });
                    if (buff && buff.geometry) feat = buff;
                } catch (_) {}
                return turfBboxToLeafletBounds(turf.bbox(feat));
            } catch (_) {
                return null;
            }
        }

        /** Métricas por polígono de cone modelado que intersecta o AOI (para relatório técnico). */
        function computeConeAoiIntersectionSegmentsForPdf() {
            const out = [];
            if (!aoiFC || !rawAOIFeatures || !rawAOIFeatures.length || !window.airportConePolys || !window.airportConePolys.length) {
                return out;
            }
            const aoiKm2 = stats.areaKm2 > 0 ? stats.areaKm2 : null;
            window.airportConePolys.forEach((cone, i) => {
                if (!coneFeatureIntersectsAoi(cone)) return;
                let sumM2 = 0;
                rawAOIFeatures.forEach((poly) => {
                    try {
                        const inter = turf.intersect(poly, cone);
                        if (inter && inter.geometry) sumM2 += turf.area(inter);
                    } catch (_) {}
                });
                const km2 = sumM2 / 1e6;
                if (km2 < 1e-10) return;
                const ha = km2 * 100;
                const pctAoi = aoiKm2 != null ? (km2 / aoiKm2) * 100 : null;
                out.push({ n: i + 1, km2, ha, pctAoi });
            });
            return out;
        }

        function buildPdfConeIntersectionTechnicalHtml() {
            const segments = computeConeAoiIntersectionSegmentsForPdf();
            const aoiKm2 = stats.areaKm2 > 0 ? stats.areaKm2 : null;
            let mergedKm2 = stats.coneOverlapKm2;
            let mergedHa = stats.coneOverlapHa;
            if (mergedKm2 != null && mergedHa == null) mergedHa = mergedKm2 * 100;
            if ((mergedKm2 == null || mergedHa == null) && segments.length > 0) {
                const merged = getConeAoiOverlapMergedFeature();
                if (merged && merged.geometry) {
                    mergedKm2 = turf.area(merged) / 1e6;
                    mergedHa = mergedKm2 * 100;
                }
            }
            const pctUnion =
                mergedKm2 != null && aoiKm2 != null && aoiKm2 > 0 ? ((mergedKm2 / aoiKm2) * 100).toFixed(2) : null;
            const intro = `<p style="margin:0 0 8px 0;font-size:9px;color:#334155;line-height:1.45;text-align:justify;">Cones de aproximação <b>modelados em software</b> a partir de eixos de pista (OpenStreetMap / Overpass), prisma nominal <b>8,5°</b> por segmento, alinhados à lógica de zonas de altitude DJI FlySafe usada nesta aplicação. Áreas (ha, km², %) calculadas em <b>elipsoide</b> sobre coordenadas geográficas (WGS84); o relatório posiciona o projeto em <b>SIRGAS2000 UTM</b> na zona do centróide. A linha <b>«União (sem dupla contagem)»</b> corresponde à área única sobreposta (geometria fundida), adequada para quantificar o conflito global com a missão.</p>`;
            if (segments.length === 0 && (mergedKm2 == null || mergedKm2 < 1e-10)) {
                return (
                    intro +
                    `<p style="margin:0;font-size:9px;color:#64748b;font-weight:700;">Sem interseção mensurável entre os cones modelados e o polígono de voo delimitado.</p>`
                );
            }
            const rowsHtml = segments
                .map((s) => {
                    const pctStr = s.pctAoi != null ? s.pctAoi.toFixed(2) + " %" : "—";
                    return `<tr>
                        <td style="padding:5px 8px;border:1px solid #cbd5e1;text-align:center;font-weight:800;">${s.n}</td>
                        <td style="padding:5px 8px;border:1px solid #cbd5e1;text-align:right;">${s.ha.toFixed(3)}</td>
                        <td style="padding:5px 8px;border:1px solid #cbd5e1;text-align:right;">${s.km2.toFixed(4)}</td>
                        <td style="padding:5px 8px;border:1px solid #cbd5e1;text-align:right;">${pctStr}</td>
                    </tr>`;
                })
                .join("");
            let unionRow = "";
            if (mergedKm2 != null && mergedKm2 > 1e-10) {
                unionRow = `<tr style="background:#fffbeb;">
                    <td style="padding:6px 8px;border:1px solid #cbd5e1;font-weight:900;color:#b45309;">União (sem dupla contagem)</td>
                    <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:right;font-weight:900;color:#b45309;">${mergedHa.toFixed(3)}</td>
                    <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:right;font-weight:900;color:#b45309;">${mergedKm2.toFixed(4)}</td>
                    <td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:right;font-weight:900;color:#b45309;">${pctUnion != null ? pctUnion + " %" : "—"}</td>
                </tr>`;
            }
            return (
                intro +
                `<table style="width:100%;border-collapse:collapse;font-size:8.5px;margin-bottom:6px;">
                    <tr style="background:#fef3c7;">
                        <th style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;">Módulo cone #</th>
                        <th style="padding:5px 6px;border:1px solid #cbd5e1;text-align:right;">Interseção (ha)</th>
                        <th style="padding:5px 6px;border:1px solid #cbd5e1;text-align:right;">Interseção (km²)</th>
                        <th style="padding:5px 6px;border:1px solid #cbd5e1;text-align:right;">% da área de voo</th>
                    </tr>
                    ${rowsHtml}
                    ${unionRow}
                </table>
                <p style="margin:0;font-size:7.5px;color:#64748b;line-height:1.35;">Área de voo delimitada (referência): <b>${aoiKm2 != null ? aoiKm2.toFixed(2) + " km²" : "—"}</b>. Percentagens calculadas sobre esta área. Para licenciamento operacional use sempre cartografia e NOTAM oficiais (DECEA/ANAC).</p>`
            );
        }

        /** Soma dias a YYYY-MM-DD de forma estável (evita desvios com toISOString() e fusos). */
        function addDaysToISODate(isoYmd, deltaDays) {
            if (!isoYmd || !/^\d{4}-\d{2}-\d{2}$/.test(String(isoYmd).trim())) return null;
            const [y, m, d] = isoYmd.trim().split("-").map(Number);
            const u = Date.UTC(y, m - 1, d + deltaDays);
            const dt = new Date(u);
            return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
        }

        function findOpenMeteoDayIndex(dates, ymd) {
            if (!dates || !dates.length || !ymd) return -1;
            let i = dates.indexOf(ymd);
            if (i !== -1) return i;
            const prev = addDaysToISODate(ymd, -1);
            const next = addDaysToISODate(ymd, 1);
            if (prev && (i = dates.indexOf(prev)) !== -1) return i;
            if (next && (i = dates.indexOf(next)) !== -1) return i;
            return -1;
        }

        /** INPE CPTEC costuma usar DD/MM/AAAA ou ISO; alinhar ao dia da missão. */
        function findInpeRowForISODate(isoYmd) {
            if (!globalINPEData || !isoYmd) return null;
            for (let k = 0; k < globalINPEData.length; k++) {
                const row = globalINPEData[k];
                if (!row || row.data == null) continue;
                const s = String(row.data).trim();
                if (s === isoYmd) return row;
                const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
                if (m) {
                    const dd = m[1].padStart(2, "0");
                    const mo = m[2].padStart(2, "0");
                    const yy = m[3];
                    if (`${yy}-${mo}-${dd}` === isoYmd) return row;
                }
            }
            return null;
        }

        function aggregateMetNoByDay(json) {
            if (!json || !json.properties || !Array.isArray(json.properties.timeseries)) return null;
            const byDate = {};
            for (let i = 0; i < json.properties.timeseries.length; i++) {
                const entry = json.properties.timeseries[i];
                if (!entry || !entry.time) continue;
                const day = String(entry.time).slice(0, 10);
                if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
                if (!byDate[day]) byDate[day] = { temps: [], winds: [], gusts: [], precip: [] };
                const det = entry.data && entry.data.instant ? entry.data.instant.details : null;
                if (det) {
                    if (det.air_temperature != null) byDate[day].temps.push(Number(det.air_temperature));
                    if (det.wind_speed != null) byDate[day].winds.push(Number(det.wind_speed));
                    if (det.wind_speed_of_gust != null) byDate[day].gusts.push(Number(det.wind_speed_of_gust));
                }
                const n1 = entry.data && entry.data.next_1_hours && entry.data.next_1_hours.details;
                if (n1 && n1.precipitation_amount != null) byDate[day].precip.push(Number(n1.precipitation_amount));
            }
            const out = {};
            Object.keys(byDate).forEach((day) => {
                const b = byDate[day];
                const tMax = b.temps.length ? Math.max.apply(null, b.temps) : null;
                const tMin = b.temps.length ? Math.min.apply(null, b.temps) : null;
                const windMaxMs = b.winds.length ? Math.max.apply(null, b.winds) : null;
                const gustMaxMs = b.gusts.length ? Math.max.apply(null, b.gusts) : null;
                const precipSum = b.precip.reduce((a, x) => a + (Number.isFinite(x) ? x : 0), 0);
                out[day] = {
                    tMax,
                    tMin,
                    windMaxKmh: windMaxMs != null ? windMaxMs * 3.6 : null,
                    gustMaxKmh: gustMaxMs != null ? gustMaxMs * 3.6 : null,
                    precipSumMm: precipSum > 0.02 ? precipSum : null,
                };
            });
            return Object.keys(out).length ? out : null;
        }

        function wmoCodeShortLabel(code) {
            const c = Number(code);
            if (code == null || Number.isNaN(c)) return "—";
            if (c === 0) return "Limpo";
            if (c <= 3) return "Claro";
            if (c <= 48) return "Nuv.";
            if (c <= 57) return "Nevoeiro";
            if (c <= 67) return "Chuva";
            if (c <= 77) return "Neve";
            if (c <= 82) return "Panc.";
            if (c <= 86) return "Neve f.";
            if (c <= 99) return "Trov.";
            return String(c);
        }

        function climateDayViabilityScore(rainProb, windKmh, gustKmh, profile) {
            const lim = getAircraftClimateLimits(profile);
            const r = Number(rainProb) || 0;
            const w = Number(windKmh) || 0;
            const g = Number(gustKmh) || 0;
            const rainPen =
                r <= lim.rainWarnPct
                    ? r * 0.55
                    : lim.rainWarnPct * 0.55 +
                      (r - lim.rainWarnPct) * 1.35;
            const windPen =
                Math.max(0, w - lim.windSoftKmh) * 1.85 +
                Math.max(0, w - lim.windMaxKmh) * 4.5;
            const gustPen =
                Math.max(0, g - lim.windMaxKmh) * 3.2 +
                Math.max(0, g - lim.gustMaxKmh) * 7;
            return Math.max(
                0,
                Math.min(100, Math.round(100 - rainPen - windPen - gustPen))
            );
        }

        function renderClimateDetailPanel() {
            const tbody = document.getElementById("clima-detail-tbody");
            const fontesEl = document.getElementById("clima-fontes-status");
            const metaEl = document.getElementById("clima-meta-loc");
            const footEl = document.getElementById("clima-footnote");
            if (!tbody || !fontesEl) return;
            tbody.innerHTML = "";
            const lat = stats.centroidLat;
            const lng = stats.centroidLng;
            const windLimitKmh = (activeProfile.maxWindMps || 12) * 3.6;
            if (!globalForecastData || !globalForecastData.dates || !globalForecastData.dates.length) {
                tbody.innerHTML =
                    '<tr><td colspan="16" class="p-6 text-center text-slate-500 text-[9px]">Carregue um polígono ou use «Atualizar dados». Sem série diária do Open-Meteo.</td></tr>';
                if (footEl) {
                    footEl.textContent =
                        "Sem dados numéricos. Verifique a ligação à Internet ou tente «Atualizar dados» na aba Análise climática.";
                }
                return;
            }
            const gfs = globalForecastData;
            const ecmwf = globalWeatherAux.ecmwf;
            const metNo = globalWeatherAux.metNo;
            const d0 = gfs.dates;
            for (let i = 0; i < d0.length; i++) {
                const ymd = d0[i];
                const rowBg = i % 2 === 0 ? "bg-[#070a0f]" : "bg-[#0c1018]";
                const fused = getFusedClimateForDay(ymd);
                const tmin = fused.tMin;
                const tmax = fused.tMax;
                let r = fused.rainProb;
                const w = fused.windKmh;
                const g = fused.gustKmh;
                const inpeDay = fused.inpeDay;
                const idx = i;
                const code = gfs.weathercode != null ? gfs.weathercode[idx] : null;
                const mm = gfs.precipSumMm != null ? gfs.precipSumMm[idx] : null;
                const ph = gfs.precipHours != null ? gfs.precipHours[idx] : null;
                const cc = gfs.cloudMean != null ? gfs.cloudMean[idx] : null;
                const rh = gfs.humidityMean != null ? gfs.humidityMean[idx] : null;
                const uv =
                    inpeDay && inpeDay.indice_uv != null && inpeDay.indice_uv > 0
                        ? inpeDay.indice_uv
                        : gfs.uvMax != null
                          ? gfs.uvMax[idx]
                          : null;
                const sunS = gfs.sunshineSec != null ? gfs.sunshineSec[idx] : null;
                const sunH =
                    sunS != null && Number.isFinite(sunS) ? (sunS / 3600).toFixed(1) + "h" : "—";

                const ecmwfParts = [];
                if (ecmwf && ecmwf.dates) {
                    const j = findOpenMeteoDayIndex(ecmwf.dates, ymd);
                    if (j !== -1) {
                        const er = ecmwf.rainProbs[j];
                        const eg = ecmwf.gusts[j];
                        ecmwfParts.push("P" + (er != null ? Math.round(er) : "—") + "%");
                        ecmwfParts.push("R" + (eg != null ? Math.round(eg) : "—"));
                        if (er != null && r != null) {
                            const d = Math.round(er) - Math.round(Number(r));
                            if (d !== 0) ecmwfParts.push("Δ" + (d > 0 ? "+" : "") + d + "%");
                        }
                    }
                }
                const ecmwfCell = ecmwfParts.length ? ecmwfParts.join(" ") : "—";

                let mnCell = "—";
                if (metNo && metNo[ymd]) {
                    const m = metNo[ymd];
                    mnCell =
                        (m.tMax != null ? Math.round(m.tMax) : "—") +
                        "° " +
                        (m.windMaxKmh != null ? Math.round(m.windMaxKmh) : "—") +
                        "km/h";
                    if (m.precipSumMm != null) mnCell += " · " + m.precipSumMm.toFixed(1) + "mm";
                }

                const inpeTxt = fused.inpeTxt;

                const score = climateDayViabilityScore(r, w, g);
                let synthColor = "#22c55e";
                let synthTxt = "OK (" + score + ")";
                if (score < 50) {
                    synthColor = "#ef4444";
                    synthTxt = "Evitar (" + score + ")";
                } else if (score < 75) {
                    synthColor = "#f59e0b";
                    synthTxt = "Atenção (" + score + ")";
                }
                if (g != null && g > windLimitKmh) {
                    synthTxt += " · Raj.>UAV";
                    synthColor = score < 75 ? synthColor : "#f97316";
                }

                const tr = document.createElement("tr");
                tr.className = rowBg;
                tr.innerHTML =
                    '<td class="p-2 font-mono text-sky-300/90 sticky left-0 z-[1] ' +
                    rowBg +
                    '">' +
                    ymd +
                    "</td>" +
                    '<td class="p-2 text-slate-400">' +
                    wmoCodeShortLabel(code) +
                    "</td>" +
                    '<td class="p-2 whitespace-nowrap">' +
                    (tmin != null ? Math.round(tmin) : "—") +
                    " / " +
                    (tmax != null ? Math.round(tmax) : "—") +
                    "°</td>" +
                    '<td class="p-2">' +
                    (r != null ? Math.round(r) : "—") +
                    "%</td>" +
                    '<td class="p-2">' +
                    (mm != null ? Number(mm).toFixed(1) : "—") +
                    " / " +
                    (ph != null ? ph : "—") +
                    "</td>" +
                    '<td class="p-2">' +
                    (cc != null ? Math.round(cc) : "—") +
                    "</td>" +
                    '<td class="p-2">' +
                    (rh != null ? Math.round(rh) : "—") +
                    "</td>" +
                    '<td class="p-2">' +
                    (uv != null ? Number(uv).toFixed(1) : "—") +
                    "</td>" +
                    '<td class="p-2">' +
                    sunH +
                    "</td>" +
                    '<td class="p-2">' +
                    (w != null ? Math.round(w) : "—") +
                    "</td>" +
                    '<td class="p-2 font-semibold">' +
                    (g != null ? Math.round(g) : "—") +
                    "</td>" +
                    '<td class="p-2 text-[7px] leading-tight text-slate-300">' +
                    ecmwfCell +
                    "</td>" +
                    '<td class="p-2 text-[7px] leading-tight text-slate-300">' +
                    mnCell +
                    "</td>" +
                    '<td class="p-2 text-[7px] leading-tight text-cyan-200/90 max-w-[140px]">' +
                    fused.opsCell +
                    "</td>" +
                    '<td class="p-2 text-[7px] text-amber-200/90">' +
                    inpeTxt +
                    "</td>" +
                    '<td class="p-2 font-black" style="color:' +
                    synthColor +
                    '">' +
                    synthTxt +
                    "</td>";
                tbody.appendChild(tr);
            }

            const err = globalWeatherAux.fetchErrors || {};
            const badges = [
                { label: "Open-Meteo (best_match)", ok: !!(gfs && gfs.dates) },
                { label: "Open-Meteo horário (janelas)", ok: !!globalWeatherAux.opsHourly },
                { label: "ECMWF IFS 0,25°", ok: !!globalWeatherAux.ecmwf },
                { label: "MET Norway (yr.no)", ok: !!globalWeatherAux.metNo },
                {
                    label: globalWeatherAux.cptec
                        ? "CPTEC/INPE · " +
                          (globalWeatherAux.cptec.cidade || "BR") +
                          (globalWeatherAux.cptec.estado ? "/" + globalWeatherAux.cptec.estado : "")
                        : "CPTEC/INPE (Brasil)",
                    ok: !!(globalINPEData && globalINPEData.length),
                },
            ];
            fontesEl.innerHTML = badges
                .map(
                    (b) =>
                        '<span class="px-2 py-0.5 rounded text-[7px] font-bold uppercase tracking-wide border ' +
                        (b.ok
                            ? "border-emerald-500/40 bg-emerald-900/30 text-emerald-300"
                            : "border-slate-600 bg-slate-800/50 text-slate-500") +
                        '">' +
                        b.label +
                        "</span>"
                )
                .join("");
            const errKeys = Object.keys(err);
            if (errKeys.length) {
                fontesEl.appendChild(document.createElement("br"));
                const sp = document.createElement("span");
                sp.className = "text-[7px] text-red-400/90";
                sp.textContent = "Falhas parciais: " + errKeys.join(", ");
                fontesEl.appendChild(sp);
            }
            if (metaEl) {
                let t =
                    lat != null && lng != null
                        ? (stats.sirgasCrsLabel
                              ? stats.sirgasCrsLabel +
                                " · E " +
                                (stats.sirgasUtmE != null ? stats.sirgasUtmE.toFixed(1) : "—") +
                                " N " +
                                (stats.sirgasUtmN != null ? stats.sirgasUtmN.toFixed(1) : "—") +
                                " m (centróide) · WGS84 " +
                                lat.toFixed(5) +
                                "°, " +
                                lng.toFixed(5) +
                                "° · APIs clima em grau · rajada ref. UAV ~" +
                                Math.round(windLimitKmh) +
                                " km/h"
                              : "WGS84 · " +
                                lat.toFixed(5) +
                                "°, " +
                                lng.toFixed(5) +
                                "° · rajada ref. UAV ~" +
                                Math.round(windLimitKmh) +
                                " km/h")
                        : "";
                if (globalWeatherAux.cptec && globalWeatherAux.cptec.cidade) {
                    t =
                        globalWeatherAux.cptec.cidade +
                        (globalWeatherAux.cptec.estado ? " — " + globalWeatherAux.cptec.estado : "") +
                        (globalWeatherAux.cptec.atualizado_em
                            ? " · CPTEC " + globalWeatherAux.cptec.atualizado_em
                            : "") +
                        " · " +
                        t;
                } else if (globalWeatherAux.locationLabel) {
                    t = globalWeatherAux.locationLabel + " · " + t;
                }
                if (globalWeatherAux.fetchedAt) t += " · atualizado " + globalWeatherAux.fetchedAt;
                metaEl.textContent = t;
            }
            if (footEl) {
                footEl.innerHTML =
                    "<b>Nota técnica:</b> No Brasil, a previsão <b>CPTEC/INPE</b> (Brasil API) usa as coordenadas WGS84 do centróide — mais precisa que pesquisa só pelo nome do município. A coluna <b>Janela voo</b> cruza Open-Meteo <b>horário</b> nas faixas 08:00–12:00 e 13:00–15:00 (almoço excluído). A síntese funde CPTEC + janelas + modelos globais (GFS/ECMWF/MET Norway) de forma conservadora. Não substitui NOTAM, SIGMET ou autorização operacional.";
            }
        }

        window.showSideTab = function (which) {
            const plane = document.getElementById("panel-planeamento");
            const clima = document.getElementById("panel-clima");
            const bp = document.getElementById("tab-btn-planeamento");
            const bc = document.getElementById("tab-btn-clima");
            if (!plane || !clima || !bp || !bc) return;
            if (which === "clima") {
                plane.classList.add("hidden");
                clima.classList.remove("hidden");
                bp.classList.remove("border-aeroplan-green", "text-white");
                bp.classList.add("border-transparent", "text-slate-500");
                bc.classList.add("border-sky-400", "text-white");
                bc.classList.remove("border-transparent", "text-slate-500");
                renderClimateDetailPanel();
            } else {
                clima.classList.add("hidden");
                plane.classList.remove("hidden");
                bc.classList.remove("border-sky-400", "text-white");
                bc.classList.add("border-transparent", "text-slate-500");
                bp.classList.add("border-aeroplan-green", "text-white");
                bp.classList.remove("border-transparent", "text-slate-500");
            }
            try {
                lucide.createIcons();
            } catch (_) {}
        };

        window.refreshClimateFromCentroid = async function () {
            if (stats.centroidLat == null || stats.centroidLng == null) return;
            const st = document.getElementById("clima-refresh-status");
            if (st) st.textContent = "A consultar CPTEC/INPE (coord.), Open-Meteo horário, ECMWF, MET Norway…";
            try {
                await fetchWeather(stats.centroidLat, stats.centroidLng);
                recalculateFlight();
                renderClimateDetailPanel();
                if (st) st.textContent = "Concluído · " + (globalWeatherAux.fetchedAt || "");
            } catch (_) {
                if (st) st.textContent = "Erro ao atualizar previsão.";
            }
        };

        function getMissionClimateDates(pdfOpts) {
            pdfOpts = pdfOpts || {};
            let startDateInput = pdfOpts.scheduleStartIso
                ? String(pdfOpts.scheduleStartIso).trim()
                : (document.getElementById("flight-start-date").value || "").trim();
            if (!startDateInput) {
                const t = new Date();
                startDateInput = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
            }
            let daysNeeded = pdfOpts.daysNeeded;
            if (daysNeeded == null || daysNeeded < 1) {
                const estEl = document.getElementById("est-days");
                const estRaw = (estEl && (estEl.textContent || estEl.innerText || "")).trim();
                const parsedDays = parseInt(estRaw.replace(/[^\d]/g, "") || "0", 10);
                daysNeeded = Math.max(1, Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 1);
            }
            daysNeeded = Math.max(1, Math.min(31, Number(daysNeeded) || 1));
            const out = [];
            for (let i = 0; i < daysNeeded; i++) {
                const dateStr = addDaysToISODate(startDateInput, i);
                if (!dateStr) continue;
                const [yy, mm, dd] = dateStr.split("-").map(Number);
                const checkDate = new Date(yy, mm - 1, dd);
                out.push({
                    dateStr,
                    dayLabel: checkDate.toLocaleDateString("pt-PT", {
                        weekday: "short",
                        day: "2-digit",
                        month: "2-digit",
                        year: "numeric",
                    }),
                });
            }
            return out;
        }

        function fmtPdfTemp(v) {
            return v != null && v !== "" && !Number.isNaN(Number(v))
                ? `${Number(v).toFixed(1)} °C`
                : "—";
        }

        function fmtPdfPct(v) {
            return v != null && v !== "" && !Number.isNaN(Number(v))
                ? `${Math.round(Number(v))}%`
                : "—";
        }

        function fmtPdfWind(v) {
            return v != null && v !== "" && !Number.isNaN(Number(v))
                ? `${Math.round(Number(v))} km/h`
                : "—";
        }

        function climateSynthLabel(score, gustKmh, windLimitKmh) {
            const s = Number(score) || 0;
            let txt = s >= 75 ? "OK" : s >= 50 ? "ATENÇÃO" : "EVITAR";
            let color = s >= 75 ? "#15803d" : s >= 50 ? "#b45309" : "#dc2626";
            if (gustKmh != null && gustKmh > windLimitKmh) {
                txt += " · Raj.>UAV";
                if (s >= 75) color = "#ea580c";
            }
            return { txt: txt + " (" + s + ")", color };
        }

        /** Catálogo de fontes ordenado por confiabilidade operacional (Brasil). */
        function getClimateSourcesCatalog() {
            const cptecPlace =
                globalWeatherAux.cptec && globalWeatherAux.cptec.cidade
                    ? globalWeatherAux.cptec.cidade +
                      (globalWeatherAux.cptec.estado
                          ? "/" + globalWeatherAux.cptec.estado
                          : "")
                    : "";
            return [
                {
                    id: "cptec",
                    rank: 1,
                    name: "CPTEC/INPE (Brasil)",
                    subtitle: cptecPlace
                        ? "Município CPTEC: " + cptecPlace
                        : "Modelo nacional CPTEC via Brasil API",
                    reliability:
                        "Máxima — previsão oficial brasileira por coordenadas WGS84 do centróide",
                    available: !!(globalINPEData && globalINPEData.length),
                    accent: "#15803d",
                },
                {
                    id: "ops_hourly",
                    rank: 2,
                    name: "Open-Meteo horário (janelas de voo)",
                    subtitle: "Faixas 08:00–12:00 e 13:00–15:00 (timezone local)",
                    reliability:
                        "Alta — valores horários alinhados à janela operacional de voo",
                    available: !!globalWeatherAux.opsHourly,
                    accent: "#0891b2",
                },
                {
                    id: "open_meteo",
                    rank: 3,
                    name: "Open-Meteo (best_match, diário)",
                    subtitle: globalForecastData && globalForecastData.elevationM != null
                        ? "Elevação modelo ~" + Math.round(globalForecastData.elevationM) + " m"
                        : "GFS/HRRR/ICON — célula terrestre",
                    reliability: "Alta — modelo global com correção orográfica",
                    available: !!(globalForecastData && globalForecastData.dates),
                    accent: "#4338ca",
                },
                {
                    id: "ecmwf",
                    rank: 4,
                    name: "ECMWF IFS 0,25° (Open-Meteo)",
                    subtitle: "Modelo europeu independente · ~10 dias",
                    reliability: "Média-alta — referência internacional de precipitação/vento",
                    available: !!globalWeatherAux.ecmwf,
                    accent: "#6366f1",
                },
                {
                    id: "gfs",
                    rank: 5,
                    name: "GFS Seamless (Open-Meteo)",
                    subtitle: "NOAA/GFS — visão alternativa",
                    reliability: "Média — complemento para chuva e vento",
                    available: !!globalWeatherAux.gfsSeamless,
                    accent: "#7c3aed",
                },
                {
                    id: "metno",
                    rank: 6,
                    name: "MET Norway (yr.no)",
                    subtitle: "Locationforecast 2.0 compact",
                    reliability: "Média — reanálise horária agregada por dia",
                    available: !!globalWeatherAux.metNo,
                    accent: "#475569",
                },
            ];
        }

        function buildClimatePdfSourcesLegendHtml() {
            const catalog = getClimateSourcesCatalog();
            const meta =
                globalWeatherAux.fetchedAt
                    ? " · consulta " + globalWeatherAux.fetchedAt
                    : "";
            const loc =
                globalWeatherAux.cptec && globalWeatherAux.cptec.cidade
                    ? globalWeatherAux.cptec.cidade +
                      (globalWeatherAux.cptec.estado
                          ? " — " + globalWeatherAux.cptec.estado
                          : "")
                    : globalWeatherAux.locationLabel || "";
            const items = catalog
                .map(
                    (s) =>
                        `<tr style="background:${s.rank % 2 ? "#f8fafc" : "#fff"};">` +
                        `<td style="padding:5px 8px;border:1px solid #e2e8f0;text-align:center;font-weight:900;color:${s.accent};width:8%;">${s.rank}</td>` +
                        `<td style="padding:5px 8px;border:1px solid #e2e8f0;font-weight:800;color:#0f172a;width:28%;">${escapeHtmlPdf(s.name)}</td>` +
                        `<td style="padding:5px 8px;border:1px solid #e2e8f0;font-size:8px;color:#475569;line-height:1.35;">${escapeHtmlPdf(s.reliability)}</td>` +
                        `<td style="padding:5px 8px;border:1px solid #e2e8f0;text-align:center;font-size:8px;font-weight:800;width:12%;color:${s.available ? "#15803d" : "#94a3b8"};">${s.available ? "Disponível" : "Indisponível"}</td></tr>`
                )
                .join("");
            return (
                `<div class="pdf-chunk pdf-keep" style="margin-bottom:12px;page-break-inside:avoid;">` +
                `<div style="font-size:10px;font-weight:900;color:#312e81;text-transform:uppercase;letter-spacing:0.04em;border-bottom:2px solid #c7d2fe;padding-bottom:6px;margin-bottom:8px;">Fontes climáticas — ordem de confiabilidade</div>` +
                (loc
                    ? `<div style="font-size:8.5px;color:#475569;margin-bottom:6px;line-height:1.4;"><b>Local:</b> ${escapeHtmlPdf(loc)}${escapeHtmlPdf(meta)}</div>`
                    : "") +
                `<table class="pdf-data" style="width:100%;border-collapse:collapse;font-size:8.5px;">` +
                `<tr style="background:#eef2ff;"><th style="padding:5px 8px;border:1px solid #cbd5e1;">#</th><th style="padding:5px 8px;border:1px solid #cbd5e1;text-align:left;">Fonte</th><th style="padding:5px 8px;border:1px solid #cbd5e1;text-align:left;">Confiabilidade operacional</th><th style="padding:5px 8px;border:1px solid #cbd5e1;">Estado</th></tr>` +
                items +
                `</table>` +
                `<div style="font-size:8px;color:#64748b;margin-top:6px;line-height:1.4;">A <b>tabela principal</b> abaixo funde as fontes disponíveis de forma <b>conservadora</b> (máximo de chuva/vento/rajada; temperatura CPTEC quando existir). Cada fonte tem tabela própria nas secções seguintes.</div></div>`
            );
        }

        function buildClimatePdfFusedTableHtml(pdfOpts) {
            const dates = getMissionClimateDates(pdfOpts);
            const windLimitKmh = (activeProfile.maxWindMps || 12) * 3.6;
            if (!dates.length) {
                return `<p style="font-size:9px;color:#64748b;padding:8px;border:1px dashed #cbd5e1;border-radius:6px;">Sem dias no período para síntese climática.</p>`;
            }
            const body = dates
                .map((d, idx) => {
                    const fused = getFusedClimateForDay(d.dateStr);
                    const score = climateDayViabilityScore(
                        fused.rainProb,
                        fused.windKmh,
                        fused.gustKmh
                    );
                    const synth = climateSynthLabel(score, fused.gustKmh, windLimitKmh);
                    const tRange =
                        (fused.tMin != null ? Math.round(fused.tMin) : "—") +
                        " / " +
                        (fused.tMax != null ? Math.round(fused.tMax) : "—") +
                        "°";
                    return (
                        `<tr style="background:${idx % 2 ? "#fafafa" : "#fff"};">` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;font-weight:800;color:#3730a3;">${idx + 1}</td>` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;font-family:Consolas,monospace;font-size:8.5px;">${escapeHtmlPdf(d.dateStr)}</td>` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:8.5px;">${escapeHtmlPdf(d.dayLabel)}</td>` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;">${tRange}</td>` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;font-weight:700;">${fmtPdfPct(fused.rainProb)}</td>` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;">${fmtPdfWind(fused.windKmh)}</td>` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;font-weight:700;">${fmtPdfWind(fused.gustKmh)}</td>` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:7.5px;line-height:1.35;color:#0369a1;">${escapeHtmlPdf(fused.opsCell || "—")}</td>` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:7.5px;line-height:1.35;">${escapeHtmlPdf(fused.inpeTxt || "—")}</td>` +
                        `<td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;font-weight:900;font-size:8.5px;color:${synth.color};">${escapeHtmlPdf(synth.txt)}</td></tr>`
                    );
                })
                .join("");
            return (
                `<table class="pdf-data" style="width:100%;border-collapse:collapse;font-size:9px;table-layout:fixed;word-wrap:break-word;">` +
                `<tr style="background:#312e81;color:#fff;">` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">#</th>` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">Data</th>` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">Dia</th>` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">T min/max</th>` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">Chuva</th>` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">Vento</th>` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">Raj.</th>` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">Janela voo</th>` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">CPTEC</th>` +
                `<th style="padding:5px 6px;border:1px solid #4338ca;">Síntese</th></tr>` +
                body +
                `</table>`
            );
        }

        function buildClimatePdfSourceTableBody(source, pdfOpts) {
            const dates = getMissionClimateDates(pdfOpts);
            if (!source.available) {
                return `<tr><td colspan="8" style="padding:10px;border:1px solid #e2e8f0;color:#94a3b8;font-size:9px;text-align:center;">Fonte indisponível nesta exportação (sem ligação ou fora de cobertura).</td></tr>`;
            }
            if (!dates.length) {
                return `<tr><td colspan="8" style="padding:10px;border:1px solid #e2e8f0;color:#64748b;font-size:9px;">Sem dias no período.</td></tr>`;
            }

            if (source.id === "cptec") {
                return dates
                    .map((d, idx) => {
                        const row = findInpeRowForISODate(d.dateStr);
                        const cond = row
                            ? row.condicao_desc ||
                              INPE_CONDITIONS[row.condicao] ||
                              row.condicao
                            : "—";
                        return (
                            `<tr style="background:${idx % 2 ? "#f0fdf4" : "#fff"};">` +
                            `<td style="padding:5px 6px;border:1px solid #bbf7d0;text-align:center;font-weight:800;">${idx + 1}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #bbf7d0;font-family:Consolas,monospace;">${escapeHtmlPdf(d.dateStr)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #bbf7d0;">${escapeHtmlPdf(cond)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #bbf7d0;text-align:center;">${row && row.min != null ? row.min + "°" : "—"}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #bbf7d0;text-align:center;">${row && row.max != null ? row.max + "°" : "—"}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #bbf7d0;text-align:center;">${row && row.indice_uv != null && row.indice_uv > 0 ? row.indice_uv : "—"}</td></tr>`
                        );
                    })
                    .join("");
            }

            if (source.id === "ops_hourly") {
                return dates
                    .map((d, idx) => {
                        const ops =
                            globalWeatherAux.opsHourly &&
                            globalWeatherAux.opsHourly[d.dateStr];
                        const fmtS = (s) =>
                            s
                                ? fmtPdfPct(s.rainProb) +
                                  " · " +
                                  fmtPdfWind(s.windKmh) +
                                  " / " +
                                  fmtPdfWind(s.gustKmh)
                                : "—";
                        return (
                            `<tr style="background:${idx % 2 ? "#ecfeff" : "#fff"};">` +
                            `<td style="padding:5px 6px;border:1px solid #a5f3fc;text-align:center;font-weight:800;">${idx + 1}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #a5f3fc;font-family:Consolas,monospace;">${escapeHtmlPdf(d.dateStr)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #a5f3fc;font-size:8px;">${fmtS(ops && ops.morning)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #a5f3fc;font-size:8px;">${fmtS(ops && ops.afternoon)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #a5f3fc;text-align:center;font-weight:700;">${fmtPdfPct(ops && ops.flightWindowRainProb)}</td></tr>`
                        );
                    })
                    .join("");
            }

            if (source.id === "open_meteo") {
                const gfs = globalForecastData;
                return dates
                    .map((d, idx) => {
                        const i = findOpenMeteoDayIndex(gfs.dates, d.dateStr);
                        if (i === -1) {
                            return `<tr><td colspan="8" style="padding:5px;border:1px solid #e2e8f0;">${idx + 1}</td><td colspan="7" style="padding:5px;border:1px solid #e2e8f0;color:#94a3b8;">—</td></tr>`;
                        }
                        return (
                            `<tr style="background:${idx % 2 ? "#eef2ff" : "#fff"};">` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;font-weight:800;">${idx + 1}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;font-family:Consolas,monospace;">${escapeHtmlPdf(d.dateStr)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${gfs.minTemps && gfs.minTemps[i] != null ? Math.round(gfs.minTemps[i]) : "—"} / ${gfs.maxTemps[i] != null ? Math.round(gfs.maxTemps[i]) : "—"}°</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${fmtPdfPct(gfs.rainProbs[i])}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${gfs.precipSumMm && gfs.precipSumMm[i] != null ? Number(gfs.precipSumMm[i]).toFixed(1) + " mm" : "—"}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${gfs.cloudMean && gfs.cloudMean[i] != null ? Math.round(gfs.cloudMean[i]) + "%" : "—"}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${fmtPdfWind(gfs.winds[i])}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${fmtPdfWind(gfs.gusts[i])}</td></tr>`
                        );
                    })
                    .join("");
            }

            if (source.id === "ecmwf") {
                const ecm = globalWeatherAux.ecmwf;
                return dates
                    .map((d, idx) => {
                        const j = findOpenMeteoDayIndex(ecm.dates, d.dateStr);
                        if (j === -1) {
                            return `<tr><td colspan="7" style="padding:5px;border:1px solid #e2e8f0;color:#94a3b8;text-align:center;">${idx + 1} · ${escapeHtmlPdf(d.dateStr)} · —</td></tr>`;
                        }
                        return (
                            `<tr style="background:${idx % 2 ? "#eef2ff" : "#fff"};">` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;font-weight:800;">${idx + 1}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;font-family:Consolas,monospace;">${escapeHtmlPdf(d.dateStr)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${ecm.maxTemps && ecm.maxTemps[j] != null ? Math.round(ecm.maxTemps[j]) + "°" : "—"}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${fmtPdfPct(ecm.rainProbs[j])}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${ecm.precipSumMm && ecm.precipSumMm[j] != null ? Number(ecm.precipSumMm[j]).toFixed(1) + " mm" : "—"}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${fmtPdfWind(ecm.winds[j])}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #c7d2fe;text-align:center;">${fmtPdfWind(ecm.gusts[j])}</td></tr>`
                        );
                    })
                    .join("");
            }

            if (source.id === "gfs") {
                const gfsS = globalWeatherAux.gfsSeamless;
                return dates
                    .map((d, idx) => {
                        const j = findOpenMeteoDayIndex(gfsS.dates, d.dateStr);
                        if (j === -1) {
                            return `<tr><td colspan="6" style="padding:5px;border:1px solid #e2e8f0;color:#94a3b8;">${idx + 1} · —</td></tr>`;
                        }
                        return (
                            `<tr style="background:${idx % 2 ? "#f5f3ff" : "#fff"};">` +
                            `<td style="padding:5px 6px;border:1px solid #ddd6fe;text-align:center;font-weight:800;">${idx + 1}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #ddd6fe;font-family:Consolas,monospace;">${escapeHtmlPdf(d.dateStr)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #ddd6fe;text-align:center;">${fmtPdfPct(gfsS.rainProbs[j])}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #ddd6fe;text-align:center;">${fmtPdfWind(gfsS.winds[j])}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #ddd6fe;text-align:center;">${fmtPdfWind(gfsS.gusts[j])}</td></tr>`
                        );
                    })
                    .join("");
            }

            if (source.id === "metno") {
                const mn = globalWeatherAux.metNo;
                return dates
                    .map((d, idx) => {
                        const m = mn && mn[d.dateStr];
                        if (!m) {
                            return `<tr><td colspan="6" style="padding:5px;border:1px solid #e2e8f0;color:#94a3b8;">${idx + 1} · ${escapeHtmlPdf(d.dateStr)} · —</td></tr>`;
                        }
                        return (
                            `<tr style="background:${idx % 2 ? "#f8fafc" : "#fff"};">` +
                            `<td style="padding:5px 6px;border:1px solid #e2e8f0;text-align:center;font-weight:800;">${idx + 1}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #e2e8f0;font-family:Consolas,monospace;">${escapeHtmlPdf(d.dateStr)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #e2e8f0;text-align:center;">${m.tMax != null ? Math.round(m.tMax) + "°" : "—"}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #e2e8f0;text-align:center;">${m.precipSumMm != null ? m.precipSumMm.toFixed(1) + " mm" : "—"}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #e2e8f0;text-align:center;">${fmtPdfWind(m.windMaxKmh)}</td>` +
                            `<td style="padding:5px 6px;border:1px solid #e2e8f0;text-align:center;">${fmtPdfWind(m.gustMaxKmh)}</td></tr>`
                        );
                    })
                    .join("");
            }
            return "";
        }

        function buildClimatePdfSourceTableHeaders(source) {
            if (source.id === "cptec") {
                return `<tr style="background:${source.accent};color:#fff;"><th style="padding:5px 6px;border:1px solid #86efac;">#</th><th style="padding:5px 6px;border:1px solid #86efac;">Data</th><th style="padding:5px 6px;border:1px solid #86efac;">Condição</th><th style="padding:5px 6px;border:1px solid #86efac;">T mín</th><th style="padding:5px 6px;border:1px solid #86efac;">T máx</th><th style="padding:5px 6px;border:1px solid #86efac;">IUV</th></tr>`;
            }
            if (source.id === "ops_hourly") {
                return `<tr style="background:${source.accent};color:#fff;"><th style="padding:5px 6px;border:1px solid #67e8f9;">#</th><th style="padding:5px 6px;border:1px solid #67e8f9;">Data</th><th style="padding:5px 6px;border:1px solid #67e8f9;">08–12h (chuva·vento/raj)</th><th style="padding:5px 6px;border:1px solid #67e8f9;">13–15h</th><th style="padding:5px 6px;border:1px solid #67e8f9;">Máx. janela</th></tr>`;
            }
            if (source.id === "open_meteo") {
                return `<tr style="background:${source.accent};color:#fff;"><th style="padding:5px 6px;border:1px solid #a5b4fc;">#</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">Data</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">T min/max</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">Chuva %</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">mm</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">Nuv. %</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">Vento</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">Raj.</th></tr>`;
            }
            if (source.id === "ecmwf") {
                return `<tr style="background:${source.accent};color:#fff;"><th style="padding:5px 6px;border:1px solid #a5b4fc;">#</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">Data</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">T máx</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">Chuva %</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">mm</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">Vento</th><th style="padding:5px 6px;border:1px solid #a5b4fc;">Raj.</th></tr>`;
            }
            if (source.id === "gfs") {
                return `<tr style="background:${source.accent};color:#fff;"><th style="padding:5px 6px;border:1px solid #c4b5fd;">#</th><th style="padding:5px 6px;border:1px solid #c4b5fd;">Data</th><th style="padding:5px 6px;border:1px solid #c4b5fd;">Chuva %</th><th style="padding:5px 6px;border:1px solid #c4b5fd;">Vento</th><th style="padding:5px 6px;border:1px solid #c4b5fd;">Raj.</th></tr>`;
            }
            if (source.id === "metno") {
                return `<tr style="background:${source.accent};color:#fff;"><th style="padding:5px 6px;border:1px solid #cbd5e1;">#</th><th style="padding:5px 6px;border:1px solid #cbd5e1;">Data</th><th style="padding:5px 6px;border:1px solid #cbd5e1;">T máx</th><th style="padding:5px 6px;border:1px solid #cbd5e1;">Precip. mm</th><th style="padding:5px 6px;border:1px solid #cbd5e1;">Vento</th><th style="padding:5px 6px;border:1px solid #cbd5e1;">Raj.</th></tr>`;
            }
            return "";
        }

        function buildClimatePdfPerSourceTablesHtml(pdfOpts) {
            const catalog = getClimateSourcesCatalog();
            return catalog
                .map(
                    (source) =>
                        `<div class="pdf-chunk pdf-keep" style="margin-top:14px;page-break-inside:avoid;">` +
                        `<div style="font-size:10px;font-weight:900;color:${source.accent};text-transform:uppercase;letter-spacing:0.04em;border-bottom:2px solid ${source.accent}33;padding-bottom:5px;margin-bottom:4px;">` +
                        `Fonte ${source.rank} — ${escapeHtmlPdf(source.name)}` +
                        `</div>` +
                        `<div style="font-size:8px;color:#64748b;margin-bottom:6px;line-height:1.35;">${escapeHtmlPdf(source.reliability)}${source.subtitle ? " · " + escapeHtmlPdf(source.subtitle) : ""}</div>` +
                        `<table class="pdf-data" style="width:100%;border-collapse:collapse;font-size:8.5px;">` +
                        buildClimatePdfSourceTableHeaders(source) +
                        buildClimatePdfSourceTableBody(source, pdfOpts) +
                        `</table></div>`
                )
                .join("");
        }

        function buildClimatePdfFullSectionHtml(pdfOpts, opts) {
            opts = opts || {};
            const compact = !!opts.compact;
            const legend = buildClimatePdfSourcesLegendHtml();
            const fusedTitle = compact
                ? "Síntese climática (fusão das fontes)"
                : "Tabela principal — síntese operacional (fusão conservadora das fontes)";
            const fused = buildClimatePdfFusedTableHtml(pdfOpts);
            const perSource = compact
                ? ""
                : `<div class="pdf-chunk pdf-pb-before" style="margin-top:4px;page-break-before:always;break-before:page;">` +
                  `<div style="font-size:11px;font-weight:900;color:#312e81;text-transform:uppercase;letter-spacing:0.04em;border-bottom:2px solid #c7d2fe;padding-bottom:8px;margin-bottom:10px;">Detalhe por fonte meteorológica</div>` +
                  `<div style="font-size:8.5px;color:#475569;margin-bottom:10px;line-height:1.45;">Cada bloco abaixo apresenta apenas os dados da respetiva fonte, na ordem de confiabilidade. Compare com a tabela principal para entender divergências.</div>` +
                  `</div>` +
                  buildClimatePdfPerSourceTablesHtml(pdfOpts);
            return (
                legend +
                `<div class="pdf-chunk pdf-keep" style="margin-top:12px;margin-bottom:12px;page-break-inside:avoid;">` +
                `<div style="font-size:10px;font-weight:900;color:#312e81;text-transform:uppercase;letter-spacing:0.04em;border-bottom:2px solid #312e81;padding-bottom:6px;margin-bottom:8px;">${fusedTitle}</div>` +
                fused +
                `<div style="font-size:8px;color:#64748b;margin-top:8px;line-height:1.4;">` +
                `Chuva, vento e rajada da síntese = máximo entre CPTEC (condição), janelas horárias 08–12h/13–15h e modelos globais. Score calibrado para ${escapeHtmlPdf(String(activeProfile.name || "UAV").split("(")[0].trim())}: vento conforto ~${getAircraftClimateLimits().windSoftKmh} km/h, limite ${getAircraftClimateLimits().windMaxKmh} km/h, rajada ${getAircraftClimateLimits().gustMaxKmh} km/h.` +
                `</div></div>` +
                perSource
            );
        }

        /** HTML A4 — relatório meteorológico do planeamento (sem mapa / execução). */
        async function buildClimateOnlyPdfHtmlString(exportOpts) {
            exportOpts = exportOpts || {};
            const pdfGeradoEm = new Date().toLocaleString("pt-PT");
            const pdfLocalLinha = stats.pdfMunicipio
                ? `${stats.pdfMunicipio}${stats.pdfUf ? " — " + stats.pdfUf : ""}`
                : "Local do centróide";
            const safePdfLocal = escapeHtmlPdf(pdfLocalLinha);
            const safeFilename = escapeHtmlPdf(stats.filename);
            const safeSchedule = escapeHtmlPdf(
                exportOpts.scheduleTextCompact ||
                    exportOpts.scheduleText ||
                    stats.scheduleText ||
                    "—"
            );
            const safeSectionSeq = exportOpts.sectionSeqLabel
                ? escapeHtmlPdf(String(exportOpts.sectionSeqLabel))
                : "";
            const flightStartPdf =
                exportOpts.scheduleStartIso ||
                document.getElementById("flight-start-date")?.value ||
                "—";
            const pdfDaysLimit =
                exportOpts.daysNeeded != null ? exportOpts.daysNeeded : null;
            const safeEstDays = escapeHtmlPdf(
                pdfDaysLimit != null
                    ? String(pdfDaysLimit)
                    : document.getElementById("est-days")?.innerText || "—"
            );
            const safeWxSource = escapeHtmlPdf(stats.wxSourceLine || "");
            const safeWxStatusLabel = escapeHtmlPdf(stats.wxStatusLabel || "");
            const safeDrone = escapeHtmlPdf(
                document.getElementById("drone-profile")?.options[
                    document.getElementById("drone-profile")?.selectedIndex
                ]?.text || activeProfile.name
            );
            const pdfWxOpts = {
                scheduleStartIso: exportOpts.scheduleStartIso || null,
                daysNeeded: pdfDaysLimit,
            };
            const wxDailyRows = buildMissionWeatherRowsForPdf(pdfWxOpts);
            const wxClimateSectionHtml = buildClimatePdfFullSectionHtml(pdfWxOpts, {
                compact: false,
            });
            const wxDailyCardsHtml = buildMissionWeatherDayCardsHtml(wxDailyRows);
            const flightWindowPdfHtml = buildFlightWindowPdfHtml(
                exportOpts.flightWindowRows || [],
                exportOpts.campaignRangeText || ""
            );
            const wxInpeRow = stats.wxInpeCondition
                ? `<tr><td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;width:38%;">Síntese CPTEC/INPE</td><td style="padding:8px 10px;border:1px solid #cbd5e1;word-break:break-word;font-size:10px;">${escapeHtmlPdf(stats.wxInpeCondition)}</td></tr>`
                : "";
            const cenLatStr =
                stats.centroidLat != null ? stats.centroidLat.toFixed(6) : "—";
            const cenLngStr =
                stats.centroidLng != null ? stats.centroidLng.toFixed(6) : "—";
            const pdfLogoData = await resolveAeroPlanLogoSrcForPdf();
            const pdfHeaderBrandHtml = pdfLogoData
                ? `<img src="${pdfLogoData}" alt="AeroPlan" style="height:44px;width:auto;max-width:260px;object-fit:contain;display:block;" /><div style="font-size:8px;font-weight:700;color:#0f172a;margin-top:6px;letter-spacing:0.05em;">TECNOLOGIA EM GEOPROCESSAMENTO</div>`
                : `<div style="font-size:24px;font-weight:900;color:#1e3a8a;margin:0;line-height:1.05;">AERO<span style="color:#22C55E;">Plan</span></div><div style="font-size:8px;font-weight:700;color:#0f172a;margin-top:4px;letter-spacing:0.05em;">TECNOLOGIA EM GEOPROCESSAMENTO</div>`;
            const bairroPdfMode = !!(exportOpts.titleBairro || exportOpts.bairroPdfMode);

            return `
                    <div class="pdf-root" style="box-sizing:border-box;width:100%;max-width:700px;margin:0 auto;padding:12px 14px 16px;background:#ffffff;color:#0f172a;font-family:'Segoe UI',system-ui,-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif;font-size:10.5px;line-height:1.5;-webkit-font-smoothing:antialiased;print-color-adjust:exact;-webkit-print-color-adjust:exact;">
                        <style type="text/css">
                            .pdf-root .pdf-pb-before { page-break-before: always; break-before: page; }
                            .pdf-root .pdf-chunk { page-break-inside: avoid; break-inside: avoid; }
                            .pdf-root .pdf-keep { page-break-inside: avoid; break-inside: avoid; }
                            .pdf-root .pdf-clima-day-card { page-break-inside: avoid; break-inside: avoid; }
                            .pdf-root table.pdf-data > tbody > tr { page-break-inside: avoid; break-inside: avoid; }
                            .pdf-root table.pdf-data { font-size: 10px; }
                            .pdf-root th { font-size: 9px; }
                        </style>
                        <div class="pdf-chunk">
                            <div style="font-size:9px;color:#475569;margin-bottom:10px;padding:10px 12px;background:#eff6ff;border-radius:8px;border:1px solid #bfdbfe;line-height:1.45;"><b>Relatório climático</b> — previsão multi-fonte para o período de campanha do planeamento actual (sem mapa nem malha de voo). Formato <b>A4 retrato</b>.</div>
                            <table style="width:100%;border-collapse:collapse;border-bottom:3px solid #38bdf8;margin-bottom:12px;">
                                <tr>
                                    <td style="vertical-align:bottom;padding:4px 0 10px;width:52%;">${pdfHeaderBrandHtml}</td>
                                    <td style="text-align:right;vertical-align:bottom;padding:4px 0 10px;width:48%;">
                                        <div style="font-size:10px;font-weight:800;color:#0369a1;letter-spacing:0.5px;text-transform:uppercase;">Cronograma</div>
                                        <div style="font-size:14px;color:#d97706;font-weight:800;margin-top:4px;line-height:1.2;word-break:break-word;">${safeSchedule}</div>
                                    </td>
                                </tr>
                            </table>
                            <div style="font-size:17px;color:#0f172a;font-weight:900;text-transform:uppercase;letter-spacing:0.03em;margin-bottom:6px;">Análise climática — planeamento${safeSectionSeq ? ` <span style="color:#7c3aed;font-size:12px;">· Bairro ${safeSectionSeq}</span>` : ""}</div>
                            <div style="color:#475569;font-size:10.5px;font-weight:600;margin-bottom:4px;">${safePdfLocal} · Gerado em ${pdfGeradoEm}</div>
                            <div style="color:#64748b;font-size:10px;font-weight:600;margin-bottom:8px;">Polígono: <span style="color:#db2777;">${safeFilename}</span> · Início previsto: ${escapeHtmlPdf(flightStartPdf)}</div>
                            <div style="font-size:10px;color:#334155;margin-bottom:4px;">Centróide WGS84: <span style="font-family:Consolas,monospace;">${cenLatStr}° · ${cenLngStr}°</span></div>
                            <div style="font-size:10px;color:#334155;margin-bottom:4px;">Equipamento: ${safeDrone} · Dias de campanha: ${safeEstDays}</div>
                        </div>
                        <div class="pdf-chunk pdf-keep" style="margin-bottom:12px;">
                            <div style="font-size:11px;font-weight:900;color:#312e81;text-transform:uppercase;border-bottom:2px solid #c7d2fe;padding-bottom:6px;margin-bottom:8px;">Resumo do período</div>
                            <table class="pdf-data" style="width:100%;border-collapse:collapse;">
                                <tr style="background:#eef2ff;">
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;width:38%;">Fontes</td>
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;font-size:10px;">${safeWxSource || "Open-Meteo / CPTEC / modelos globais"}</td>
                                </tr>
                                <tr>
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;">Viabilidade</td>
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:900;color:${stats.wxStatusColor};">${safeWxStatusLabel} (Score ${stats.wxScore}/100)</td>
                                </tr>
                                <tr style="background:#f8fafc;">
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;">Prob. máx. chuva</td>
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;">${stats.wxMaxRain}%</td>
                                </tr>
                                <tr>
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;">Temperatura média</td>
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;">${stats.wxAvgTemp} °C</td>
                                </tr>
                                <tr style="background:#f8fafc;">
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;">Vento máx.</td>
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;">${stats.wxMaxWind} km/h</td>
                                </tr>
                                <tr>
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;">Rajadas máx.</td>
                                    <td style="padding:8px 10px;border:1px solid #cbd5e1;font-weight:800;color:${stats.wxMaxGust > 35 ? "#ef4444" : "#1e293b"};">${stats.wxMaxGust} km/h</td>
                                </tr>
                                ${wxInpeRow}
                            </table>
                        </div>
                        ${bairroPdfMode && flightWindowPdfHtml ? `<div class="pdf-chunk"><div style="font-size:11px;color:#b45309;text-transform:uppercase;font-weight:900;border-bottom:2px solid #fde68a;padding-bottom:6px;margin-bottom:8px;">Janelas de voo sugeridas (este bairro)</div>${flightWindowPdfHtml}</div>` : ""}
                        ${wxClimateSectionHtml}
                        <div class="pdf-chunk pdf-pb-before" style="margin-top:8px;margin-bottom:8px;page-break-before:always;break-before:page;">
                            <div style="font-size:12px;font-weight:900;color:#312e81;text-transform:uppercase;letter-spacing:0.04em;border-bottom:2px solid #c7d2fe;padding-bottom:8px;margin-bottom:8px;">Detalhe dia a dia (${safeEstDays} dia(s))</div>
                            <div style="font-size:9.5px;color:#475569;line-height:1.45;margin-bottom:10px;">Cartões alinhados ao calendário de campanha — mesmos valores da tabela de síntese e do painel «Análise climática».</div>
                        </div>
                        ${wxDailyCardsHtml || '<div class="pdf-chunk"><p style="font-size:10px;color:#64748b;padding:10px;border:1px dashed #cbd5e1;border-radius:6px;">Sem dias no período. Confirme a data de início e o número de dias estimados.</p></div>'}
                        <div class="pdf-chunk pdf-keep" style="text-align:center;font-size:9px;color:#94a3b8;border-top:1px solid #e2e8f0;padding-top:10px;margin-top:12px;line-height:1.45;">
                            <div style="font-weight:800;text-transform:uppercase;letter-spacing:0.04em;color:#475569;">AeroPlan · Relatório climático · A4 retrato</div>
                            <div>Processamento: ${pdfGeradoEm} · Área: ${stats.areaKm2.toFixed(2)} km²</div>
                        </div>
                    </div>`;
        }

        function buildMissionWeatherRowsForPdf(pdfOpts) {
            pdfOpts = pdfOpts || {};
            const rows = [];
            getMissionClimateDates(pdfOpts).forEach((d) => {
                const fused = getFusedClimateForDay(d.dateStr);
                rows.push({
                    dayLabel: d.dayLabel,
                    dateStr: d.dateStr,
                    t: fused.tMax,
                    tMin: fused.tMin,
                    r: fused.rainProb,
                    w: fused.windKmh,
                    g: fused.gustKmh,
                    inpe: fused.inpeTxt,
                    opsCell: fused.opsCell,
                    score: climateDayViabilityScore(
                        fused.rainProb,
                        fused.windKmh,
                        fused.gustKmh
                    ),
                });
            });
            return rows;
        }

        function buildMissionWeatherTableHtml(rows) {
            if (!rows.length) {
                return `<tr><td colspan="8" style="padding:10px;border:1px solid #cbd5e1;color:#475569;font-size:10px;line-height:1.45;">Sem linhas de previsão: aguarde a atualização meteorológica ou verifique a ligação à rede antes de exportar.</td></tr>`;
            }
            return rows
                .map((row, idx) => {
                    const tStr =
                        row.t != null && row.t !== "" && !Number.isNaN(Number(row.t))
                            ? `${Number(row.t).toFixed(1)} °C`
                            : "—";
                    const rStr = row.r != null && row.r !== "" ? `${row.r}%` : "—";
                    const wStr = row.w != null && row.w !== "" ? `${Math.round(Number(row.w))} km/h` : "—";
                    const gStr = row.g != null && row.g !== "" ? `${Math.round(Number(row.g))} km/h` : "—";
                    return `<tr>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:9px;font-weight:800;color:#3730a3;text-align:center;">${idx + 1}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:9px;font-family:Consolas,monospace;">${escapeHtmlPdf(row.dateStr)}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:9px;">${escapeHtmlPdf(row.dayLabel)}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:9px;text-align:center;">${tStr}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:9px;text-align:center;">${rStr}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:9px;text-align:center;">${wStr}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:9px;text-align:center;">${gStr}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;font-size:8.5px;line-height:1.35;">${escapeHtmlPdf(String(row.inpe))}</td>
                    </tr>`;
                })
                .join("");
        }

        function buildMissionWeatherTableCompactHtml(rows) {
            if (!rows.length) {
                return `<tr><td colspan="6" style="padding:8px;border:1px solid #cbd5e1;color:#475569;font-size:9px;">Sem previsão para os dias deste bairro.</td></tr>`;
            }
            return rows
                .map((row, idx) => {
                    const tStr =
                        row.t != null && row.t !== "" && !Number.isNaN(Number(row.t))
                            ? `${Number(row.t).toFixed(1)} °C`
                            : "—";
                    const rStr = row.r != null && row.r !== "" ? `${row.r}%` : "—";
                    const wStr = row.w != null && row.w !== "" ? `${Math.round(Number(row.w))} km/h` : "—";
                    const gStr = row.g != null && row.g !== "" ? `${Math.round(Number(row.g))} km/h` : "—";
                    return `<tr>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;font-weight:800;">${idx + 1}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;font-family:Consolas,monospace;">${escapeHtmlPdf(row.dateStr)}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;">${tStr}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;">${rStr}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;">${wStr}</td>
                        <td style="padding:5px 6px;border:1px solid #cbd5e1;text-align:center;">${gStr}</td>
                    </tr>`;
                })
                .join("");
        }

        function buildMissionWeatherDayCardsHtml(rows) {
            if (!rows.length) return "";
            const windLimitKmh = (activeProfile.maxWindMps || 12) * 3.6;
            return rows
                .map((row, idx) => {
                    const tStr = fmtPdfTemp(row.t);
                    const tMinStr =
                        row.tMin != null ? Math.round(row.tMin) + "°" : "—";
                    const rStr = fmtPdfPct(row.r);
                    const wStr = fmtPdfWind(row.w);
                    const gStr = fmtPdfWind(row.g);
                    const synth = climateSynthLabel(row.score, row.g, windLimitKmh);
                    return `<div class="pdf-chunk pdf-clima-day-card pdf-keep" style="page-break-inside:avoid;break-inside:avoid;margin:0 0 10px 0;padding:12px 14px;border:1px solid #a5b4fc;border-radius:8px;background:#f8fafc;border-left:5px solid #4338ca;">
                        <div style="font-size:11px;font-weight:900;color:#312e81;text-transform:uppercase;letter-spacing:0.03em;">Dia ${idx + 1} de ${rows.length} — ${escapeHtmlPdf(row.dayLabel)} · <span style="color:${synth.color};">${escapeHtmlPdf(synth.txt)}</span></div>
                        <div style="font-size:9px;color:#475569;margin-top:3px;font-family:Consolas,'Courier New',monospace;">${escapeHtmlPdf(row.dateStr)}</div>
                        <table style="width:100%;margin-top:10px;border-collapse:collapse;font-size:10px;">
                            <tr><td style="padding:6px 8px;border:1px solid #e2e8f0;width:34%;font-weight:700;background:#eef2ff;">T. min / máx.</td><td style="padding:6px 8px;border:1px solid #e2e8f0;">${tMinStr} / ${tStr}</td></tr>
                            <tr><td style="padding:6px 8px;border:1px solid #e2e8f0;font-weight:700;background:#fafafa;">Prob. chuva (síntese)</td><td style="padding:6px 8px;border:1px solid #e2e8f0;">${rStr}</td></tr>
                            <tr><td style="padding:6px 8px;border:1px solid #e2e8f0;font-weight:700;background:#eef2ff;">Vento / rajada</td><td style="padding:6px 8px;border:1px solid #e2e8f0;">${wStr} · ${gStr}</td></tr>
                            <tr><td style="padding:6px 8px;border:1px solid #e2e8f0;font-weight:700;background:#fafafa;">Janela 08–12 / 13–15</td><td style="padding:6px 8px;border:1px solid #e2e8f0;font-size:9px;line-height:1.35;">${escapeHtmlPdf(String(row.opsCell || "—"))}</td></tr>
                            <tr><td style="padding:6px 8px;border:1px solid #e2e8f0;font-weight:700;background:#eef2ff;">CPTEC / INPE</td><td style="padding:6px 8px;border:1px solid #e2e8f0;line-height:1.4;">${escapeHtmlPdf(String(row.inpe))}</td></tr>
                        </table>
                    </div>`;
                })
                .join("");
        }

        // --- SISTEMA DJI FLYSAFE GEOZONE COM TOLERÂNCIA A FALHAS ---
        async function fetchAirspaceData(aoiFeatureCollection) {
            airspaceLayerGroup.clearLayers();
            coneOverlapLayerGroup.clearLayers();
            window.airportConePolys = [];
            stats.airspaceRisk = 'low';
            stats.nearestAirportDist = null;
            stats.nearestAirportName = '';
            stats.nearestAirportLat = null;
            stats.nearestAirportLon = null;
            window.conflictingGeoZones = []; 
            
            updateFlySafeUI('A verificar...', 'A contactar rede satélite para mapear infraestruturas oficiais...', 'text-slate-400');

            try {
                const bbox = turf.bbox(aoiFeatureCollection);
                const centroid = turf.centroid(aoiFeatureCollection);
                
                const margin = 0.25; 
                const bboxStr = `${bbox[1]-margin},${bbox[0]-margin},${bbox[3]+margin},${bbox[2]+margin}`;
                
                const overpassQuery = `[out:json][timeout:15];
                (
                  nwr["aeroway"~"aerodrome|heliport|runway"](${bboxStr});
                  nwr["military"="airfield"](${bboxStr});
                );
                out geom;`;

                const endpoints = [
                    'https://overpass-api.de/api/interpreter',
                    'https://overpass.openstreetmap.fr/api/interpreter',
                    'https://lz4.overpass-api.de/api/interpreter'
                ];

                let data = null;
                let success = false;

                for (const url of endpoints) {
                    try {
                        const response = await fetch(`${url}?data=${encodeURIComponent(overpassQuery)}`, { method: 'GET', headers: { 'Accept': 'application/json' } });
                        if (response.ok) { data = await response.json(); success = true; break; }
                    } catch (e) { console.warn(`Falha no servidor FlySafe ${url}`); }
                }

                if (!success || !data) throw new Error("Rede de satélites e topografia Overpass temporariamente inacessível.");
                
                let minDistance = Infinity;
                let nearestName = "Instalação Aeronáutica";
                let nearestRefLon = null;
                let nearestRefLat = null;

                let dangerPolys = [], authPolys = [], altPolys = [], enhWarnPolys = [], warnPolys = [];

                const runways = data.elements.filter(e => e.tags && e.tags.aeroway === 'runway');
                const aerodromes = data.elements.filter(e => {
                    if (!e.tags) return false;
                    const isAero = e.tags.aeroway === 'aerodrome' || e.tags.aeroway === 'heliport' || e.tags.military === 'airfield';
                    if (!isAero) return false;
                    
                    const hasCode = !!(e.tags.icao || e.tags.iata);
                    const isPrivate = e.tags.access === 'private' || e.tags.aerodrome === 'private';
                    const isInformal = e.tags.surface === 'grass' || e.tags.surface === 'dirt' || e.tags.surface === 'sand' || e.tags.surface === 'earth';
                    
                    if (e.tags.aeroway === 'aerodrome' && !hasCode && (isPrivate || isInformal)) return false; 
                    return true;
                });

                runways.forEach(rw => {
                    try {
                        let coords = [];
                        if (rw.type === 'way' && rw.geometry) coords = rw.geometry.map(g => [g.lon, g.lat]);
                        else if (rw.type === 'relation' && rw.members) rw.members.forEach(m => { if(m.geometry) m.geometry.forEach(g => coords.push([g.lon, g.lat])); });
                        
                        if (coords.length < 2) return;

                        let p1 = null, p2 = null, maxDist = 0;
                        for(let i=0; i<coords.length; i++) {
                            for(let j=i+1; j<coords.length; j++) {
                                let d = turf.distance(turf.point(coords[i]), turf.point(coords[j]), {units: 'kilometers'});
                                if(d > maxDist) { maxDist = d; p1 = turf.point(coords[i]); p2 = turf.point(coords[j]); }
                            }
                        }
                        
                        if (maxDist < 0.4) return; 

                        const rwMid = turf.midpoint(p1, p2);
                        const distCenter = turf.distance(centroid, rwMid, {units: 'kilometers'});
                        if (distCenter < minDistance) {
                            minDistance = distCenter;
                            nearestName = rw.tags.name || rw.tags.ref || "Pista (OpenStreetMap)";
                            nearestRefLon = rwMid.geometry.coordinates[0];
                            nearestRefLat = rwMid.geometry.coordinates[1];
                        }

                        const bearing = turf.bearing(p1, p2);
                        const bearingRev = bearing - 180; 

                        const p1_ext = turf.destination(p1, 3, bearingRev, {units: 'kilometers'});
                        const p2_ext = turf.destination(p2, 3, bearing, {units: 'kilometers'});

                        const box_c1 = getLonLat(turf.destination(p1_ext, 1.2, bearing - 90, {units: 'kilometers'}));
                        const box_c2 = getLonLat(turf.destination(p1_ext, 1.2, bearing + 90, {units: 'kilometers'}));
                        const box_c3 = getLonLat(turf.destination(p2_ext, 1.2, bearing + 90, {units: 'kilometers'}));
                        const box_c4 = getLonLat(turf.destination(p2_ext, 1.2, bearing - 90, {units: 'kilometers'}));
                        const centralBox = turf.polygon([[box_c1, box_c2, box_c3, box_c4, box_c1]]);

                        const tan8_5 = Math.tan(8.5 * Math.PI / 180); 
                        
                        const p1_cone1_center = turf.destination(p1_ext, 3.6, bearingRev, {units: 'kilometers'});
                        const width_c1 = 1.2 + (3.6 * tan8_5);
                        const cone1_p1_esq = getLonLat(turf.destination(p1_cone1_center, width_c1, bearing - 90, {units: 'kilometers'}));
                        const cone1_p1_dir = getLonLat(turf.destination(p1_cone1_center, width_c1, bearing + 90, {units: 'kilometers'}));
                        const cone1_p1 = turf.polygon([[box_c1, cone1_p1_esq, cone1_p1_dir, box_c2, box_c1]]);

                        const p2_cone1_center = turf.destination(p2_ext, 3.6, bearing, {units: 'kilometers'});
                        const cone1_p2_esq = getLonLat(turf.destination(p2_cone1_center, width_c1, bearing - 90, {units: 'kilometers'}));
                        const cone1_p2_dir = getLonLat(turf.destination(p2_cone1_center, width_c1, bearing + 90, {units: 'kilometers'}));
                        const cone1_p2 = turf.polygon([[box_c4, cone1_p2_esq, cone1_p2_dir, box_c3, box_c4]]);

                        const p1_cone2_center = turf.destination(p1_cone1_center, 8.4, bearingRev, {units: 'kilometers'});
                        const width_c2 = width_c1 + (8.4 * tan8_5);
                        const cone2_p1_esq = getLonLat(turf.destination(p1_cone2_center, width_c2, bearing - 90, {units: 'kilometers'}));
                        const cone2_p1_dir = getLonLat(turf.destination(p1_cone2_center, width_c2, bearing + 90, {units: 'kilometers'}));
                        const cone2_p1 = turf.polygon([[cone1_p1_esq, cone2_p1_esq, cone2_p1_dir, cone1_p1_dir, cone1_p1_esq]]);

                        const p2_cone2_center = turf.destination(p2_cone1_center, 8.4, bearing, {units: 'kilometers'});
                        const cone2_p2_esq = getLonLat(turf.destination(p2_cone2_center, width_c2, bearing - 90, {units: 'kilometers'}));
                        const cone2_p2_dir = getLonLat(turf.destination(p2_cone2_center, width_c2, bearing + 90, {units: 'kilometers'}));
                        const cone2_p2 = turf.polygon([[cone1_p2_esq, cone2_p2_esq, cone2_p2_dir, cone1_p2_dir, cone1_p2_esq]]);

                        const runwayLine = turf.lineString([p1.geometry.coordinates, p2.geometry.coordinates]);
                        let buffer4km, buffer6km;
                        try {
                            buffer4km = turf.buffer(runwayLine, 4, {units: 'kilometers', steps: 16});
                            buffer6km = turf.buffer(runwayLine, 6, {units: 'kilometers', steps: 16});
                        } catch(bufE) {
                            buffer4km = turf.circle(turf.midpoint(p1, p2), 4, {units: 'kilometers'});
                            buffer6km = turf.circle(turf.midpoint(p1, p2), 6, {units: 'kilometers'});
                        }

                        window.airportConePolys.push(turf.clone(cone1_p1), turf.clone(cone1_p2));
                        if (maxDist >= 1.0) {
                            window.airportConePolys.push(turf.clone(cone2_p1), turf.clone(cone2_p2));
                        }

                        if (maxDist >= 1.8) {
                            dangerPolys.push(centralBox); authPolys.push(buffer4km); enhWarnPolys.push(buffer6km); altPolys.push(cone1_p1, cone1_p2, cone2_p1, cone2_p2);
                            L.geoJSON(buffer6km, { pane: 'pane_airspace', color: '#f97316', fillColor: '#f97316', fillOpacity: 0.1, weight: 1, dashArray: '4,4' }).addTo(airspaceLayerGroup);
                            L.geoJSON(buffer4km, { pane: 'pane_airspace', color: '#3b82f6', fillColor: '#3b82f6', fillOpacity: 0.15, weight: 1.5 }).addTo(airspaceLayerGroup);
                            L.geoJSON([cone2_p1, cone2_p2], { pane: 'pane_airspace', color: '#94a3b8', fillColor: '#94a3b8', fillOpacity: 0.25, weight: 1 }).addTo(airspaceLayerGroup);
                            L.geoJSON([cone1_p1, cone1_p2], { pane: 'pane_airspace', color: '#94a3b8', fillColor: '#94a3b8', fillOpacity: 0.40, weight: 1 }).addTo(airspaceLayerGroup);
                            L.geoJSON(centralBox, { pane: 'pane_airspace', color: '#ef4444', fillColor: '#ef4444', fillOpacity: 0.30, weight: 2 }).addTo(airspaceLayerGroup);
                        } 
                        else if (maxDist >= 1.0) {
                            authPolys.push(centralBox); enhWarnPolys.push(buffer4km); warnPolys.push(buffer6km, cone1_p1, cone1_p2, cone2_p1, cone2_p2);
                            L.geoJSON(buffer6km, { pane: 'pane_airspace', color: '#fde047', fillColor: '#fde047', fillOpacity: 0.15, weight: 1, dashArray: '4,4' }).addTo(airspaceLayerGroup);
                            L.geoJSON(buffer4km, { pane: 'pane_airspace', color: '#f97316', fillColor: '#f97316', fillOpacity: 0.15, weight: 1.5 }).addTo(airspaceLayerGroup);
                            L.geoJSON([cone2_p1, cone2_p2], { pane: 'pane_airspace', color: '#fde047', fillColor: '#fde047', fillOpacity: 0.25, weight: 1 }).addTo(airspaceLayerGroup);
                            L.geoJSON([cone1_p1, cone1_p2], { pane: 'pane_airspace', color: '#fde047', fillColor: '#fde047', fillOpacity: 0.40, weight: 1 }).addTo(airspaceLayerGroup);
                            L.geoJSON(centralBox, { pane: 'pane_airspace', color: '#3b82f6', fillColor: '#3b82f6', fillOpacity: 0.30, weight: 2 }).addTo(airspaceLayerGroup);
                        } 
                        else {
                            enhWarnPolys.push(centralBox, cone1_p1, cone1_p2);
                            L.geoJSON([cone1_p1, cone1_p2], { pane: 'pane_airspace', color: '#f97316', fillColor: '#f97316', fillOpacity: 0.25, weight: 1 }).addTo(airspaceLayerGroup);
                            L.geoJSON(centralBox, { pane: 'pane_airspace', color: '#f97316', fillColor: '#f97316', fillOpacity: 0.30, weight: 2 }).addTo(airspaceLayerGroup);
                        }
                    
                    } catch (err) { console.error("Falha a processar cone.", err); }
                });

                aerodromes.forEach(ad => {
                    let lat = ad.lat || (ad.center && ad.center.lat) || (ad.geometry && ad.geometry[0] && ad.geometry[0].lat);
                    let lon = ad.lon || (ad.center && ad.center.lon) || (ad.geometry && ad.geometry[0] && ad.geometry[0].lon);
                    const name = ad.tags.name || "Heliporto/Aeródromo Base";
                    
                    if(lat && lon) {
                        const pt = turf.point([lon, lat]);
                        const distKm = turf.distance(centroid, pt, {units: 'kilometers'});
                        if (distKm < minDistance) {
                            minDistance = distKm;
                            nearestName = name;
                            nearestRefLon = Number(lon);
                            nearestRefLat = Number(lat);
                        }

                        if (distKm <= 15) {
                            const iconHtml = `<div class="airport-icon" style="width:20px;height:20px;"><svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.2-1.1.5l-1.3 1.3c-.3.3-.3.8 0 1.1L8 13l-4 4-2-1c-.4-.2-.8-.1-1.1.2l-1.3 1.3c-.3.3-.3.8 0 1.1L3.8 22c.3.3.8.3 1.1 0l4.2-4.2 1.3-1.3c.3-.3.4-.7.2-1.1l-1-2 4-4 3.8 5.6c.3.4.8.4 1.1.2l1.3-1.3c.3-.2.6-.6.5-1.1z"/></svg></div>`;
                            L.marker([lat, lon], { icon: L.divIcon({ html: iconHtml, className: '', iconSize: [20,20], iconAnchor: [10,10] }) })
                             .bindPopup(`<b style="color:#0f172a; font-size:10px;">${name}</b>`).addTo(airspaceLayerGroup);

                            let hasRunway = runways.some(rw => {
                                if(rw.geometry && rw.geometry[0]) return turf.distance(pt, turf.point([rw.geometry[0].lon, rw.geometry[0].lat]), {units: 'kilometers'}) < 2.0;
                                return false;
                            });

                            if (!hasRunway) {
                                const authC = turf.circle(pt, 4, {units: 'kilometers'});
                                const enhWarnC = turf.circle(pt, 6, {units: 'kilometers'});
                                authPolys.push(authC); enhWarnPolys.push(enhWarnC);
                                L.geoJSON(enhWarnC, { pane: 'pane_airspace', color: '#f97316', fillColor: '#f97316', fillOpacity: 0.10, weight: 1, dashArray: '4,4' }).addTo(airspaceLayerGroup);
                                L.geoJSON(authC, { pane: 'pane_airspace', color: '#3b82f6', fillColor: '#3b82f6', fillOpacity: 0.15, weight: 1.5 }).addTo(airspaceLayerGroup);
                            }
                        }
                    }
                });

                const addConflict = (zone, type) => {
                    try {
                        const key = JSON.stringify(zone.geometry.coordinates);
                        if (!window.conflictingGeoZones.some(z => z.key === key)) {
                            let feat = turf.clone(zone);
                            feat.properties = { risco: type, aeronaveutica: nearestName };
                            feat.key = key;
                            window.conflictingGeoZones.push(feat);
                        }
                    } catch(e) {}
                };

                let hitDanger = false, hitAuth = false, hitAlt = false, hitEnhWarn = false, hitWarn = false;
                getAirspaceConflictPolys().forEach(aoiPoly => {
                    dangerPolys.forEach(zone => { try { if(turf.booleanIntersects(aoiPoly, zone)) { hitDanger = true; addConflict(zone, 'Restrita (Vermelho)'); } } catch(e){} });
                    authPolys.forEach(zone => { try { if(turf.booleanIntersects(aoiPoly, zone)) { hitAuth = true; addConflict(zone, 'Autorizacao (Azul)'); } } catch(e){} });
                    altPolys.forEach(zone => { try { if(turf.booleanIntersects(aoiPoly, zone)) { hitAlt = true; addConflict(zone, 'Altitude (Cinza)'); } } catch(e){} });
                    enhWarnPolys.forEach(zone => { try { if(turf.booleanIntersects(aoiPoly, zone)) { hitEnhWarn = true; addConflict(zone, 'Advertencia Aprimorada (Laranja)'); } } catch(e){} });
                    warnPolys.forEach(zone => { try { if(turf.booleanIntersects(aoiPoly, zone)) { hitWarn = true; addConflict(zone, 'Advertencia (Amarelo)'); } } catch(e){} });
                });

                stats.nearestAirportDist = minDistance !== Infinity ? minDistance : null;
                stats.nearestAirportName = nearestName;
                stats.nearestAirportLon = nearestRefLon != null && !Number.isNaN(nearestRefLon) ? nearestRefLon : null;
                stats.nearestAirportLat = nearestRefLat != null && !Number.isNaN(nearestRefLat) ? nearestRefLat : null;

                if (hitDanger) {
                    stats.airspaceRisk = 'danger'; stats.airspaceMsg = 'Zona Restrita: Voo Bloqueado';
                } else if (hitAuth) {
                    stats.airspaceRisk = 'authorization'; stats.airspaceMsg = 'Zona com Autorização (Azul)';
                } else if (hitAlt) {
                    stats.airspaceRisk = 'altitude'; stats.airspaceMsg = 'Zona de Altitude Limitada';
                } else if (hitEnhWarn) {
                    stats.airspaceRisk = 'enhanced_warning'; stats.airspaceMsg = 'Zona de Advertência Aprimorada';
                } else if (hitWarn) {
                    stats.airspaceRisk = 'warning'; stats.airspaceMsg = 'Área de Advertência';
                } else {
                    stats.airspaceRisk = 'low'; stats.airspaceMsg = 'Sem Restrições Locais';
                }

                computeAirportConeOverlapAndHighlight();
                
                applyFlySafeUITyles();

            } catch (e) {
                console.warn("Aviso: Motor FlySafe Offline. A rede bloqueou a comunicação aeronáutica.", e.message);
                stats.airspaceRisk = 'offline';
                stats.airspaceMsg = 'Servidor Aeronáutico Offline';
                window.airportConePolys = [];
                coneOverlapLayerGroup.clearLayers();
                stats.coneOverlapKm2 = null;
                stats.coneOverlapHa = null;
                stats.nearestAirportDist = null;
                stats.nearestAirportName = "";
                stats.nearestAirportLat = null;
                stats.nearestAirportLon = null;
                updateLegendAreaQuantities();
                applyFlySafeUITyles();
            }
        }

        function updateFlySafeUI(title, desc, iconClass) {
            document.getElementById('flysafe-title').innerText = title;
            document.getElementById('flysafe-desc').innerText = desc;
            document.getElementById('flysafe-panel-icon').className = iconClass;
        }

        function applyFlySafeUITyles() {
            const panel = document.getElementById('flysafe-panel');
            const titleEl = document.getElementById('flysafe-title');
            const icon = document.getElementById('flysafe-panel-icon');
            const descEl = document.getElementById('flysafe-desc');
            const pulse = document.getElementById('flysafe-pulse');
            const radarIcon = document.getElementById('flysafe-icon');

            panel.className = "bg-slate-800/50 p-3 rounded-xl border relative overflow-hidden transition-all duration-500";
            pulse.className = "flysafe-pulse absolute w-full h-full rounded-full opacity-75";
            radarIcon.className = "z-10 relative";

            if (stats.airspaceRisk === 'danger') {
                panel.classList.add('border-red-500/50', 'bg-red-900/20');
                titleEl.style.color = '#ef4444'; titleEl.innerText = stats.airspaceMsg;
                icon.className = "text-red-500";
                descEl.innerHTML = `<strong class="text-red-400">Impeditivo de Voo:</strong> O polígono de voo intersecta a zona vermelha da pista <b>${stats.nearestAirportName}</b>. O drone receberá um aviso e os motores não vão armar. Contacte a DJI com licença oficial (flysafe@dji.com).`;
                pulse.classList.add('bg-red-500'); radarIcon.classList.add('text-red-500'); radarIcon.classList.remove('text-green-500');
            } 
            else if (stats.airspaceRisk === 'authorization') {
                panel.classList.add('border-blue-500/50', 'bg-blue-900/20');
                titleEl.style.color = '#3b82f6'; titleEl.innerText = stats.airspaceMsg;
                icon.className = "text-blue-500";
                descEl.innerHTML = `O voo está contido na zona azul de proteção do aeródromo (4km). O voo é limitado por padrão, devendo ser <b>desbloqueado previamente</b> usando a sua conta de utilizador verificada da DJI.`;
                pulse.classList.add('bg-blue-500'); radarIcon.classList.add('text-blue-500'); radarIcon.classList.remove('text-green-500');
            }
            else if (stats.airspaceRisk === 'altitude') {
                panel.classList.add('border-slate-500/50', 'bg-slate-900/40');
                titleEl.style.color = '#94a3b8'; titleEl.innerText = stats.airspaceMsg;
                icon.className = "text-slate-400";
                descEl.innerHTML = `Polígono contido no Cone Cinzento de Aproximação Aeronáutica. A aeronave não irá ultrapassar o teto físico imposto pelo firmware (<b>limite de altitude entre 60m e 150m</b>).`;
                pulse.classList.add('bg-slate-500'); radarIcon.classList.add('text-slate-400'); radarIcon.classList.remove('text-green-500');
            }
            else if (stats.airspaceRisk === 'enhanced_warning') {
                panel.classList.add('border-orange-500/50', 'bg-orange-900/20');
                titleEl.style.color = '#f97316'; titleEl.innerText = stats.airspaceMsg;
                icon.className = "text-orange-500";
                descEl.innerHTML = `Voo numa Zona Laranja. Será solicitada uma <b>declaração de responsabilidade</b> no ecrã da aplicação DJI Pilot no terreno para desbloquear os motores.`;
                pulse.classList.add('bg-orange-500'); radarIcon.classList.add('text-orange-500'); radarIcon.classList.remove('text-green-500');
            }
            else if (stats.airspaceRisk === 'warning') {
                panel.classList.add('border-yellow-400/50', 'bg-yellow-900/20');
                titleEl.style.color = '#facc15'; titleEl.innerText = stats.airspaceMsg;
                icon.className = "text-yellow-400";
                descEl.innerHTML = `Voo numa Área de Advertência (Amarela). O utilizador receberá uma mensagem de aviso na app (ex: espaço aéreo Classe E), mas o voo não é bloqueado.`;
                pulse.classList.add('bg-yellow-400'); radarIcon.classList.add('text-yellow-400'); radarIcon.classList.remove('text-green-500');
            }
            else if (stats.airspaceRisk === 'offline') {
                panel.classList.add('border-slate-500/50', 'bg-slate-900/40');
                titleEl.style.color = '#94a3b8'; titleEl.innerText = stats.airspaceMsg;
                icon.className = "text-slate-400";
                descEl.innerHTML = `Acesso aos dados aeronáuticos bloqueado pela rede neste momento. A API excedeu o limite. Efetue verificação manual antes do voo.`;
                pulse.classList.add('bg-slate-500'); radarIcon.classList.add('text-slate-400'); radarIcon.classList.remove('text-green-500');
            }
            else {
                panel.classList.add('border-green-500/30');
                titleEl.style.color = '#4ade80'; titleEl.innerText = stats.airspaceMsg;
                icon.className = "text-green-400";
                descEl.innerText = `Nenhuma interseção com Zonas GEO restritivas. O drone operará sem bloqueios de espaço aéreo imposto pela DJI.`;
                pulse.classList.add('bg-green-500'); radarIcon.classList.add('text-green-500'); radarIcon.classList.remove('text-red-500', 'text-orange-500');
            }
        }

        // Previsão multi-fonte: CPTEC/INPE (coord.), Open-Meteo diário+horário, ECMWF, MET Norway
        async function fetchWeather(lat, lng) {
            globalINPEData = null;
            globalWeatherAux = {
                ecmwf: null,
                metNo: null,
                gfsSeamless: null,
                cptec: null,
                opsHourly: null,
                fetchErrors: {},
                fetchedAt: null,
                locationLabel: "",
            };

            const sourceBadge = document.getElementById("weather-source");
            if (sourceBadge) {
                sourceBadge.innerText = "🛰️ Multi-fonte…";
                sourceBadge.className = "text-[7px] text-indigo-500/70 font-bold uppercase mt-0.5";
            }

            const dailyOm =
                "temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,precipitation_hours,weathercode,cloud_cover_mean,relative_humidity_2m_mean,wind_speed_10m_max,wind_gusts_10m_max,uv_index_max,sunshine_duration";
            const hourlyOm =
                "precipitation_probability,wind_speed_10m,wind_gusts_10m,precipitation,weathercode";
            const omUrl =
                `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&daily=${dailyOm}&hourly=${hourlyOm}&timezone=auto&forecast_days=14&cell_selection=land`;
            const ecmwfUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&models=ecmwf_ifs025&daily=temperature_2m_max,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max&timezone=auto&forecast_days=10&cell_selection=land`;
            const gfsSeamlessUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&models=gfs_seamless&daily=precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max&timezone=auto&forecast_days=14&cell_selection=land`;
            const metNoUrl = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat}&lon=${lng}`;

            const brCoord = isBrazilCoordinates(lat, lng);
            const cptecCoordUrl = brCoord
                ? `https://brasilapi.com.br/api/cptec/v1/clima/previsao/semana/${Math.round(lat * 100) / 100}/${Math.round(lng * 100) / 100}`
                : null;

            const fetches = [
                fetch(omUrl),
                fetch(ecmwfUrl),
                fetch(gfsSeamlessUrl),
                fetch(metNoUrl, {
                    headers: {
                        "User-Agent": "AeroPlan-PlanejamentoFotogrametrico/1.0 (uso operacional)",
                    },
                }),
            ];
            if (cptecCoordUrl) fetches.push(fetch(cptecCoordUrl));

            const settled = await Promise.allSettled(fetches);
            const omSettled = settled[0];
            const ecmwfSettled = settled[1];
            const gfsSettled = settled[2];
            const mnSettled = settled[3];
            const cptecSettled = cptecCoordUrl ? settled[4] : null;

            globalForecastData = null;

            if (omSettled.status === "fulfilled") {
                try {
                    const res = omSettled.value;
                    if (!res.ok) throw new Error("HTTP " + res.status);
                    const data = await res.json();
                    if (data.daily && data.daily.time) {
                        globalForecastData = {
                            dates: data.daily.time,
                            maxTemps: data.daily.temperature_2m_max,
                            minTemps: data.daily.temperature_2m_min,
                            winds: data.daily.wind_speed_10m_max,
                            gusts: data.daily.wind_gusts_10m_max,
                            rainProbs: data.daily.precipitation_probability_max,
                            precipSumMm: data.daily.precipitation_sum,
                            precipHours: data.daily.precipitation_hours,
                            weathercode: data.daily.weathercode,
                            cloudMean: data.daily.cloud_cover_mean,
                            humidityMean: data.daily.relative_humidity_2m_mean,
                            uvMax: data.daily.uv_index_max,
                            sunshineSec: data.daily.sunshine_duration,
                            elevationM: data.elevation != null ? data.elevation : null,
                        };
                    }
                    if (data.hourly && data.hourly.time) {
                        globalWeatherAux.opsHourly = aggregateOpenMeteoOpsHourly(data.hourly);
                    }
                } catch (e) {
                    globalWeatherAux.fetchErrors.openMeteo = String(e.message || e);
                }
            } else {
                globalWeatherAux.fetchErrors.openMeteo = String(omSettled.reason || "rede");
            }

            if (!globalForecastData) {
                try {
                    const simpleUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&daily=temperature_2m_max,temperature_2m_min,wind_speed_10m_max,wind_gusts_10m_max,precipitation_probability_max&timezone=auto&forecast_days=14&cell_selection=land`;
                    const res2 = await fetch(simpleUrl);
                    const data2 = await res2.json();
                    if (data2.daily && data2.daily.time) {
                        globalForecastData = {
                            dates: data2.daily.time,
                            maxTemps: data2.daily.temperature_2m_max,
                            minTemps: data2.daily.temperature_2m_min,
                            winds: data2.daily.wind_speed_10m_max,
                            gusts: data2.daily.wind_gusts_10m_max,
                            rainProbs: data2.daily.precipitation_probability_max,
                            precipSumMm: null,
                            precipHours: null,
                            weathercode: null,
                            cloudMean: null,
                            humidityMean: null,
                            uvMax: null,
                            sunshineSec: null,
                        };
                        delete globalWeatherAux.fetchErrors.openMeteo;
                    }
                } catch (_) {}
            }

            if (ecmwfSettled.status === "fulfilled") {
                try {
                    const res = ecmwfSettled.value;
                    if (!res.ok) throw new Error("HTTP " + res.status);
                    const data = await res.json();
                    if (data.daily && data.daily.time) {
                        globalWeatherAux.ecmwf = {
                            dates: data.daily.time,
                            maxTemps: data.daily.temperature_2m_max,
                            rainProbs: data.daily.precipitation_probability_max,
                            winds: data.daily.wind_speed_10m_max,
                            gusts: data.daily.wind_gusts_10m_max,
                            precipSumMm: data.daily.precipitation_sum,
                        };
                    }
                } catch (e) {
                    globalWeatherAux.fetchErrors.ecmwf = String(e.message || e);
                }
            } else {
                globalWeatherAux.fetchErrors.ecmwf = String(ecmwfSettled.reason || "rede");
            }

            if (gfsSettled.status === "fulfilled") {
                try {
                    const res = gfsSettled.value;
                    if (!res.ok) throw new Error("HTTP " + res.status);
                    const data = await res.json();
                    if (data.daily && data.daily.time) {
                        globalWeatherAux.gfsSeamless = {
                            dates: data.daily.time,
                            rainProbs: data.daily.precipitation_probability_max,
                            winds: data.daily.wind_speed_10m_max,
                            gusts: data.daily.wind_gusts_10m_max,
                        };
                    }
                } catch (e) {
                    globalWeatherAux.fetchErrors.gfsSeamless = String(e.message || e);
                }
            } else {
                globalWeatherAux.fetchErrors.gfsSeamless = String(gfsSettled.reason || "rede");
            }

            if (mnSettled.status === "fulfilled") {
                try {
                    const res = mnSettled.value;
                    if (!res.ok) throw new Error("HTTP " + res.status);
                    const json = await res.json();
                    globalWeatherAux.metNo = aggregateMetNoByDay(json);
                    if (!globalWeatherAux.metNo) globalWeatherAux.fetchErrors.metNo = "série vazia";
                } catch (e) {
                    globalWeatherAux.fetchErrors.metNo = String(e.message || e);
                }
            } else {
                globalWeatherAux.fetchErrors.metNo = String(mnSettled.reason || "rede");
            }

            try {
                const geoRes = await fetch(
                    `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lng}&localityLanguage=pt`
                );
                const geoData = await geoRes.json();

                stats.pdfMunicipio = null;
                stats.pdfUf = null;
                if (geoData) {
                    const mun = (geoData.city || geoData.locality || geoData.village || geoData.county || "").trim();
                    let uf = "";
                    if (geoData.principalSubdivisionCode) {
                        const m = String(geoData.principalSubdivisionCode).match(/-([A-Za-z]{2})$/);
                        if (m) uf = m[1].toUpperCase();
                    }
                    stats.pdfMunicipio = mun || null;
                    stats.pdfUf = uf || null;
                    if (!globalWeatherAux.cptec) {
                        globalWeatherAux.locationLabel = [mun, uf].filter(Boolean).join(" — ") || "";
                    }
                }

                if (cptecSettled && cptecSettled.status === "fulfilled") {
                    try {
                        const res = cptecSettled.value;
                        if (!res.ok) throw new Error("HTTP " + res.status);
                        const cptec = normalizeCptecForecastPayload(await res.json());
                        if (cptec && cptec.rows.length) {
                            globalWeatherAux.cptec = cptec;
                            globalINPEData = cptec.rows;
                            globalWeatherAux.locationLabel = [cptec.cidade, cptec.estado]
                                .filter(Boolean)
                                .join(" — ");
                            if (cptec.cidade) stats.pdfMunicipio = cptec.cidade;
                            if (cptec.estado) stats.pdfUf = cptec.estado;
                        }
                    } catch (e) {
                        globalWeatherAux.fetchErrors.cptec = String(e.message || e);
                    }
                } else if (cptecSettled && cptecSettled.status === "rejected") {
                    globalWeatherAux.fetchErrors.cptec = String(cptecSettled.reason || "rede");
                }

                if (
                    !globalINPEData &&
                    geoData &&
                    geoData.countryCode === "BR" &&
                    (geoData.city || geoData.locality)
                ) {
                    try {
                        const cptec = await fetchCptecForecastByCityName(
                            geoData.city || geoData.locality
                        );
                        if (cptec && cptec.rows.length) {
                            globalWeatherAux.cptec = cptec;
                            globalINPEData = cptec.rows;
                            globalWeatherAux.locationLabel = [cptec.cidade, cptec.estado]
                                .filter(Boolean)
                                .join(" — ");
                        }
                    } catch (e) {
                        globalWeatherAux.fetchErrors.cptecCity = String(e.message || e);
                    }
                }
            } catch (inpeErr) {
                console.warn("INPE / geocode", inpeErr);
            }

            globalWeatherAux.fetchedAt = new Date().toLocaleString("pt-PT");

            if (sourceBadge) {
                const parts = [];
                if (globalForecastData) parts.push("Open-Meteo");
                if (globalWeatherAux.opsHourly) parts.push("horário janelas");
                if (globalWeatherAux.cptec) parts.push("CPTEC coord.");
                else if (globalINPEData && globalINPEData.length) parts.push("CPTEC");
                if (globalWeatherAux.ecmwf) parts.push("ECMWF");
                if (globalWeatherAux.metNo) parts.push("MET.no");
                if (parts.length) {
                    sourceBadge.innerText = "🛰️ " + parts.join(" · ");
                    sourceBadge.className = "text-[7px] text-green-400 font-bold uppercase mt-0.5";
                } else {
                    sourceBadge.innerText = "⚠️ Clima indisponível";
                    sourceBadge.className = "text-[7px] text-red-400 font-bold uppercase mt-0.5";
                }
            }

            renderClimateDetailPanel();
        }

        window.updateDroneProfile = function() {
            const key = (document.getElementById("drone-profile") || {}).value;
            activeProfile = DRONE_PROFILES[key] || DRONE_PROFILES.m400_l3;
            const p = activeProfile;
            document.getElementById('drone-speed').value = p.defaultSpeed;
            document.getElementById('battery-time').value = p.defaultBattTime;
            const battEl = document.getElementById('battery-count');
            if (battEl && p.defaultBatteryCount != null) {
                battEl.value = p.defaultBatteryCount;
            }
            const setIf = (id, val) => {
                const el = document.getElementById(id);
                if (el && val != null) el.value = val;
            };
            setIf("flight-alt", p.defaultAltitudeM);
            setIf("flight-front", p.defaultFrontOverlapPct);
            setIf("flight-lat", p.defaultCameraSideOverlapPct);
            setIf("flight-lidar-side", p.defaultLidarSideOverlapPct);
            setIf("flight-margin", p.defaultMarginM);
            setIf("flight-course", p.defaultCourseAngleDeg);
            const imuEl = document.getElementById("flight-imu-cal");
            if (imuEl) imuEl.checked = !!p.imuCalibrationDefault;
            applyProfileUiVisibility(p);
            recalculateFlight();
        }

        function runFlightPlanningForCurrentAoi() {
            if (!aoiFC) return;
            generateFlightLines();
            calculateProductivity();
        }

        /** Data de campanha escolhida no calendário — recalcula cronograma com base no preenchimento do utilizador. */
        window.onCampaignStartDateChange = async function () {
            const el = document.getElementById("flight-start-date");
            if (!el || !el.value) return;
            window.__lockCampaignStartDate = true;
            const batchMode =
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch();
            if (batchMode) {
                if (typeof window.markJobsStaleFrom === "function") {
                    window.markJobsStaleFrom();
                }
                if (typeof window.rescheduleBairrosCampaignFromDom === "function") {
                    await window.rescheduleBairrosCampaignFromDom();
                } else if (typeof window.refreshBairrosChoroplethDisplay === "function") {
                    await window.refreshBairrosChoroplethDisplay({
                        fitMap: false,
                        schedulePreview: true,
                    });
                }
                return;
            }
            runFlightPlanningForCurrentAoi();
        };

        window.recalculateFlight = function() {
            const batchMode =
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch();
            const cascadeComputing = window.__bairrosCascadeActive === true;
            const pdfExporting = window.__aeroplanPdfExporting === true;
            if (batchMode && !cascadeComputing && !pdfExporting) {
                if (typeof window.markBairrosJobsStale === "function") {
                    window.markBairrosJobsStale();
                }
                if (typeof window.previewBairroPlanningDebounced === "function") {
                    window.previewBairroPlanningDebounced();
                }
                const startEl = document.getElementById("flight-start-date");
                if (
                    startEl &&
                    startEl.value &&
                    typeof window.rescheduleBairrosCampaignFromDom === "function"
                ) {
                    clearTimeout(window.__bairrosRescheduleDebounce);
                    window.__bairrosRescheduleDebounce = setTimeout(() => {
                        window.__bairrosRescheduleDebounce = null;
                        window.rescheduleBairrosCampaignFromDom({ forceReplan: true });
                        if (
                            typeof window.estimateAllBairrosAcquisitionMetrics ===
                            "function"
                        ) {
                            window.estimateAllBairrosAcquisitionMetrics();
                        }
                    }, 650);
                }
                return;
            }
            runFlightPlanningForCurrentAoi();
        };

        /** União dos polígonos do AOI para não somar a mesma faixa várias vezes (KML com multipolígonos / duplicados). */
        function getAoiClipFeatureForFlightLines() {
            if (!rawAOIFeatures || !rawAOIFeatures.length) return null;
            if (rawAOIFeatures.length === 1) return rawAOIFeatures[0];
            try {
                let merged = turf.clone(rawAOIFeatures[0]);
                for (let i = 1; i < rawAOIFeatures.length; i++) {
                    const u = turf.union(merged, rawAOIFeatures[i]);
                    if (u && u.geometry) merged = u;
                }
                return merged;
            } catch (e) {
                console.warn(
                    "União de polígonos do AOI falhou; a usar o maior polígono para a malha.",
                    e
                );
                let best = rawAOIFeatures[0];
                let bestA = 0;
                rawAOIFeatures.forEach((f) => {
                    const a = turf.area(f);
                    if (a > bestA) {
                        bestA = a;
                        best = f;
                    }
                });
                return best;
            }
        }

        function generateFlightLines() {
            flightLayerGroup.clearLayers();
            flightLinesGeoJSON.features = [];
            stats.distanceKm = 0;
            stats.surveyLineKm = 0;
            stats.numLines = 0;
            stats.lineSpacingM = null;
            stats.photoIntervalM = null;
            stats.photoIntervalSec = null;

            const clipPoly = getAoiClipFeatureForFlightLines();
            if (!clipPoly || !aoiFC) return;

            const mission = getDjiPilot2MissionParamsFromDom();
            const alt = mission.altitudeM;
            const dy = getFlightLineSpacingM({
                altitudeM: alt,
                lidarOverlapW: mission.lidarOverlapW,
            });
            stats.lineSpacingM = dy;

            const gsd = (alt * activeProfile.pixel * 100) / activeProfile.focal;
            document.getElementById("flight-gsd").innerText = gsd.toFixed(2);

            const workPoly = getBufferedAoiForFlightLines(
                clipPoly,
                mission.marginM
            );
            if (!workPoly) return;

            let pivot = null;
            try {
                pivot = turf.centroid(workPoly);
            } catch (_) {
                pivot = turf.centroid(clipPoly);
            }
            const course = ((Number(mission.courseAngleDeg) % 360) + 360) % 360;
            /** Roda o polígono para gerar faixas E–O no referencial do rumo. */
            const rotateBack = course;
            let gridPoly = workPoly;
            try {
                if (Math.abs(course) > 0.05 && Math.abs(course - 180) > 0.05) {
                    gridPoly = turf.transformRotate(workPoly, -course, {
                        pivot: pivot,
                    });
                }
            } catch (_) {
                gridPoly = workPoly;
            }

            const spacingDeg = dy / 111320;
            const bbox = turf.bbox(gridPoly);
            let currentY = bbox[1] + spacingDeg / 2;
            const collected = [];

            while (currentY < bbox[3]) {
                const fullLine = turf.lineString([
                    [bbox[0] - 0.01, currentY],
                    [bbox[2] + 0.01, currentY],
                ]);
                let lineAdded = false;
                try {
                    const split = turf.lineSplit(fullLine, gridPoly);
                    if (split && split.features.length > 0) {
                        split.features.forEach((feat) => {
                            const coords = feat.geometry.coordinates;
                            if (coords.length < 2) return;
                            const midPt = turf.point([
                                (coords[0][0] + coords[coords.length - 1][0]) / 2,
                                (coords[0][1] + coords[coords.length - 1][1]) / 2,
                            ]);
                            if (turf.booleanPointInPolygon(midPt, gridPoly)) {
                                collected.push(feat);
                                lineAdded = true;
                            }
                        });
                    } else {
                        const pt = turf.point([(bbox[0] + bbox[2]) / 2, currentY]);
                        if (turf.booleanPointInPolygon(pt, gridPoly)) {
                            try {
                                const isect = turf.intersect(fullLine, gridPoly);
                                const parts = isect
                                    ? isect.type === "FeatureCollection"
                                        ? isect.features
                                        : [isect]
                                    : [];
                                parts.forEach((feat) => {
                                    if (
                                        !feat.geometry ||
                                        feat.geometry.type !== "LineString"
                                    ) {
                                        return;
                                    }
                                    if (feat.geometry.coordinates.length < 2) return;
                                    collected.push(feat);
                                    lineAdded = true;
                                });
                            } catch (_) {}
                        }
                    }
                } catch (_) {}
                if (lineAdded) stats.numLines++;
                currentY += spacingDeg;
            }

            let oriented = collected;
            try {
                if (Math.abs(rotateBack) > 0.05 && Math.abs(rotateBack - 180) > 0.05) {
                    oriented = collected.map((feat) =>
                        turf.transformRotate(feat, rotateBack, { pivot: pivot })
                    );
                }
            } catch (_) {
                oriented = collected;
            }

            const deduped = dedupeFlightLineFeatures(oriented);
            flightLinesGeoJSON.features = deduped;
            flightLayerGroup.clearLayers();
            stats.distanceKm = 0;
            deduped.forEach((feat) => {
                stats.distanceKm += turf.length(feat, { units: "kilometers" });
            });
            stats.numLines = deduped.length;
            stats.surveyLineKm = stats.distanceKm;

            const estKm = estimateFlightLineKmFromArea(
                workPoly,
                mission.lidarOverlapW,
                alt
            );
            if (estKm > 0 && stats.distanceKm > estKm * 1.85) {
                console.warn(
                    "Distância da malha (" +
                        stats.distanceKm.toFixed(1) +
                        " km) muito acima do esperado (~" +
                        estKm.toFixed(1) +
                        " km) — a limitar."
                );
                stats.distanceKm = estKm * 1.05;
                stats.surveyLineKm = stats.distanceKm;
            } else if (estKm > 0 && stats.distanceKm < estKm * 0.5) {
                console.warn(
                    "Distância da malha (" +
                        stats.distanceKm.toFixed(1) +
                        " km) abaixo do esperado (~" +
                        estKm.toFixed(1) +
                        " km) — a ajustar."
                );
                stats.distanceKm = estKm * 0.92;
                stats.surveyLineKm = stats.distanceKm;
            }

            const turnPathFactor = Number(
                (activeProfile && activeProfile.turnPathSpacingFactor) || 0
            );
            if (
                !profileHasLidar(activeProfile) &&
                turnPathFactor > 0 &&
                stats.numLines > 1
            ) {
                stats.distanceKm +=
                    ((stats.numLines - 1) * dy * turnPathFactor) / 1000;
            }

            document.getElementById("flight-distance").innerText =
                `${stats.distanceKm.toFixed(1)} km`;
        }

        function flightLineFeatureKey(feat) {
            if (!feat || !feat.geometry || !feat.geometry.coordinates) return "";
            const c = feat.geometry.coordinates;
            const a = c[0];
            const b = c[c.length - 1];
            const r = (x) => Math.round(x * 1e5);
            return (
                r(a[0]) +
                "," +
                r(a[1]) +
                "|" +
                r(b[0]) +
                "," +
                r(b[1]) +
                "|" +
                c.length
            );
        }

        function dedupeFlightLineFeatures(features) {
            const seen = new Set();
            const out = [];
            (features || []).forEach((feat) => {
                const k = flightLineFeatureKey(feat);
                if (!k || seen.has(k)) return;
                seen.add(k);
                out.push(feat);
            });
            return out;
        }

        /** Comprimento lineal esperado: área (c/ margem) ÷ espaçamento LiDAR. */
        function estimateFlightLineKmFromArea(clipPoly, lidarOverlapPct, alt) {
            if (!clipPoly) return 0;
            const areaM2 = turf.area(clipPoly);
            if (areaM2 <= 0) return 0;
            const dy = getFlightLineSpacingM({
                altitudeM: alt || 120,
                lidarOverlapW:
                    lidarOverlapPct != null
                        ? lidarOverlapPct
                        : getDjiPilot2MissionParamsFromDom().lidarOverlapW,
            });
            /** Factor ligeiro para tips/intersections do polígono (calibrado vs Pilot ≈1.0). */
            return (areaM2 / dy / 1000) * 1.0;
        }

        /** km de malha esperados por km² (espaçamento LiDAR actual). */
        function getNominalLineKmPerKm2FromFlightParams() {
            const dy = getFlightLineSpacingM();
            return 1000 / Math.max(5, dy);
        }

        /**
         * Tempo de voo (min) a partir de distância/área/linhas e parâmetros do drone.
         * Alinhado ao Pilot 2: faixas + curvas (+ IMU); trocas de bateria só no calendário.
         */
        function computeFlightTimeMinFromMetrics(metrics) {
            metrics = metrics || {};
            const mission = getDjiPilot2MissionParamsFromDom();
            const speed = mission.speedMs;
            const battTimeMin =
                parseFloat(
                    (document.getElementById("battery-time") || {}).value
                ) || activeProfile.defaultBattTime ||
                35;
            const turnSec = activeProfile.turnTimeSec || 19;
            const numLines = Math.max(1, metrics.numLines || 1);
            let distKm = Math.max(0, Number(metrics.distanceKm) || 0);
            const areaKm2 = Math.max(0, Number(metrics.areaKm2) || 0);
            const polyCount = Math.max(0, Number(metrics.aoiPolygonCount) || 0);

            if (areaKm2 > 0) {
                const marginM = mission.marginM || 0;
                const effArea =
                    areaKm2 +
                    (marginM > 0
                        ? (Math.sqrt(areaKm2) * 4 * (marginM / 1000)) * 0.5
                        : 0);
                const nominalKpk = getNominalLineKmPerKm2FromFlightParams();
                const estDistKm = effArea * nominalKpk;
                const maxReasonable = estDistKm * (polyCount > 1 ? 1.45 : 1.75);
                const minReasonable = estDistKm * 0.55;
                if (polyCount > 1 || distKm > maxReasonable || distKm <= 0) {
                    distKm =
                        distKm > maxReasonable || distKm <= 0
                            ? estDistKm * 1.02
                            : Math.min(distKm, estDistKm * 1.12);
                } else if (distKm < minReasonable) {
                    distKm = estDistKm * 0.92;
                }
            } else if (distKm <= 0) {
                const fallback = Number(metrics.totalTimeMin) || 0;
                return Math.max(15, Math.round(fallback));
            }

            const linearMin = (distKm * 1000) / speed / 60;
            const turnsMin = (Math.max(0, numLines - 1) * turnSec) / 60;
            let rawFlightMin = linearMin + turnsMin;
            if (mission.imuCalibration) {
                rawFlightMin += activeProfile.imuCalibMin || 2;
            }
            /** Para calendário de bairros, incluir overhead operacional. */
            const flightsNeeded = Math.ceil(
                rawFlightMin / Math.max(1, getUsableBatteryMinutes(battTimeMin))
            );
            const missionOps = computeAircraftMissionMinutes(
                rawFlightMin,
                flightsNeeded
            );
            let totalMin = missionOps.totalTimeMin;

            const inBatch =
                window.__bairrosCascadeActive === true ||
                (typeof window.hasBairrosKmlBatch === "function" &&
                    window.hasBairrosKmlBatch());
            const uiMin = Number(metrics.totalTimeMin) || 0;
            if (!inBatch && uiMin > 0) {
                if (uiMin >= totalMin * 0.72 && uiMin <= totalMin * 1.45) {
                    totalMin = uiMin;
                } else if (uiMin > totalMin * 1.45) {
                    totalMin = Math.min(uiMin, totalMin * 1.15);
                }
            }

            let minMin = 25;
            if (areaKm2 > 0 && areaKm2 < 0.3) minMin = 12;
            else if (areaKm2 > 0 && areaKm2 < 1) minMin = 18;
            else if (areaKm2 > 0 && areaKm2 < 2.5) minMin = 22;

            return Math.max(minMin, Math.round(totalMin));
        }

        function getFlightDaysFromOpsWindow(totalTimeMin, flightsNeeded) {
            const inputs = getDroneUiInputs();
            return estimateOperationalCalendarDays(
                flightsNeeded,
                totalTimeMin,
                inputs
            );
        }

        window.calculateProductivity = function() {
            if (stats.distanceKm === 0) return;

            const inputs = getDroneUiInputs();
            const { profile, speed, battTimeMin } = inputs;
            const mission = getDjiPilot2MissionParamsFromDom();
            const alt = mission.altitudeM;

            const distMeters = stats.distanceKm * 1000;
            const linearTimeSec = distMeters / speed;
            const linearTimeMin = linearTimeSec / 60;

            const turnsCount = Math.max(0, stats.numLines - 1);
            const turnsTimeMin = (turnsCount * (profile.turnTimeSec || 19)) / 60;
            const imuMin = mission.imuCalibration
                ? profile.imuCalibMin || 2
                : 0;

            /** Tempo missão estilo Pilot 2 (faixas + curvas + IMU). */
            const pilotMissionMin = linearTimeMin + turnsTimeMin + imuMin;
            const usableBattTime = getUsableBatteryMinutes(battTimeMin, profile);
            const flightsNeeded = Math.ceil(pilotMissionMin / usableBattTime);
            const missionOps = computeAircraftMissionMinutes(
                pilotMissionMin,
                flightsNeeded,
                profile
            );
            const totalOpsMin = missionOps.totalTimeMin;
            const operationalDays = getFlightDaysFromOpsWindow(
                totalOpsMin,
                flightsNeeded
            );

            stats.detLinearMin = linearTimeMin;
            stats.detTurnsMin = turnsTimeMin;
            stats.detImuMin = imuMin;
            stats.detSwapMin = missionOps.swapOverheadMin;
            stats.detPreflightMin = missionOps.preflightOverheadMin;
            stats.detSetupMin = getAircraftDailySetupMin(profile);
            stats.pilotMissionMin = pilotMissionMin;

            document.getElementById("est-flights").textContent = flightsNeeded;

            document.getElementById("det-linear").textContent = `${Math.round(linearTimeMin)} min`;
            document.getElementById("det-turns-count").textContent = turnsCount;
            document.getElementById("det-turns").textContent = `${Math.round(turnsTimeMin)} min`;
            const detImu = document.getElementById("det-imu");
            if (detImu) {
                detImu.textContent = `${Math.round(imuMin)} min`;
            }
            const detPref = document.getElementById("det-preflight");
            if (detPref) {
                detPref.textContent = `${Math.round(missionOps.preflightOverheadMin)} min (${flightsNeeded}×${getAircraftPreflightMin(profile)} min)`;
            }
            const detSwap = document.getElementById("det-swap");
            if (detSwap) {
                detSwap.textContent = `${Math.round(missionOps.swapOverheadMin)} min (${getAircraftSwapMin(profile)} min/troca)`;
            }
            const detSetup = document.getElementById("det-setup");
            if (detSetup) {
                detSetup.textContent = `${getAircraftDailySetupMin(profile)} min/dia`;
            }

            const hours = Math.floor(pilotMissionMin / 60);
            const mins = Math.round(pilotMissionMin % 60);
            const totalSec = Math.round(pilotMissionMin * 60);
            const minPart = Math.floor(totalSec / 60);
            const secPart = totalSec % 60;
            document.getElementById("est-time").textContent =
                hours > 0
                    ? `${hours}h ${mins}m`
                    : secPart > 0
                      ? `${minPart}m ${String(secPart).padStart(2, "0")}s`
                      : `${minPart}m`;

            const distanceBetweenPhotos = getPhotoSpacingM({
                altitudeM: alt,
                overlapH: mission.overlapH,
            });
            stats.photoIntervalM = distanceBetweenPhotos;
            stats.photoIntervalSec = distanceBetweenPhotos / speed;

            let totalImages = 0;
            let totalLidarPts = 0;
            let formattedLidar = "0";

            if (distanceBetweenPhotos > 0 && stats.distanceKm > 0) {
                const endsPerLine =
                    activeProfile.photoEndsPerLine != null
                        ? Number(activeProfile.photoEndsPerLine)
                        : 2.0;
                const photoPathM =
                    stats.surveyLineKm != null && stats.surveyLineKm > 0
                        ? stats.surveyLineKm * 1000
                        : distMeters;
                totalImages = Math.ceil(
                    photoPathM / distanceBetweenPhotos +
                        stats.numLines * endsPerLine
                );
                if (profileHasLidar(activeProfile)) {
                    totalLidarPts =
                        linearTimeSec *
                        (activeProfile.lidarPPS * activeProfile.lidarReturns);
                    if (totalLidarPts > 1000000000)
                        formattedLidar =
                            (totalLidarPts / 1000000000).toFixed(2) + " B";
                    else
                        formattedLidar =
                            (totalLidarPts / 1000000).toFixed(1) + " M";
                } else {
                    formattedLidar = "—";
                }
            }

            stats.imagesCount = totalImages;
            stats.lidarPoints = formattedLidar;
            stats.lidarPointsRaw = totalLidarPts;
            const batchSummaryMode =
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch() &&
                window.__bairrosCascadeActive !== true;
            if (!batchSummaryMode) {
                document.getElementById("flight-images").innerText = totalImages;
                const lidarOut = document.getElementById("flight-lidar");
                if (lidarOut) lidarOut.innerText = formattedLidar;
            }

            const hintEl = document.getElementById("flight-spacing-hint");
            if (hintEl) {
                const spacingTxt =
                    stats.lineSpacingM != null
                        ? stats.lineSpacingM.toFixed(1)
                        : "—";
                if (profileHasLidar(activeProfile)) {
                    const swath = getLidarSwathWidthM(alt);
                    hintEl.textContent =
                        `Faixas ≈ ${spacingTxt} m (LiDAR FOV ${activeProfile.lidarHFovDeg}° · swath ${swath.toFixed(0)} m · lat ${mission.lidarOverlapW}%) · ` +
                        `foto ≈ ${distanceBetweenPhotos.toFixed(1)} m / ${stats.photoIntervalSec.toFixed(1)} s (RGB front ${mission.overlapH}%, calib. Pilot) · ` +
                        `missão ${hours > 0 ? hours + "h " : ""}${mins}m · ops c/ trocas ~${Math.round(totalOpsMin)} min`;
                } else {
                    const swath = getRgbSwathWidthM(alt);
                    hintEl.textContent =
                        `Faixas ≈ ${spacingTxt} m (RGB swath ${swath.toFixed(0)} m · lat ${mission.overlapW}%) · ` +
                        `foto ≈ ${distanceBetweenPhotos.toFixed(1)} m / ${stats.photoIntervalSec.toFixed(1)} s (RGB front ${mission.overlapH}%, calib. FlightHub 2) · ` +
                        `missão ${hours > 0 ? hours + "h " + mins + "m" : minPart + "m" + (secPart > 0 ? " " + String(secPart).padStart(2, "0") + "s" : "")} · ops c/ trocas ~${Math.round(totalOpsMin)} min`;
                }
            }

            const startDateInput = document.getElementById("flight-start-date").value;
            let totalRiskScore = 0,
                sumTemp = 0,
                mRain = 0,
                mWind = 0,
                mGust = 0,
                daysFound = 0;
            let calendarDaysWeather = operationalDays;
            let blockedDays = 0;

            if (startDateInput) {
                const span = estimateCalendarSpanWithWeather(
                    startDateInput,
                    operationalDays,
                    profile
                );
                calendarDaysWeather = span.calendarDays;
                blockedDays = span.blockedDays;
                stats.daysOperational = operationalDays;
                stats.daysWeatherBlocked = blockedDays;

                const endIso = addDaysToISODate(
                    startDateInput,
                    Math.max(0, operationalDays - 1)
                );
                stats.scheduleText = formatScheduleRangePt(startDateInput, endIso);
                stats.scheduleStartIso = startDateInput;
                stats.scheduleEndIso = endIso || startDateInput;

                if (globalForecastData && globalForecastData.dates) {
                    const isoStart = (startDateInput || "").trim();
                    let opsScored = 0;
                    let calIdx = 0;
                    const maxLook = operationalDays + 21;
                    while (opsScored < operationalDays && calIdx < maxLook) {
                        const dateStr = addDaysToISODate(isoStart, calIdx);
                        calIdx++;
                        if (!dateStr) continue;
                        const fused = getFusedClimateForDay(dateStr);
                        if (isFlightBlockedByWeather(fused, profile)) continue;
                        if (fused.rainProb == null && fused.windKmh == null) {
                            opsScored++;
                            continue;
                        }
                        daysFound++;
                        let r = Number(fused.rainProb) || 0;
                        let w = Number(fused.windKmh) || 0;
                        let g = Number(fused.gustKmh) || 0;
                        let t = fused.tMax != null ? fused.tMax : fused.tMin;

                        mRain = Math.max(mRain, r);
                        mWind = Math.max(mWind, w);
                        mGust = Math.max(mGust, g);
                        if (t != null) sumTemp += t;
                        totalRiskScore += climateDayViabilityScore(r, w, g, profile);
                        opsScored++;
                    }
                }
            } else {
                stats.scheduleText = "Data não selecionada";
                stats.daysOperational = operationalDays;
                stats.daysWeatherBlocked = 0;
            }

            updateClimateCampaignSummaryLine(
                operationalDays,
                calendarDaysWeather,
                blockedDays
            );

            if (
                typeof window.updateCampaignPeriodFromBatch === "function" &&
                window.updateCampaignPeriodFromBatch()
            ) {
                /* período total da campanha (lote) */
            } else {
                document.getElementById("schedule-text").innerText = stats.scheduleText;
                document.getElementById("est-days").textContent = operationalDays;
            }

            if (daysFound > 0) {
                stats.wxDays = daysFound; stats.wxAvgTemp = Math.round(sumTemp / daysFound); stats.wxMaxRain = mRain;
                stats.wxMaxWind = Math.round(mWind); stats.wxMaxGust = Math.round(mGust); stats.wxScore = Math.round(totalRiskScore / daysFound);
            } else {
                stats.wxAvgTemp = 28; stats.wxMaxRain = 20; stats.wxMaxWind = 14; stats.wxMaxGust = 25; stats.wxScore = 85;
            }

            document.getElementById('wx-temp').textContent = `${stats.wxAvgTemp}°C`;
            document.getElementById('wx-rain').textContent = `${stats.wxMaxRain}%`;
            document.getElementById('wx-wind').textContent = `${stats.wxMaxWind}k/h`;
            document.getElementById('wx-gust').textContent = `${stats.wxMaxGust}k/h`;

            const inpeCondEl = document.getElementById('inpe-condition');
            if (globalINPEData && globalINPEData.length > 0) {
                const firstDayCond = globalINPEData[0];
                inpeCondEl.innerText =
                    firstDayCond.condicao_desc ||
                    INPE_CONDITIONS[firstDayCond.condicao] ||
                    firstDayCond.condicao;
                inpeCondEl.classList.remove('hidden');
            } else if (inpeCondEl) inpeCondEl.classList.add('hidden');

            let scoreColor = '#22c55e', barColor = 'bg-green-500'; stats.wxStatusLabel = 'FAVORÁVEL';
            if (stats.wxScore < 50) { scoreColor = '#ef4444'; barColor = 'bg-red-500'; stats.wxStatusLabel = 'NÃO RECOMENDADO'; } 
            else if (stats.wxScore < 75) { scoreColor = '#f59e0b'; barColor = 'bg-amber-500'; stats.wxStatusLabel = 'ATENÇÃO'; }

            stats.wxStatusColor = scoreColor;
            document.getElementById('wx-score-val').textContent = `${stats.wxScore}/100`;
            document.getElementById('wx-score-val').style.color = scoreColor;
            
            const barEl = document.getElementById('wx-score-bar');
            barEl.className = `h-full transition-all duration-1000 ${barColor}`; barEl.style.width = `${stats.wxScore}%`;

            const statusBadge = document.getElementById('weather-status');
            statusBadge.textContent = `RISCO: ${stats.wxStatusLabel}`; statusBadge.style.color = scoreColor; statusBadge.style.borderColor = scoreColor;

            const rainBox = document.getElementById('wx-rain-box');
            const rainBlock = getAircraftClimateLimits().rainBlockPct;
            if (stats.wxMaxRain > rainBlock) rainBox.classList.add('bg-blue-900/40', 'border-blue-500/50'); else rainBox.classList.remove('bg-blue-900/40', 'border-blue-500/50');
            const gustBox = document.getElementById('wx-gust-box');
            const gustLim = getAircraftClimateLimits().gustMaxKmh;
            if(stats.wxMaxGust > gustLim) gustBox.classList.add('bg-red-900/40', 'border-red-500/50'); else gustBox.classList.remove('bg-red-900/40', 'border-red-500/50');

            const ws = document.getElementById('weather-source');
            stats.wxSourceLine = ws ? ws.innerText.trim() : '';
            const inpeEl = document.getElementById('inpe-condition');
            stats.wxInpeCondition =
                inpeEl && !inpeEl.classList.contains('hidden') && inpeEl.innerText.trim()
                    ? inpeEl.innerText.trim()
                    : '';

            try {
                renderClimateDetailPanel();
            } catch (_) {}
            if (typeof window.updateMissionSummaryDisplays === "function") {
                window.updateMissionSummaryDisplays();
            }
        }

        function formatMissionMinutesAsTime(totalMin) {
            const m = Math.max(0, Math.round(Number(totalMin) || 0));
            const h = Math.floor(m / 60);
            const r = m % 60;
            if (h > 0 && r > 0) return h + "h " + r + "m";
            if (h > 0) return h + "h";
            return r + "m";
        }

        function getAltitudeModeLabel(mode) {
            const m = String(mode || "AGL").toUpperCase();
            if (m === "AMSL") return "AMSL";
            if (m === "RELATIVE") return "rel. descolagem";
            return "AGL";
        }

        function renderMissionConfigLegend() {
            const shell = document.getElementById("mission-config-legend");
            if (!shell) return;
            const hasBatch =
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch();
            const hasAoi = !!(aoiFC && aoiFC.features && aoiFC.features.length);
            if (!hasAoi && !hasBatch) {
                shell.classList.add("hidden");
                shell.setAttribute("aria-hidden", "true");
                return;
            }
            shell.classList.remove("hidden");
            shell.setAttribute("aria-hidden", "false");

            const mission = getDjiPilot2MissionParamsFromDom();
            const altMode = getAltitudeModeLabel(mission.altitudeMode);
            const profile = activeProfile || DRONE_PROFILES.m400_l3;
            const lidar = profileHasLidar(profile);
            const totals =
                typeof window.computeCampaignMissionTotals === "function"
                    ? window.computeCampaignMissionTotals()
                    : null;
            const gsdEl = document.getElementById("flight-gsd");
            const gsd =
                gsdEl && gsdEl.textContent && gsdEl.textContent !== "0"
                    ? gsdEl.textContent + " cm/px"
                    : "—";

            const set = (id, text) => {
                const el = document.getElementById(id);
                if (el) el.textContent = text != null ? String(text) : "—";
            };

            const profileShort =
                (document.getElementById("drone-profile") || {}).value === "m3e"
                    ? "Mavic 3E"
                    : "Matrice 400 + Zenmuse L3";
            set("mission-legend-profile", profileShort);
            set(
                "mission-legend-altitude",
                mission.altitudeM + " m · " + altMode
            );
            set("mission-legend-speed", mission.speedMs + " m/s");
            set(
                "mission-legend-rgb",
                mission.overlapH + "% / " + mission.overlapW + "%"
            );
            set(
                "mission-legend-lidar",
                lidar ? mission.lidarOverlapW + "%" : "—"
            );
            set("mission-legend-gsd", gsd);

            const lidarRow = document.getElementById("mission-legend-lidar-row");
            const lidarPtsRow = document.getElementById(
                "mission-legend-lidar-pts-row"
            );
            if (lidarRow) lidarRow.classList.toggle("hidden", !lidar);
            if (lidarPtsRow) lidarPtsRow.classList.toggle("hidden", !lidar);

            if (totals) {
                set(
                    "mission-legend-polygons",
                    totals.plannedCount != null &&
                        totals.plannedCount < totals.polygonCount
                        ? totals.plannedCount +
                              " / " +
                              totals.polygonCount
                        : String(totals.polygonCount || 0)
                );
                if (totals.totalAreaKm2 > 0 || totals.totalAreaHa > 0) {
                    set(
                        "mission-legend-area",
                        typeof window.AEROPLAN_BATCH !== "undefined" &&
                            window.AEROPLAN_BATCH.formatAreaKm2Ha
                            ? window.AEROPLAN_BATCH.formatAreaKm2Ha(
                                  totals.totalAreaKm2,
                                  totals.totalAreaHa
                              )
                            : totals.totalAreaHa.toFixed(1) +
                                  " ha · " +
                                  totals.totalAreaKm2.toFixed(2) +
                                  " km²"
                    );
                } else {
                    set("mission-legend-area", "—");
                }
                set("mission-legend-time", totals.timeLabel || "—");
                set(
                    "mission-legend-images",
                    totals.totalImages > 0
                        ? totals.totalImages.toLocaleString("pt-PT")
                        : "—"
                );
                set(
                    "mission-legend-lidar-pts",
                    lidar ? totals.lidarLabel || "—" : "—"
                );
            }
        }

        window.updateMissionSummaryDisplays = function () {
            const isBatch =
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch();
            const totals =
                typeof window.computeCampaignMissionTotals === "function"
                    ? window.computeCampaignMissionTotals()
                    : null;
            const mission = getDjiPilot2MissionParamsFromDom();
            const altMode = getAltitudeModeLabel(mission.altitudeMode);
            const teaser = document.getElementById("mission-config-teaser");
            if (teaser) {
                teaser.textContent =
                    mission.altitudeM +
                    " m " +
                    altMode +
                    " · " +
                    mission.speedMs +
                    " m/s · RGB " +
                    mission.overlapH +
                    "/" +
                    mission.overlapW +
                    "%" +
                    (profileHasLidar(activeProfile)
                        ? " · LiDAR " + mission.lidarOverlapW + "%"
                        : "") +
                    (isBatch && totals && totals.polygonCount > 1
                        ? " · " + totals.polygonCount + " polígonos"
                        : "");
            }
            const statAreaLabel = document.getElementById("stat-area-label");
            const statImagesLabel = document.getElementById("stat-images-label");
            const statLidarLabel = document.getElementById("stat-lidar-label");
            const campSuffix = isBatch && totals && totals.polygonCount > 1 ? " · campanha" : "";
            if (statAreaLabel) {
                statAreaLabel.textContent = "Área delimitada" + campSuffix;
            }
            if (statImagesLabel) {
                statImagesLabel.textContent = "Total de imagens" + campSuffix;
            }
            if (statLidarLabel) {
                statLidarLabel.textContent = "Pontos LiDAR" + campSuffix;
            }
            const timeEl = document.getElementById("mission-summary-time");
            const imgEl = document.getElementById("mission-summary-images");
            const lidarEl = document.getElementById("mission-summary-lidar");
            const polyEl = document.getElementById("mission-summary-polygons");
            if (totals) {
                if (
                    isBatch &&
                    (totals.totalAreaKm2 > 0 || totals.totalAreaHa > 0)
                ) {
                    updateResAreaUi(totals.totalAreaKm2, totals.totalAreaHa);
                    updateLegendAreaQuantities();
                } else if (!isBatch && totals.totalAreaKm2 > 0) {
                    updateResAreaUi(totals.totalAreaKm2, totals.totalAreaHa);
                }
                if (timeEl) timeEl.textContent = totals.timeLabel || "—";
                if (imgEl) {
                    imgEl.textContent =
                        totals.totalImages > 0
                            ? totals.totalImages.toLocaleString("pt-PT")
                            : "—";
                }
                if (lidarEl) lidarEl.textContent = totals.lidarLabel || "—";
                if (polyEl) {
                    polyEl.textContent =
                        totals.plannedCount != null &&
                        totals.plannedCount < totals.polygonCount
                            ? totals.plannedCount +
                              " / " +
                              totals.polygonCount +
                              " calculados"
                            : String(totals.polygonCount || 0);
                }
                const imgOut = document.getElementById("flight-images");
                const lidarOut = document.getElementById("flight-lidar");
                if (isBatch) {
                    if (imgOut) {
                        imgOut.innerText =
                            totals.totalImages > 0
                                ? totals.totalImages.toLocaleString("pt-PT")
                                : "0";
                    }
                    if (lidarOut) {
                        lidarOut.innerText =
                            totals.lidarLabel && totals.lidarLabel !== "—"
                                ? totals.lidarLabel
                                : "0";
                    }
                } else {
                    if (imgOut && totals.totalImages > 0) {
                        imgOut.innerText = totals.totalImages.toLocaleString("pt-PT");
                    }
                    if (lidarOut && totals.lidarLabel && totals.lidarLabel !== "—") {
                        lidarOut.innerText = totals.lidarLabel;
                    }
                }
            }
            renderMissionConfigLegend();
        };

        window.openMissionConfigDialog = function () {
            const modal = document.getElementById("mission-config-modal");
            if (!modal) return;
            if (typeof window.updateMissionSummaryDisplays === "function") {
                window.updateMissionSummaryDisplays();
            }
            renderMissionConfigLegend();
            modal.classList.remove("hidden");
            modal.setAttribute("aria-hidden", "false");
            document.body.style.overflow = "hidden";
            if (typeof lucide !== "undefined" && lucide.createIcons) {
                lucide.createIcons();
            }
        };

        window.closeMissionConfigDialog = function () {
            const modal = document.getElementById("mission-config-modal");
            if (!modal) return;
            modal.classList.add("hidden");
            modal.setAttribute("aria-hidden", "true");
            document.body.style.overflow = "";
        };

        window.applyMissionConfigDialog = function () {
            if (typeof window.recalculateFlight === "function") {
                window.recalculateFlight();
            }
            if (typeof window.updateMissionSummaryDisplays === "function") {
                window.updateMissionSummaryDisplays();
            }
            window.closeMissionConfigDialog();
        };

        function initMissionConfigDialog() {
            const modal = document.getElementById("mission-config-modal");
            if (!modal) return;
            modal.addEventListener("click", (ev) => {
                if (ev.target === modal) window.closeMissionConfigDialog();
            });
            document.addEventListener("keydown", (ev) => {
                if (
                    ev.key === "Escape" &&
                    modal &&
                    !modal.classList.contains("hidden")
                ) {
                    window.closeMissionConfigDialog();
                }
            });
        }

        window.toggleTool = function(tool) {
            const mapContainer = document.getElementById('map');
            document.getElementById('btn-tool-gcp').classList.remove('active-gcp'); document.getElementById('btn-tool-check').classList.remove('active-check');

            if (currentTool === tool) {
                currentTool = null; mapContainer.classList.remove('map-crosshair');
            } else {
                currentTool = tool; mapContainer.classList.add('map-crosshair');
                document.getElementById(`btn-tool-${tool}`).classList.add(`active-${tool}`);
            }
        }

        function addPoint(lat, lng, type) {
            const isGCP = type === 'GCP'; const prefix = isGCP ? 'GCP-' : 'CHK-';
            const existing = pointsGeoJSON.features.filter(f => f.properties.type === type);
            let maxNum = 0;
            existing.forEach(f => { const num = parseInt(f.properties.name.replace(prefix, '')); if (!isNaN(num) && num > maxNum) maxNum = num; });
            const name = `${prefix}${maxNum + 1}`;
            const ptId = 'pt_' + Date.now() + Math.floor(Math.random() * 1000);
            
            const feat = turf.point([lng, lat], { name: name, type: type, id: ptId });
            pointsGeoJSON.features.push(feat);
            attachPointMarkerFromFeature(feat);
            updatePointCounts();
        }

        window.removePoint = function(id) {
            pointsGeoJSON.features = pointsGeoJSON.features.filter(f => f.properties.id !== id);
            pointsLayerGroup.eachLayer(layer => { if (layer.ptId === id) pointsLayerGroup.removeLayer(layer); });
            updatePointCounts(); map.closePopup();
        };

        window.undoLastPoint = function() {
            if (pointsGeoJSON.features.length === 0) return;
            const lastPt = pointsGeoJSON.features.pop();
            pointsLayerGroup.eachLayer(layer => { if (layer.ptId === lastPt.properties.id) pointsLayerGroup.removeLayer(layer); });
            updatePointCounts();
        };

        function syncControlPointsLayerAndLegend() {
            const total = pointsGeoJSON.features.length;
            const cb = document.getElementById("layer-toggle-points");
            if (total > 0 && cb && !cb.checked) cb.checked = true;
            applyInteractiveMapLayerVisibility();

            const nGcp = pointsGeoJSON.features.filter((f) => f.properties.type === "GCP").length;
            const nChk = pointsGeoJSON.features.filter((f) => f.properties.type === "CHECK").length;
            const block = document.getElementById("legend-control-points-block");
            const rowGcp = document.getElementById("legend-row-gcp");
            const rowCheck = document.getElementById("legend-row-check");
            if (block) {
                if (nGcp + nChk === 0) block.classList.add("hidden");
                else block.classList.remove("hidden");
            }
            if (rowGcp) {
                rowGcp.classList.toggle("hidden", nGcp === 0);
                const el = document.getElementById("legend-gcp-count");
                if (el) el.textContent = nGcp ? String(nGcp) : "";
            }
            if (rowCheck) {
                rowCheck.classList.toggle("hidden", nChk === 0);
                const el = document.getElementById("legend-check-count");
                if (el) el.textContent = nChk ? String(nChk) : "";
            }
        }

        function updatePointCounts() {
            stats.gcpCount = pointsGeoJSON.features.filter(f => f.properties.type === 'GCP').length;
            stats.checkCount = pointsGeoJSON.features.filter(f => f.properties.type === 'CHECK').length;
            document.getElementById('gcp-count').innerText = `${stats.gcpCount} Inseridos`; 
            document.getElementById('check-count').innerText = `${stats.checkCount} Inseridos`;
            syncControlPointsLayerAndLegend();
            if (
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch() &&
                typeof window.refreshBairrosChoroplethDisplay === "function"
            ) {
                clearTimeout(window.__choroplethPtsRefreshTimer);
                window.__choroplethPtsRefreshTimer = setTimeout(function () {
                    window.refreshBairrosChoroplethDisplay({
                        fitMap: false,
                        schedulePreview: false,
                    });
                }, 450);
            }
        }

        window.clearPoints = function() {
            pointsLayerGroup.clearLayers();
            pointsGeoJSON.features = [];
            updatePointCounts();
        }

        window.updateRecommendedPoints = function() {
            const areaKm2 = campaignAreaKm2 > 0 ? campaignAreaKm2 : stats.areaKm2;
            if (!areaKm2) return;
            const profile = document.getElementById('area-profile').value;
            let gcpDensity = profile === 'montanhoso' ? 12 : (profile === 'ondulado' ? 8 : 5);
            document.getElementById('target-gcp').value = Math.max(5, Math.round(areaKm2 * gcpDensity));
            document.getElementById('target-check').value = Math.max(1, Math.round(Math.max(5, Math.round(areaKm2 * gcpDensity)) * 0.3));
        };

        function polygonsFromGeojsonForPointCount(geojson) {
            const polys = [];
            if (!geojson) return polys;
            try {
                turf.flatten(geojson).features.forEach((f) => {
                    if (
                        f.geometry &&
                        (f.geometry.type === "Polygon" ||
                            f.geometry.type === "MultiPolygon")
                    ) {
                        polys.push(f);
                    }
                });
            } catch (_) {}
            return polys;
        }

        function parseCheckPointNumber(name) {
            const m = String(name || "").match(/CHK[-_\s]?(\d+)/i);
            return m ? parseInt(m[1], 10) : null;
        }
        window.parseCheckPointNumber = parseCheckPointNumber;

        /** Pontos CHECK dentro do polígono de um bairro. */
        function getCheckFeaturesInGeojson(geojson) {
            if (!geojson || !pointsGeoJSON.features.length) return [];
            const polys = polygonsFromGeojsonForPointCount(geojson);
            if (!polys.length) return [];
            const out = [];
            pointsGeoJSON.features.forEach((f) => {
                if (!f.properties || f.properties.type !== "CHECK") return;
                try {
                    const pt = turf.point(f.geometry.coordinates);
                    const inside = polys.some((poly) =>
                        turf.booleanPointInPolygon(pt, poly)
                    );
                    if (inside) out.push(f);
                } catch (_) {}
            });
            return out;
        }
        window.getCheckFeaturesInGeojson = getCheckFeaturesInGeojson;

        /** GCP/Check dentro do polígono de um bairro (para mapa coroplético). */
        function countControlPointsInGeojson(geojson) {
            if (!geojson || !pointsGeoJSON.features.length) {
                return { gcp: 0, check: 0, total: 0 };
            }
            const polys = polygonsFromGeojsonForPointCount(geojson);
            if (!polys.length) return { gcp: 0, check: 0, total: 0 };
            let gcp = 0;
            let check = 0;
            pointsGeoJSON.features.forEach((f) => {
                try {
                    const pt = turf.point(f.geometry.coordinates);
                    const inside = polys.some((poly) =>
                        turf.booleanPointInPolygon(pt, poly)
                    );
                    if (!inside) return;
                    if (f.properties.type === "GCP") gcp++;
                    else if (f.properties.type === "CHECK") check++;
                } catch (_) {}
            });
            return { gcp, check, total: gcp + check };
        }
        window.countControlPointsInGeojson = countControlPointsInGeojson;

        window.autoSuggestGCPs = function() {
            const aoiForPts = getAoiFcForControlPoints();
            const polysForPts = getRawPolysForControlPoints();
            if (!aoiForPts || !polysForPts.length) {
                return alert(
                    "Carregue primeiro a área municipal (KML) ou a pasta de bairros para definir a extensão do levantamento antecessor."
                );
            }
            clearPoints();

            let targetGCPs = Math.max(0, parseInt(document.getElementById('target-gcp').value) || 0);
            let targetChecks = Math.max(0, parseInt(document.getElementById('target-check').value) || 0);
            if (targetGCPs + targetChecks === 0) return alert("Defina uma quantidade maior que zero.");

            const bbox = turf.bbox(aoiForPts);
            const candidates = [];
            const stepX = (bbox[2] - bbox[0]) / 80, stepY = (bbox[3] - bbox[1]) / 80;
            const marginX = (bbox[2] - bbox[0]) * 0.02, marginY = (bbox[3] - bbox[1]) * 0.02;

            for(let lng = bbox[0] + marginX; lng <= bbox[2] - marginX; lng += stepX) {
                for(let lat = bbox[1] + marginY; lat <= bbox[3] - marginY; lat += stepY) {
                    const pt = turf.point([lng, lat]);
                    if (polysForPts.some(poly => turf.booleanPointInPolygon(pt, poly))) candidates.push(pt);
                }
            }

            if (candidates.length === 0) candidates.push(turf.centroid(aoiForPts));

            const selected = [];
            let firstIndex = 0, minD = Infinity;
            candidates.forEach((c, i) => {
                let d = turf.distance(c, turf.centroid(aoiForPts));
                if(d < minD) { minD = d; firstIndex = i; }
            });
            
            selected.push(candidates.splice(firstIndex, 1)[0]);

            while(selected.length < (targetGCPs + targetChecks) && candidates.length > 0) {
                let bestIdx = -1, maxMinDist = -1;
                candidates.forEach((c, i) => {
                    let minDistToSelected = Math.min(...selected.map(s => turf.distance(c, s)));
                    if(minDistToSelected > maxMinDist) { maxMinDist = minDistToSelected; bestIdx = i; }
                });
                selected.push(candidates.splice(bestIdx, 1)[0]);
            }

            selected.forEach((pt, index) => addPoint(pt.geometry.coordinates[1], pt.geometry.coordinates[0], index < targetGCPs ? 'GCP' : 'CHECK'));
            if (
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch() &&
                typeof window.refreshBairrosChoroplethDisplay === "function"
            ) {
                window.refreshBairrosChoroplethDisplay({
                    fitMap: false,
                    schedulePreview: true,
                });
            }
        }

        window.exportData = async function(layerType) {
            try {
                const format = document.querySelector('input[name="export_format"]:checked').value;
                let data;
                
                if (layerType === 'aoi') data = aoiFC;
                else if (layerType === 'flight') data = turf.featureCollection(flightLinesGeoJSON.features || []);
                else if (layerType === "points") {
                    const pts = (pointsGeoJSON.features || []).filter((f) => {
                        const t = f.properties && f.properties.type;
                        return t === "GCP" || t === "CHECK";
                    });
                    if (!pts.length) {
                        return alert("Não há pontos GCP ou Check para exportar. Insira ou distribua os pontos primeiro.");
                    }
                    data = turf.featureCollection(
                        pts.map((f) => {
                            const c = turf.clone(f);
                            const p = Object.assign({}, c.properties || {});
                            p.nome = p.name || "";
                            p.tipo = p.type === "CHECK" ? "Check" : "GCP";
                            p.description =
                                (p.type === "CHECK"
                                    ? "Ponto de verificação (Check)"
                                    : "Ponto de controlo (GCP)") +
                                (p.name ? " · " + p.name : "");
                            c.properties = p;
                            return c;
                        })
                    );
                }
                else if (layerType === 'flysafe') {
                    if (window.conflictingGeoZones.length === 0) return alert("Nenhum cone de restrição interceta a área de voo.");
                    data = turf.featureCollection(window.conflictingGeoZones);
                }
                
                if (!data || !data.features || data.features.length === 0) return alert("Não existem dados processados no momento.");

                const fileNames = { 'aoi': 'AeroPlan_AOI', 'flight': 'AeroPlan_Malha_Voo', 'points': 'AeroPlan_GCP_Check', 'flysafe': 'AeroPlan_Cones_Confrontantes' };
                const stamp = new Date().getTime();
                const base = `${fileNames[layerType]}_${stamp}`;
                let blob;
                let filename;

                if (format === "geojson") {
                    blob = new Blob([JSON.stringify(data)], {
                        type: "application/geo+json;charset=utf-8",
                    });
                    filename = base + ".geojson";
                } else {
                    const kmlText = tokml(data, {
                        documentName: fileNames[layerType],
                        name: "nome",
                    });
                    if (format === "kmz") {
                        if (typeof JSZip === "undefined") {
                            throw new Error("JSZip indisponível. Recarregue a página (F5).");
                        }
                        const zip = new JSZip();
                        zip.file("doc.kml", kmlText);
                        blob = await zip.generateAsync({
                            type: "blob",
                            compression: "DEFLATE",
                        });
                        filename = base + ".kmz";
                    } else {
                        blob = new Blob([kmlText], {
                            type: "application/vnd.google-earth.kml+xml;charset=utf-8",
                        });
                        filename = base + ".kml";
                    }
                }

                const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
                a.download = filename;
                document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(a.href);
            } catch(e) { alert("Erro ao empacotar ficheiro" + (e && e.message ? ": " + e.message : ".")); }
        }

        function sanitizeGpkgFilenamePart(name) {
            return String(name || "area")
                .replace(/[\\/:*?"<>|]/g, "")
                .replace(/\s+/g, "_")
                .slice(0, 48);
        }

        window.exportGpkgAeroPlan = async function () {
            if (!aoiFC || !aoiFC.features.length) {
                alert("Carregue e processe um polígono de área de voo.");
                return;
            }
            if (typeof exportAeroPlanGpkg !== "function") {
                alert("Biblioteca GeoPackage indisponível. Confirme sql-wasm.js e gpkg_export.js no projeto.");
                return;
            }
            const overlay = document.getElementById("export-msg");
            const statusEl = document.getElementById("export-status-text");
            if (overlay) {
                overlay.style.display = "flex";
                if (statusEl) statusEl.innerText = "A gerar GeoPackage (.gpkg) para SIG…";
            }
            try {
                if (
                    typeof proj4 === "undefined" ||
                    typeof transformFeatureToSirgasUtm !== "function" ||
                    typeof computeSirgasUtmForLngLat !== "function" ||
                    typeof projectSirgasUtmEn !== "function"
                ) {
                    alert("Carregue proj4 e sirgas_utm.js para exportar em SIRGAS2000 UTM.");
                    return;
                }
                recalculateFlight();
                computeAirportConeOverlapAndHighlight();
                refreshStatsSirgasUtm();
                const meta = computeSirgasUtmForLngLat(stats.centroidLng, stats.centroidLat);
                if (!meta) {
                    alert("Não foi possível determinar a zona UTM a partir do centróide do polígono.");
                    return;
                }
                const tf = (f) => transformFeatureToSirgasUtm(f, proj4, meta);
                const customSrsId =
                    meta.epsg != null ? meta.epsg : 98000000 + meta.zone * 2 + (meta.south ? 1 : 0);
                const spatialRef = {
                    srsId: customSrsId,
                    organization: meta.epsg != null ? "EPSG" : "AEROPLAN",
                    organizationCoordsysId: meta.epsg != null ? meta.epsg : customSrsId,
                    definition: meta.wkt,
                    description: meta.crsLabel,
                };

                const airportConesFull = [];
                const coneAoiIntersections = [];
                if (window.airportConePolys && window.airportConePolys.length) {
                    window.airportConePolys.forEach((cone, idx) => {
                        const modId = String(idx + 1);
                        const hits = coneFeatureIntersectsAoi(cone);
                        const full = turf.clone(cone);
                        full.properties = {
                            modulo_id: modId,
                            intersecta_aoi: hits ? "sim" : "nao",
                            prisma_graus: "8.5",
                            fonte: "Modelo cone aproximacao DJI/OSM (AeroPlan)",
                        };
                        airportConesFull.push(full);
                        if (!hits) return;
                        const mergedInter = mergeConeAoiIntersectionGeom(cone);
                        if (!mergedInter) return;
                        const km2 = turf.area(mergedInter) / 1e6;
                        if (km2 < 1e-10) return;
                        const interFeat = turf.clone(mergedInter);
                        interFeat.properties = {
                            modulo_id: modId,
                            area_km2: km2.toFixed(6),
                            area_ha: (km2 * 100).toFixed(4),
                            pct_area_voo:
                                stats.areaKm2 > 0 ? ((km2 / stats.areaKm2) * 100).toFixed(4) : "",
                            prisma_graus: "8.5",
                            aerodromo_ref: stats.nearestAirportName || "",
                            fonte: "Intersecao area de voo com modulo de cone (AeroPlan)",
                        };
                        coneAoiIntersections.push(interFeat);
                    });
                }

                let airportReferencePoint = null;
                if (
                    stats.nearestAirportLat != null &&
                    stats.nearestAirportLon != null &&
                    !Number.isNaN(stats.nearestAirportLat) &&
                    !Number.isNaN(stats.nearestAirportLon)
                ) {
                    airportReferencePoint = {
                        type: "Feature",
                        geometry: {
                            type: "Point",
                            coordinates: [stats.nearestAirportLon, stats.nearestAirportLat],
                        },
                        properties: {
                            nome: stats.nearestAirportName || "",
                            dist_centroide_km:
                                stats.nearestAirportDist != null
                                    ? stats.nearestAirportDist.toFixed(3)
                                    : "",
                            lon_wgs84: String(stats.nearestAirportLon),
                            lat_wgs84: String(stats.nearestAirportLat),
                        },
                    };
                }

                let overlapMerged = getConeAoiOverlapMergedFeature();
                if (overlapMerged && overlapMerged.geometry) {
                    overlapMerged = turf.clone(overlapMerged);
                    const pct =
                        stats.areaKm2 > 0 && stats.coneOverlapKm2 != null
                            ? ((stats.coneOverlapKm2 / stats.areaKm2) * 100).toFixed(4)
                            : "";
                    overlapMerged.properties = {
                        area_km2: stats.coneOverlapKm2 != null ? String(stats.coneOverlapKm2) : "",
                        area_ha: stats.coneOverlapHa != null ? String(stats.coneOverlapHa) : "",
                        pct_area_voo: pct,
                    };
                } else overlapMerged = null;

                const conflictZones = (window.conflictingGeoZones || []).map((f) => {
                    const c = turf.clone(f);
                    delete c.key;
                    const p = Object.assign({}, c.properties || {});
                    if (p.aerodromo_ref == null && p.aeronaveutica != null) p.aerodromo_ref = String(p.aeronaveutica);
                    c.properties = p;
                    return c;
                });

                const rbmcBaselines = [];
                if (
                    stats.centroidLat != null &&
                    stats.centroidLng != null &&
                    window.activeRBMCs &&
                    window.activeRBMCs.length
                ) {
                    window.activeRBMCs.forEach((b) => {
                        const e0 = projectSirgasUtmEn(b.lon, b.lat, meta.zone, meta.south);
                        const e1 = projectSirgasUtmEn(
                            stats.centroidLng,
                            stats.centroidLat,
                            meta.zone,
                            meta.south
                        );
                        if (!e0 || !e1) return;
                        rbmcBaselines.push({
                            type: "Feature",
                            geometry: {
                                type: "LineString",
                                coordinates: [
                                    [e0.east, e0.north],
                                    [e1.east, e1.north],
                                ],
                            },
                            properties: {
                                codigo_estacao: b.code || "",
                                dist_km: b.distKm != null ? String(Number(b.distKm).toFixed(3)) : "",
                            },
                        });
                    });
                }

                const rbmcStationFeaturesProjected = (window.activeRBMCs || [])
                    .map((b) => {
                        const en = projectSirgasUtmEn(b.lon, b.lat, meta.zone, meta.south);
                        if (!en) return null;
                        return {
                            type: "Feature",
                            geometry: { type: "Point", coordinates: [en.east, en.north] },
                            properties: {
                                codigo: b.code || "",
                                nome: b.name || "",
                                dist_km: b.distKm != null ? String(Number(b.distKm).toFixed(3)) : "",
                                fonte_catalogo: b.sourceNote || "",
                                rede: b.networkId || "rbmc",
                                mountpoint: b.mountpoint || b.code || "",
                                caster: b.casterHost || "",
                            },
                        };
                    })
                    .filter(Boolean);

                let centroidFeature = null;
                if (stats.centroidLat != null && stats.centroidLng != null) {
                    const cen = projectSirgasUtmEn(
                        stats.centroidLng,
                        stats.centroidLat,
                        meta.zone,
                        meta.south
                    );
                    if (cen) {
                        centroidFeature = {
                            type: "Feature",
                            geometry: { type: "Point", coordinates: [cen.east, cen.north] },
                            properties: {
                                rotulo: "Centróide polígono de voo",
                                lon_wgs84: String(stats.centroidLng),
                                lat_wgs84: String(stats.centroidLat),
                            },
                        };
                    }
                }

                const droneSelect = document.getElementById("drone-profile");
                const droneLabel = droneSelect ? droneSelect.options[droneSelect.selectedIndex].text : "";

                const metrics = [];
                const addM = (k, v) =>
                    metrics.push({ k, v: v === null || v === undefined ? "" : String(v) });
                addM("produtor", "AeroPlan — Planeamento fotogrametrico");
                addM("exportado_utc", new Date().toISOString());
                addM(
                    "sistema_referencia",
                    meta.crsLabel + (meta.epsg != null ? " · EPSG:" + meta.epsg : "") + " · geometrias em metros (E,N)"
                );
                addM("utm_zona", String(meta.zone) + (meta.south ? "S" : "N"));
                addM("centroide_utm_e_m", stats.sirgasUtmE != null ? stats.sirgasUtmE.toFixed(3) : "");
                addM("centroide_utm_n_m", stats.sirgasUtmN != null ? stats.sirgasUtmN.toFixed(3) : "");
                addM("ficheiro_poligono_origem", stats.filename || "");
                addM("area_delimitada_km2", stats.areaKm2 != null ? stats.areaKm2.toFixed(4) : "");
                addM("area_delimitada_ha", stats.areaHa != null ? stats.areaHa.toFixed(4) : "");
                addM("distancia_linear_malha_km", stats.distanceKm != null ? stats.distanceKm.toFixed(3) : "");
                addM("num_faixas_voo", String(stats.numLines || 0));
                addM("total_imagens_est", String(stats.imagesCount || 0));
                addM("pontos_lidar_estimado", String(stats.lidarPoints || "0"));
                addM(
                    "gsd_cm",
                    document.getElementById("flight-gsd") ? document.getElementById("flight-gsd").innerText : ""
                );
                addM("gcp_num", String(stats.gcpCount || 0));
                addM("check_num", String(stats.checkCount || 0));
                addM("aerodromo_referencia", stats.nearestAirportName || "");
                addM("dist_aerodromo_km", stats.nearestAirportDist != null ? stats.nearestAirportDist.toFixed(2) : "");
                addM("risco_geozone", stats.airspaceMsg || "");
                addM("sobreposicao_cone_aoi_km2", stats.coneOverlapKm2 != null ? String(stats.coneOverlapKm2) : "");
                addM("sobreposicao_cone_aoi_ha", stats.coneOverlapHa != null ? String(stats.coneOverlapHa) : "");
                addM("perfil_aeronave", droneLabel);
                addM("altitude_planeada_m", document.getElementById("flight-alt") ? document.getElementById("flight-alt").value : "");
                addM("sobreposicao_frontal_pct", document.getElementById("flight-front") ? document.getElementById("flight-front").value : "");
                addM("sobreposicao_lateral_pct", document.getElementById("flight-lat") ? document.getElementById("flight-lat").value : "");
                addM("velocidade_ms", document.getElementById("drone-speed") ? document.getElementById("drone-speed").value : "");
                addM("municipio", stats.pdfMunicipio || "");
                addM("uf", stats.pdfUf || "");

                const blob = await exportAeroPlanGpkg({
                    spatialRef,
                    turfBbox: (f) => turf.bbox(f),
                    sourceFilename: stats.filename || "",
                    areaKm2: stats.areaKm2,
                    areaHa: stats.areaHa,
                    aoiFeatures: aoiFC.features.map(tf).filter(Boolean),
                    flightLines: flightLinesGeoJSON.features.map(tf).filter(Boolean),
                    controlPoints: pointsGeoJSON.features
                        .map((f) => {
                            const c = turf.clone(f);
                            c.properties = {
                                nome: (f.properties && f.properties.name) || "",
                                tipo: (f.properties && f.properties.type) || "",
                            };
                            return tf(c);
                        })
                        .filter(Boolean),
                    airportConesFull: airportConesFull.map(tf).filter(Boolean),
                    coneAoiIntersections: coneAoiIntersections.map(tf).filter(Boolean),
                    airportReferencePoint: airportReferencePoint ? tf(airportReferencePoint) : null,
                    coneOverlapMerged: overlapMerged ? tf(overlapMerged) : null,
                    conflictZones: conflictZones.map(tf).filter(Boolean),
                    rbmcStations: [],
                    rbmcStationFeaturesProjected,
                    rbmcBaselines,
                    centroidFeature,
                    metrics,
                });

                const a = document.createElement("a");
                a.href = URL.createObjectURL(blob);
                a.download = `AeroPlan_Projeto_SIG_${sanitizeGpkgFilenamePart(stats.filename)}_${Date.now()}.gpkg`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(a.href);
            } catch (e) {
                console.error(e);
                alert("Erro ao gerar GeoPackage: " + (e.message || e));
            } finally {
                if (overlay) overlay.style.display = "none";
            }
        };

        function sanitizePdfFilenamePart(str, maxLen) {
            const s = String(str || "")
                .replace(/[\\/:*?"<>|]/g, "")
                .replace(/\s+/g, "_")
                .replace(/_+/g, "_")
                .trim();
            return (s || "Local").slice(0, maxLen || 48);
        }

        function buildPdfDownloadFilename() {
            const now = new Date();
            const dataGeracao = now
                .toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" })
                .replace(/\//g, "-");
            const mun = sanitizePdfFilenamePart(stats.pdfMunicipio);
            const uf = stats.pdfUf ? sanitizePdfFilenamePart(stats.pdfUf, 4) : "";
            const blocoLocal = uf ? `${mun}_${uf}` : mun;
            return `AeroPlan_Plano_${blocoLocal}_${dataGeracao}.pdf`;
        }

        function buildClimatePdfDownloadFilename() {
            const now = new Date();
            const dataGeracao = now
                .toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" })
                .replace(/\//g, "-");
            const mun = sanitizePdfFilenamePart(stats.pdfMunicipio);
            const uf = stats.pdfUf ? sanitizePdfFilenamePart(stats.pdfUf, 4) : "";
            const blocoLocal = uf ? `${mun}_${uf}` : mun;
            return `AeroPlan_Clima_${blocoLocal}_${dataGeracao}.pdf`;
        }

        function escapeHtmlPdf(s) {
            if (s == null || s === undefined) return "";
            return String(s)
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;");
        }

        const PDF_EXPORT_MARGINS_MM = [8, 10, 8, 10];
        const PDF_HTML2CANVAS_SCALE = 2;
        const PDF_MAP_CAPTURE_SCALE = 3;
        const PDF_MAP_JPEG_QUALITY = 0.96;

        function hidePdfMapOverlays() {
            const selectors = [
                "#legend-panel",
                "#mission-config-legend",
                ".north-arrow",
                ".loc-map-toolbar",
                ".loc-title-box",
                "#voo-legend-box",
                "#map-layers-panel",
                ".basemap-control",
                "#map-process-overlay",
                "#choropleth-export-overlay",
            ];
            const hidden = [];
            selectors.forEach((sel) => {
                document.querySelectorAll(sel).forEach((el) => {
                    hidden.push({
                        el,
                        visibility: el.style.visibility,
                        display: el.style.display,
                    });
                    el.style.visibility = "hidden";
                    el.style.display = "none";
                });
            });
            return hidden;
        }

        function restorePdfMapOverlays(hidden) {
            (hidden || []).forEach(({ el, visibility, display }) => {
                el.style.visibility = visibility;
                el.style.display = display;
            });
        }

        async function waitForBaseTilesQuietApp(extraMs) {
            const settleMs = typeof extraMs === "number" ? extraMs : 900;
            await new Promise((r) => map.whenReady(r));
            await new Promise((r) =>
                requestAnimationFrame(() => requestAnimationFrame(r))
            );
            const tileLayers = [];
            map.eachLayer((ly) => {
                if (ly instanceof L.TileLayer) tileLayers.push(ly);
            });
            if (!tileLayers.length) {
                await new Promise((r) => setTimeout(r, Math.max(900, settleMs)));
                return;
            }
            await new Promise((resolve) => {
                let pending = tileLayers.length;
                let finished = false;
                const finish = () => {
                    if (finished) return;
                    finished = true;
                    setTimeout(resolve, settleMs);
                };
                tileLayers.forEach((ly) => {
                    try {
                        ly.redraw();
                    } catch (_) {}
                    ly.once("load", () => {
                        pending--;
                        if (pending <= 0) finish();
                    });
                });
                setTimeout(finish, 9000);
            });
        }

        async function runMapViewThenSettleApp(runViewChange, maxMs) {
            const cap = maxMs != null ? maxMs : 2800;
            await new Promise((r) => map.whenReady(r));
            await new Promise((resolve) => {
                let done = false;
                const finish = () => {
                    if (done) return;
                    done = true;
                    resolve();
                };
                map.once("moveend", finish);
                try {
                    runViewChange();
                } catch (_) {
                    setTimeout(finish, 0);
                    return;
                }
                setTimeout(finish, cap);
            });
            await new Promise((r) =>
                requestAnimationFrame(() => requestAnimationFrame(r))
            );
        }

        /** Captura só o elemento #map — alta resolução, sem legenda/toolbar (legível no A4). */
        async function captureHighResMapForPdf(bounds, opts) {
            opts = opts || {};
            const mapEl = document.getElementById("map");
            if (!mapEl || !map) throw new Error("Mapa indisponível");
            const hidden = hidePdfMapOverlays();
            try {
                if (bounds && bounds.isValid && bounds.isValid()) {
                    const mapEl = document.getElementById("map");
                    const pad =
                        opts.padding != null
                            ? opts.padding
                            : Math.max(
                                  36,
                                  Math.round(
                                      Math.min(
                                          mapEl?.offsetWidth || 400,
                                          mapEl?.offsetHeight || 300
                                      ) * 0.06
                                  )
                              );
                    await runMapViewThenSettleApp(() => {
                        map.invalidateSize();
                        map.fitBounds(bounds, {
                            padding: [pad, pad],
                            maxZoom: opts.maxZoom != null ? opts.maxZoom : 17,
                            animate: false,
                        });
                    }, opts.timeoutMs || 3200);
                    await waitForBaseTilesQuietApp(opts.tileSettleMs || 1100);
                }
                map.invalidateSize();
                await new Promise((r) => setTimeout(r, 350));
                const scale = opts.scale || PDF_MAP_CAPTURE_SCALE;
                const canvas = await html2canvas(mapEl, {
                    useCORS: true,
                    allowTaint: true,
                    scale,
                    backgroundColor: "#010409",
                    logging: false,
                    imageTimeout: 25000,
                    letterRendering: true,
                    width: mapEl.offsetWidth,
                    height: mapEl.offsetHeight,
                    windowWidth: mapEl.offsetWidth,
                    windowHeight: mapEl.offsetHeight,
                });
                let out = canvas;
                const maxSide = opts.maxPixelSide || 2000;
                if (canvas.width > maxSide || canvas.height > maxSide) {
                    const ratio = Math.min(
                        maxSide / canvas.width,
                        maxSide / canvas.height
                    );
                    const c2 = document.createElement("canvas");
                    c2.width = Math.max(1, Math.round(canvas.width * ratio));
                    c2.height = Math.max(1, Math.round(canvas.height * ratio));
                    const ctx = c2.getContext("2d");
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = "high";
                    ctx.drawImage(canvas, 0, 0, c2.width, c2.height);
                    out = c2;
                }
                return {
                    dataUrl: out.toDataURL("image/jpeg", PDF_MAP_JPEG_QUALITY),
                    pixelW: out.width,
                    pixelH: out.height,
                };
            } finally {
                restorePdfMapOverlays(hidden);
            }
        }

        function getPdfContentWidthPx() {
            const ml = PDF_EXPORT_MARGINS_MM[3];
            const mr = PDF_EXPORT_MARGINS_MM[1];
            return Math.round(((210 - ml - mr) / 25.4) * 96);
        }

        async function waitPdfImages(root) {
            const imgs = root.querySelectorAll("img");
            if (!imgs.length) return;
            await Promise.all(
                Array.from(imgs).map(
                    (img) =>
                        new Promise((resolve) => {
                            if (img.complete && img.naturalWidth > 0) {
                                resolve();
                                return;
                            }
                            const done = () => resolve();
                            img.addEventListener("load", done, { once: true });
                            img.addEventListener("error", done, { once: true });
                            setTimeout(done, 10000);
                        })
                )
            );
        }

        /** Cada .pdf-chunk directo de .pdf-root vira um mini-PDF; depois funde-se tudo (evita cortes a meio). */
        function planPdfExportSegments(root) {
            const styleEl = root.querySelector(":scope > style");
            const styleText = styleEl ? styleEl.textContent : "";
            const segments = [];
            let buf = [];
            function flush() {
                if (!buf.length) return;
                segments.push(buf.join(""));
                buf = [];
            }
            Array.from(root.children).forEach((child) => {
                if (child.tagName === "STYLE") return;
                if (child.classList.contains("pdf-chunk")) {
                    flush();
                    segments.push(child.outerHTML);
                } else {
                    buf.push(child.outerHTML);
                }
            });
            flush();
            if (!segments.length) {
                const inner = Array.from(root.children)
                    .filter((c) => c.tagName !== "STYLE")
                    .map((c) => c.outerHTML)
                    .join("");
                if (inner) segments.push(inner);
            }
            return { segments, styleText };
        }

        function wrapPdfSegmentHtml(innerHtml, styleText) {
            const w = getPdfContentWidthPx();
            const base =
                "box-sizing:border-box;width:" +
                w +
                "px;max-width:" +
                w +
                "px;margin:0;padding:10px 12px 16px;background:#ffffff;color:#0f172a;font-family:'Segoe UI',system-ui,sans-serif;font-size:10px;line-height:1.45;";
            return (
                '<div class="pdf-root pdf-segment" style="' +
                base +
                '">' +
                (styleText
                    ? '<style type="text/css">' + styleText + "</style>"
                    : "") +
                innerHtml +
                '<div aria-hidden="true" style="height:8px;"></div></div>'
            );
        }

        function getHtml2pdfRenderOpts(filename, canvasExtra) {
            canvasExtra = canvasExtra || {};
            return {
                margin: PDF_EXPORT_MARGINS_MM,
                filename: filename || "documento.pdf",
                image: { type: "jpeg", quality: 0.92 },
                html2canvas: Object.assign(
                    {
                        scale: PDF_HTML2CANVAS_SCALE,
                        useCORS: true,
                        letterRendering: true,
                        logging: false,
                        scrollY: 0,
                        scrollX: 0,
                        backgroundColor: "#ffffff",
                    },
                    canvasExtra
                ),
                pagebreak: {
                    mode: ["css", "legacy"],
                    avoid: [".pdf-keep", ".pdf-clima-day-card", "tr"],
                },
                jsPDF: {
                    unit: "mm",
                    format: "a4",
                    orientation: "portrait",
                    compress: true,
                },
            };
        }

        function getJsPdfConstructor() {
            return window.jspdf && window.jspdf.jsPDF ? window.jspdf.jsPDF : null;
        }

        function loadImageDimensionsApp(dataUrl) {
            return new Promise((resolve, reject) => {
                const img = new Image();
                img.onload = () =>
                    resolve({
                        width: img.naturalWidth || img.width,
                        height: img.naturalHeight || img.height,
                    });
                img.onerror = () => reject(new Error("Falha ao ler imagem"));
                img.src = dataUrl;
            });
        }

        function calcPdfImageBoxApp(imgW, imgH, maxW, maxH) {
            if (!imgW || !imgH) return { w: maxW, h: maxH * 0.65 };
            const ratio = imgW / imgH;
            let w = maxW;
            let h = w / ratio;
            if (h > maxH) {
                h = maxH;
                w = h * ratio;
            }
            return { w, h };
        }

        function pdfRoundedRect(pdf, x, y, w, h, rx, ry, style) {
            if (typeof pdf.roundedRect === "function") {
                pdf.roundedRect(x, y, w, h, rx, ry, style);
            } else {
                pdf.rect(x, y, w, h, style);
            }
        }

        async function captureLocationInsetForPdf(lat, lng) {
            if (lat == null || lng == null || !map) return null;
            const hidden = hidePdfMapOverlays();
            let tempMarker = null;
            try {
                await runMapViewThenSettleApp(() => {
                    map.invalidateSize();
                    const z = lat < -20 ? 5 : lat < -10 ? 6 : 7;
                    map.setView([lat, lng], z, { animate: false });
                }, 2800);
                tempMarker = L.circleMarker([lat, lng], {
                    radius: 9,
                    color: "#991b1b",
                    fillColor: "#ef4444",
                    fillOpacity: 1,
                    weight: 2.5,
                }).addTo(map);
                await waitForBaseTilesQuietApp(950);
                await new Promise((r) => setTimeout(r, 280));
                return await captureHighResMapForPdf(null, {
                    scale: 2.8,
                    maxPixelSide: 900,
                    tileSettleMs: 800,
                });
            } finally {
                if (tempMarker) {
                    try {
                        map.removeLayer(tempMarker);
                    } catch (_) {}
                }
                restorePdfMapOverlays(hidden);
            }
        }

        function getAoiPolygonRawName() {
            if (rawAOIFeatures && rawAOIFeatures.length) {
                const props = rawAOIFeatures[0].properties || {};
                const candidates = [
                    props.name,
                    props.Name,
                    props.nome,
                    props.Nome,
                    props.description,
                ];
                for (const c of candidates) {
                    if (c != null && String(c).trim()) {
                        return String(c).trim();
                    }
                }
            }
            return String(stats.filename || "Área de levantamento").replace(
                /\.(kml|kmz)$/i,
                ""
            );
        }

        /** Nome legível a partir do Placemark KML ou do ficheiro (ex.: orla-ipojuca-flighthub2 → Orla Ipojuca). */
        function formatAoiDisplayName(raw) {
            let s = String(raw || "").trim();
            if (!s) return "Área de levantamento";
            s = s.replace(/\.(kml|kmz)$/i, "");
            s = s.replace(
                /[-_\s]+(flighthub\s*\d*|flight\s*hub\s*\d*|dji|pilot\s*\d*|mission|polygon|poligono|area|aoi|kml|kmz|waypoint\s*mission)$/gi,
                ""
            );
            s = s.replace(/[-_+.]+/g, " ").replace(/\s+/g, " ").trim();
            const smallWords = new Set([
                "de", "da", "do", "das", "dos", "e", "em", "na", "no", "nas", "nos",
            ]);
            s = s
                .split(" ")
                .map((word, i) => {
                    if (!word) return "";
                    const upper = word.toUpperCase();
                    if (upper.length === 2 && /^[A-Z]{2}$/.test(upper)) return upper;
                    const lower = word.toLowerCase();
                    if (i > 0 && smallWords.has(lower)) return lower;
                    return lower.charAt(0).toUpperCase() + lower.slice(1);
                })
                .join(" ");
            return s || "Área de levantamento";
        }

        function formatPdfCountPt(value) {
            const n = Number(String(value || "").replace(/[^\d]/g, ""));
            if (!n) return String(value || "—");
            return n.toLocaleString("pt-PT");
        }

        function getAoiGeographicExtremities() {
            if (!aoiFC) return null;
            try {
                const bb = turf.bbox(aoiFC);
                return {
                    swLat: bb[1],
                    swLng: bb[0],
                    neLat: bb[3],
                    neLng: bb[2],
                };
            } catch (_) {
                return null;
            }
        }

        function formatExtremitiesLine(ext) {
            if (!ext) return "";
            const f = (v) => Number(v).toFixed(5) + "°";
            return (
                `SW ${f(ext.swLat)}, ${f(ext.swLng)} · NE ${f(ext.neLat)}, ${f(ext.neLng)}`
            );
        }

        function buildPlanoVooTrNarrative(d) {
            const intro =
                "Obedecendo as especificações do Termo de Referência, quanto aos recobrimentos longitudinal e lateral, GSD e parâmetros de aquisição, o plano de voo foi elaborado considerando:";
            const janela =
                typeof getOpsWindowBlocksLabel === "function"
                    ? getOpsWindowBlocksLabel()
                    : "08:00–12:00 e 13:00–15:00";
            const diasTxt =
                d.estDays && d.estDays !== "—"
                    ? `, cerca de ${d.estDays} dia(s) completos considerando a janela de voo (${janela})`
                    : "";
            return [
                intro,
                `• Altura de voo = ${d.alt} m AGL; sobreposição frontal = ${d.front}%; sobreposição lateral = ${d.side}%;`,
                `• Quantidade de imagens estimadas = ${d.images}; tempo total estimado de voo = ${d.estTime}${diasTxt};`,
                `• GSD ${d.gsd} cm/px ou melhor; sistema de referência ${d.crs}${d.utmZona ? " (UTM " + d.utmZona + ")" : ""}${d.extremities ? ", com coordenadas geográficas nas extremidades (" + d.extremities + ")" : ""};`,
                `• Margem de ${d.margin} m além dos limites da área, garantindo duas ou mais imagens para além dos extremos delimitados.`,
            ];
        }

        function drawPdfWrappedParagraph(pdf, x, y, w, lines, fontSize, lineHeight) {
            let ly = y;
            const fs = fontSize || 7;
            const lh = lineHeight || 3.5;
            pdf.setFont("helvetica", "normal");
            pdf.setFontSize(fs);
            pdf.setTextColor(51, 65, 85);
            (lines || []).forEach((para) => {
                pdf.splitTextToSize(String(para), w).forEach((ln) => {
                    pdf.text(ln, x, ly);
                    ly += lh;
                });
                ly += 1;
            });
            return ly;
        }

        function collectPlanoLocalizacaoPdfData() {
            const droneSel = document.getElementById("drone-profile");
            const droneName = droneSel
                ? droneSel.options[droneSel.selectedIndex].text
                : activeProfile.name;
            const droneShort = String(droneName).split("(")[0].trim();
            const polygonName = formatAoiDisplayName(getAoiPolygonRawName());
            const locality =
                stats.pdfMunicipio && stats.pdfUf
                    ? `${stats.pdfMunicipio} — ${stats.pdfUf}`
                    : stats.pdfMunicipio || null;
            const subtitle =
                locality &&
                locality.toLowerCase() !== polygonName.toLowerCase()
                    ? locality
                    : "";
            const ext = getAoiGeographicExtremities();
            const utmZona =
                stats.sirgasUtmZone != null
                    ? String(stats.sirgasUtmZone) +
                      (stats.sirgasUtmSouth ? "S" : "N")
                    : "";
            const data = {
                title: polygonName,
                subtitle,
                locality,
                drone: droneShort,
                alt: document.getElementById("flight-alt")?.value || "—",
                front: document.getElementById("flight-front")?.value || "—",
                side: document.getElementById("flight-lat")?.value || "—",
                margin: document.getElementById("flight-margin")?.value || "—",
                gsd: document.getElementById("flight-gsd")?.innerText || "—",
                images: formatPdfCountPt(
                    document.getElementById("flight-images")?.innerText
                ),
                estTime: document.getElementById("est-time")?.innerText || "—",
                estDays: document.getElementById("est-days")?.innerText || "—",
                schedule:
                    document.getElementById("schedule-text")?.innerText ||
                    stats.scheduleText ||
                    "—",
                areaKm2: stats.areaKm2,
                areaHa: stats.areaHa,
                crs: stats.sirgasCrsLabel || "SIRGAS2000",
                utmZona,
                extremities: formatExtremitiesLine(ext),
                generated: new Date().toLocaleDateString("pt-PT"),
            };
            data.narrative = buildPlanoVooTrNarrative(data);
            return data;
        }

        function drawPdfPanelBox(pdf, x, y, w, h, title, fillRgb) {
            const [fr, fg, fb] = fillRgb || [248, 250, 252];
            pdf.setDrawColor(203, 213, 225);
            pdf.setFillColor(fr, fg, fb);
            pdf.setLineWidth(0.25);
            pdf.rect(x, y, w, h, "FD");
            pdf.setFillColor(0, 68, 129);
            pdf.rect(x, y, w, 5.5, "F");
            pdf.setFont("helvetica", "bold");
            pdf.setFontSize(6.5);
            pdf.setTextColor(255, 255, 255);
            pdf.text(String(title).toUpperCase(), x + 2, y + 3.8);
        }

        function drawPdfPanelLines(pdf, x, y, w, lines, startY) {
            let ly = startY != null ? startY : y + 8;
            pdf.setFont("helvetica", "normal");
            pdf.setFontSize(6.8);
            pdf.setTextColor(51, 65, 85);
            (lines || []).forEach((line) => {
                const parts = pdf.splitTextToSize(String(line), w - 4);
                parts.forEach((ln) => {
                    pdf.text(ln, x + 2, ly);
                    ly += 3.2;
                });
            });
            return ly;
        }

        function drawPdfNorthArrow(pdf, cx, cy, size) {
            const s = size || 8;
            pdf.setDrawColor(15, 23, 42);
            pdf.setFillColor(15, 23, 42);
            pdf.triangle(cx, cy - s, cx - s * 0.38, cy + s * 0.55, cx + s * 0.38, cy + s * 0.55, "FD");
            pdf.setFont("helvetica", "bold");
            pdf.setFontSize(7);
            pdf.setTextColor(15, 23, 42);
            pdf.text("N", cx - 1.6, cy - s - 1.2);
        }

        function estimateScaleBarMeters(mapBounds, mapWidthMm) {
            if (!mapBounds || !mapBounds.isValid() || !mapWidthMm) {
                return { meters: 1000, barMm: 24 };
            }
            try {
                const sw = mapBounds.getSouthWest();
                const ne = mapBounds.getNorthEast();
                const lat = (sw.lat + ne.lat) / 2;
                const widthM =
                    turf.distance([sw.lng, lat], [ne.lng, lat], {
                        units: "kilometers",
                    }) * 1000;
                const mPerMm = widthM / mapWidthMm;
                const targets = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000];
                let best = targets[0];
                for (const t of targets) {
                    const barMm = t / mPerMm;
                    if (barMm >= 18 && barMm <= 42) {
                        best = t;
                        break;
                    }
                    if (t / mPerMm <= 42) best = t;
                }
                return { meters: best, barMm: best / mPerMm };
            } catch (_) {
                return { meters: 1000, barMm: 20 };
            }
        }

        function drawPdfScaleBar(pdf, x, y, barMm, meters) {
            pdf.setDrawColor(15, 23, 42);
            pdf.setFillColor(15, 23, 42);
            pdf.setLineWidth(0.35);
            pdf.rect(x, y, barMm, 2.2, "FD");
            pdf.setFillColor(255, 255, 255);
            pdf.rect(x + barMm / 2, y, barMm / 2, 2.2, "F");
            pdf.setFont("helvetica", "bold");
            pdf.setFontSize(6);
            pdf.setTextColor(15, 23, 42);
            const label =
                meters >= 1000
                    ? `${meters / 1000} km`
                    : `${meters} m`;
            pdf.text(label, x, y - 1.2);
        }

        /** Plano de localização — A4 paisagem, mapa nítido + painéis (estilo folha técnica). */
        async function renderSingleAoiPlanoPdfJs(mapCapture, insetCapture) {
            const mapImgDataUrl =
                typeof mapCapture === "string"
                    ? mapCapture
                    : mapCapture?.dataUrl;
            const insetDataUrl = insetCapture?.dataUrl || null;
            const presetDims =
                mapCapture?.pixelW && mapCapture?.pixelH
                    ? { width: mapCapture.pixelW, height: mapCapture.pixelH }
                    : null;
            const JsPDF = getJsPdfConstructor();
            if (!JsPDF) {
                throw new Error(
                    "jsPDF não carregado. Recarregue a página (F5)."
                );
            }
            const pdf = new JsPDF({
                unit: "mm",
                format: "a4",
                orientation: "landscape",
                compress: true,
            });
            const d = collectPlanoLocalizacaoPdfData();
            const logoData = await resolveAeroPlanLogoSrcForPdf();
            const margin = 7;
            const pageW = pdf.internal.pageSize.getWidth();
            const pageH = pdf.internal.pageSize.getHeight();
            const headerH = 20;
            const footerH = 7;
            const bottomH = 38;
            const sidebarW = 78;
            const gap = 3;
            const figCaptionH = 5;

            pdf.setFillColor(0, 68, 129);
            pdf.rect(0, 0, pageW, headerH, "F");
            let titleX = margin;
            if (logoData) {
                pdf.addImage(logoData, "PNG", margin, 4, 16, 8);
                titleX = margin + 18;
            }
            pdf.setFont("helvetica", "normal");
            pdf.setFontSize(8);
            pdf.setTextColor(191, 219, 254);
            pdf.text("Plano de localização", titleX, 7);
            pdf.setFont("helvetica", "bold");
            pdf.setFontSize(14);
            pdf.setTextColor(255, 255, 255);
            const titleLines = pdf.splitTextToSize(
                d.title,
                pageW - titleX - margin - 42
            );
            pdf.text(titleLines[0] || d.title, titleX, 13.5);
            if (titleLines.length > 1) {
                pdf.setFontSize(11);
                pdf.text(titleLines[1], titleX, 18);
            } else if (d.subtitle) {
                pdf.setFont("helvetica", "normal");
                pdf.setFontSize(9);
                pdf.setTextColor(251, 146, 60);
                pdf.text(d.subtitle, titleX, 18);
            }
            pdf.setFont("helvetica", "normal");
            pdf.setFontSize(8);
            pdf.setTextColor(226, 232, 240);
            pdf.text(
                `${d.areaHa.toFixed(1)} ha · ${d.generated}`,
                pageW - margin,
                8,
                { align: "right" }
            );
            if (d.subtitle && titleLines.length > 1) {
                pdf.setTextColor(251, 146, 60);
                pdf.text(d.subtitle, pageW - margin, 14, { align: "right" });
            }
            pdf.setDrawColor(140, 198, 63);
            pdf.setLineWidth(0.8);
            pdf.line(margin, headerH - 1.5, pageW - margin, headerH - 1.5);

            const mainTop = headerH + 2;
            const mainH =
                pageH - mainTop - bottomH - footerH - margin - 2 - figCaptionH;
            const mainW = pageW - margin * 2 - sidebarW - gap;
            const sideX = margin + mainW + gap;

            if (mapImgDataUrl) {
                const dims =
                    presetDims ||
                    (await loadImageDimensionsApp(mapImgDataUrl).catch(
                        () => null
                    ));
                const box = calcPdfImageBoxApp(
                    dims?.width,
                    dims?.height,
                    mainW,
                    mainH
                );
                const mapX = margin + (mainW - box.w) / 2;
                const mapY = mainTop + (mainH - box.h) / 2;
                pdf.setDrawColor(15, 23, 42);
                pdf.setLineWidth(0.6);
                pdf.rect(mapX - 0.8, mapY - 0.8, box.w + 1.6, box.h + 1.6, "S");
                pdf.setFillColor(255, 255, 255);
                pdf.rect(mapX - 0.8, mapY - 0.8, box.w + 1.6, box.h + 1.6, "F");
                pdf.addImage(
                    mapImgDataUrl,
                    "JPEG",
                    mapX,
                    mapY,
                    box.w,
                    box.h,
                    undefined,
                    "MEDIUM"
                );
                drawPdfNorthArrow(pdf, mapX + box.w - 9, mapY + 9, 7);
                const bounds =
                    typeof getPdfBoundsAoiFlight === "function"
                        ? getPdfBoundsAoiFlight()
                        : null;
                const scale = estimateScaleBarMeters(bounds, box.w);
                drawPdfScaleBar(
                    pdf,
                    mapX + 4,
                    mapY + box.h - 5,
                    scale.barMm || 24,
                    scale.meters || 1000
                );
                pdf.setFillColor(255, 251, 235);
                pdf.setDrawColor(245, 158, 11);
                pdf.setLineWidth(0.25);
                const badgeW = 42;
                const badgeH = 11;
                pdfRoundedRect(
                    pdf,
                    mapX + 4,
                    mapY + 4,
                    badgeW,
                    badgeH,
                    1.5,
                    1.5,
                    "FD"
                );
                pdf.setFont("helvetica", "bold");
                pdf.setFontSize(6);
                pdf.setTextColor(180, 83, 9);
                pdf.text(d.title.slice(0, 22), mapX + 6, mapY + 8);
                pdf.setFontSize(9);
                pdf.setTextColor(15, 23, 42);
                pdf.text(`${d.areaHa.toFixed(1)} ha`, mapX + 6, mapY + 12.5);
                pdf.setFont("helvetica", "italic");
                pdf.setFontSize(7);
                pdf.setTextColor(100, 116, 139);
                pdf.text(
                    "Figura: Ilustra o plano de voo que será realizado.",
                    margin,
                    mainTop + mainH + 3.5
                );
            } else {
                pdf.setFillColor(248, 250, 252);
                pdf.rect(margin, mainTop, mainW, mainH, "F");
                pdf.setFontSize(9);
                pdf.setTextColor(100, 116, 139);
                pdf.text("Mapa não capturado.", margin + 6, mainTop + mainH / 2);
            }

            let sy = mainTop;
            const areaPanelH = 22;
            drawPdfPanelBox(pdf, sideX, sy, sidebarW, areaPanelH, "Legenda operacional", [
                255, 255, 255,
            ]);
            drawPdfPanelLines(
                pdf,
                sideX,
                sy,
                sidebarW,
                [
                    `Área de voo delimitada: ${d.areaKm2.toFixed(2)} km²`,
                    `(${d.areaHa.toFixed(1)} ha)`,
                    "■ Limite da área · ■ Malha de voo",
                ],
                sy + 8
            );
            sy += areaPanelH + 2;

            const insetH = 32;
            drawPdfPanelBox(pdf, sideX, sy, sidebarW, insetH, "Localização", [
                248, 250, 252,
            ]);
            if (insetDataUrl) {
                pdf.addImage(
                    insetDataUrl,
                    "JPEG",
                    sideX + 1.5,
                    sy + 6.5,
                    sidebarW - 3,
                    insetH - 8,
                    undefined,
                    "MEDIUM"
                );
            } else if (d.locality) {
                drawPdfPanelLines(
                    pdf,
                    sideX,
                    sy,
                    sidebarW,
                    [d.locality],
                    sy + 10
                );
            }
            sy += insetH + 2;

            const missionH = mainTop + mainH - sy;
            drawPdfPanelBox(pdf, sideX, sy, sidebarW, missionH, "Resumo do plano", [
                240, 249, 255,
            ]);
            drawPdfPanelLines(
                pdf,
                sideX,
                sy,
                sidebarW,
                [
                    `${d.title}`,
                    `Equipamento: ${d.drone}`,
                    `Altitude: ${d.alt} m AGL`,
                    `Imagens ≈ ${d.images}`,
                    `Duração: ${d.estDays} dia(s) · ${d.schedule}`,
                ],
                sy + 8
            );

            const bottomY = pageH - footerH - margin - bottomH;
            drawPdfPanelBox(
                pdf,
                margin,
                bottomY,
                pageW - margin * 2,
                bottomH,
                "Plano de voo — parâmetros de aquisição",
                [255, 255, 255]
            );
            drawPdfWrappedParagraph(
                pdf,
                margin + 2,
                bottomY + 8,
                pageW - margin * 2 - 4,
                d.narrative,
                7,
                3.3
            );

            pdf.setFillColor(15, 23, 42);
            pdf.rect(0, pageH - footerH, pageW, footerH, "F");
            pdf.setFont("helvetica", "normal");
            pdf.setFontSize(7);
            pdf.setTextColor(203, 213, 225);
            pdf.text(`AeroPlan · ${d.generated}`, margin, pageH - 2.5);
            pdf.text(
                `${d.title}${d.locality ? " · " + d.locality : ""}`,
                pageW - margin,
                pageH - 2.5,
                { align: "right" }
            );

            return pdf.output("arraybuffer");
        }

        async function renderPdfSegmentToBlob(segmentHtml, filename) {
            if (typeof html2canvas !== "function") {
                throw new Error(
                    "Biblioteca html2canvas indisponível. Recarregue a página (F5)."
                );
            }
            const JsPDF = getJsPdfConstructor();
            if (!JsPDF) {
                throw new Error(
                    "jsPDF não carregado. Recarregue a página (F5)."
                );
            }
            const host = document.createElement("div");
            host.setAttribute("aria-hidden", "true");
            host.style.cssText =
                "position:fixed;left:0;top:0;z-index:-99999;pointer-events:none;overflow:visible;background:#ffffff;";
            host.innerHTML = segmentHtml;
            document.body.appendChild(host);
            try {
                const root =
                    host.querySelector(".pdf-segment") || host.firstElementChild;
                const minW = getPdfContentWidthPx();
                root.style.width = minW + "px";
                root.style.maxWidth = minW + "px";
                root.style.minWidth = minW + "px";
                await waitPdfImages(root);
                await new Promise((r) =>
                    requestAnimationFrame(() => requestAnimationFrame(r))
                );
                const sw = minW;
                const sh =
                    Math.ceil(
                        Math.max(
                            root.scrollHeight,
                            root.offsetHeight,
                            root.getBoundingClientRect().height
                        )
                    ) + 16;
                const canvas = await html2canvas(root, {
                    scale: PDF_HTML2CANVAS_SCALE,
                    useCORS: true,
                    letterRendering: true,
                    logging: false,
                    scrollY: 0,
                    scrollX: 0,
                    backgroundColor: "#ffffff",
                    width: sw,
                    height: sh,
                    windowWidth: sw,
                    windowHeight: sh,
                });
                const imgData = canvas.toDataURL("image/jpeg", PDF_MAP_JPEG_QUALITY);
                const ml = PDF_EXPORT_MARGINS_MM[3];
                const mr = PDF_EXPORT_MARGINS_MM[1];
                const mt = PDF_EXPORT_MARGINS_MM[0];
                const mb = PDF_EXPORT_MARGINS_MM[2];
                const contentWmm = 210 - ml - mr;
                const contentHmm = 297 - mt - mb;
                const imgWmm = contentWmm;
                const totalImgHmm = (canvas.height / canvas.width) * imgWmm;

                const pdf = new JsPDF({
                    unit: "mm",
                    format: "a4",
                    orientation: "portrait",
                    compress: true,
                });

                let yOffset = 0;
                let pageNum = 0;
                while (yOffset < totalImgHmm - 0.05) {
                    if (pageNum > 0) {
                        pdf.addPage("a4", "p");
                    }
                    pdf.addImage(
                        imgData,
                        "JPEG",
                        ml,
                        mt - yOffset,
                        imgWmm,
                        totalImgHmm,
                        undefined,
                        "FAST"
                    );
                    yOffset += contentHmm;
                    pageNum++;
                    if (pageNum > 250) break;
                }
                return pdf.output("blob");
            } finally {
                host.remove();
            }
        }

        async function mergePdfBlobsApp(blobs) {
            const lib = window.PDFLib;
            if (!lib || !lib.PDFDocument) {
                throw new Error(
                    "Biblioteca pdf-lib não carregada. Recarregue a página (F5)."
                );
            }
            const merged = await lib.PDFDocument.create();
            for (const blob of blobs) {
                if (!blob) continue;
                const src = await lib.PDFDocument.load(await blob.arrayBuffer(), {
                    ignoreEncryption: true,
                });
                const pages = await merged.copyPages(src, src.getPageIndices());
                pages.forEach((p) => merged.addPage(p));
            }
            return await merged.save();
        }

        function downloadPdfBytesApp(bytes, filename) {
            const url = URL.createObjectURL(
                new Blob([bytes], { type: "application/pdf" })
            );
            const a = document.createElement("a");
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
        }

        /**
         * Exportação PDF por blocos (.pdf-chunk): cada bloco renderiza isolado e junta com pdf-lib.
         */
        async function savePdfFromHtmlString(htmlString, filename, options) {
            options = options || {};
            const onProgress =
                typeof options.onProgress === "function"
                    ? options.onProgress
                    : null;
            const mount = document.createElement("div");
            mount.setAttribute("aria-hidden", "true");
            mount.style.cssText =
                "position:fixed;left:0;top:0;z-index:-99998;opacity:0;pointer-events:none;width:210mm;overflow:visible;";
            mount.innerHTML = htmlString;
            document.body.appendChild(mount);
            try {
                const root = mount.querySelector(".pdf-root") || mount;
                await waitPdfImages(root);
                const { segments, styleText } = planPdfExportSegments(root);
                const wrapped = segments.map((seg) =>
                    wrapPdfSegmentHtml(seg, styleText)
                );
                const blobs = [];
                for (let i = 0; i < wrapped.length; i++) {
                    if (onProgress) onProgress(i + 1, wrapped.length);
                    blobs.push(
                        await renderPdfSegmentToBlob(wrapped[i], filename)
                    );
                }
                const bytes = await mergePdfBlobsApp(blobs);
                if (options.returnBlob) {
                    return new Blob([bytes], { type: "application/pdf" });
                }
                downloadPdfBytesApp(bytes, filename);
                return null;
            } finally {
                mount.remove();
            }
        }

        /** Relatório climático — um único fluxo A4 (jsPDF), sem fundir blocos via pdf-lib. */
        async function saveClimatePdfFromHtmlString(htmlString, filename, options) {
            options = options || {};
            const onProgress =
                typeof options.onProgress === "function"
                    ? options.onProgress
                    : null;
            const mount = document.createElement("div");
            mount.setAttribute("aria-hidden", "true");
            mount.style.cssText =
                "position:fixed;left:0;top:0;z-index:-99998;opacity:0;pointer-events:none;width:210mm;overflow:visible;";
            mount.innerHTML = htmlString;
            document.body.appendChild(mount);
            try {
                const root = mount.querySelector(".pdf-root") || mount;
                await waitPdfImages(root);
                const styleEl = root.querySelector(":scope > style");
                const styleText = styleEl ? styleEl.textContent : "";
                const innerHtml = Array.from(root.children)
                    .filter((c) => c.tagName !== "STYLE")
                    .map((c) => c.outerHTML)
                    .join("");
                const wrapped = wrapPdfSegmentHtml(innerHtml, styleText);
                if (onProgress) onProgress(1, 1);
                const blob = await renderPdfSegmentToBlob(wrapped, filename);
                if (options.returnBlob) {
                    return blob;
                }
                downloadPdfBytesApp(await blob.arrayBuffer(), filename);
                return null;
            } finally {
                mount.remove();
            }
        }

        window.AEROPLAN_PDF = {
            savePdfFromHtmlString,
            saveClimatePdfFromHtmlString,
            mergePdfBlobs: mergePdfBlobsApp,
            renderPdfSegmentToBlob,
            wrapPdfSegmentHtml,
            getHtml2pdfRenderOpts,
        };

        let __aeroplanLogoPdfDataUrl = null;
        let __aeroplanLogoPdfResolved = false;
        async function resolveAeroPlanLogoSrcForPdf() {
            if (__aeroplanLogoPdfResolved) return __aeroplanLogoPdfDataUrl || "";
            __aeroplanLogoPdfResolved = true;
            try {
                const res = await fetch("assets/logo.png", { cache: "force-cache" });
                if (!res.ok) return "";
                const blob = await res.blob();
                __aeroplanLogoPdfDataUrl = await new Promise((resolve, reject) => {
                    const fr = new FileReader();
                    fr.onload = () => resolve(fr.result);
                    fr.onerror = reject;
                    fr.readAsDataURL(blob);
                });
            } catch (_) {
                __aeroplanLogoPdfDataUrl = "";
            }
            return __aeroplanLogoPdfDataUrl || "";
        }

        async function ensurePdfPlaceMeta() {
            if (stats.centroidLat == null || stats.centroidLng == null) return;
            if (stats.pdfMunicipio && stats.pdfUf) return;
            try {
                const geoRes = await fetch(
                    `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${stats.centroidLat}&longitude=${stats.centroidLng}&localityLanguage=pt`
                );
                const geoData = await geoRes.json();
                if (!geoData) return;
                const mun = (geoData.city || geoData.locality || geoData.village || geoData.county || "").trim();
                let uf = "";
                if (geoData.principalSubdivisionCode) {
                    const m = String(geoData.principalSubdivisionCode).match(/-([A-Za-z]{2})$/);
                    if (m) uf = m[1].toUpperCase();
                }
                if (mun && !stats.pdfMunicipio) stats.pdfMunicipio = mun;
                if (uf && !stats.pdfUf) stats.pdfUf = uf;
            } catch (_) {}
        }

        window.exportPDF = async function(exportOpts) {
            exportOpts = exportOpts || {};
            if (!aoiFC) return exportOpts.returnBlob ? null : undefined;

            if (exportOpts.kmlFilename) {
                stats.filename = String(exportOpts.kmlFilename);
            } else if (exportOpts.titleBairro) {
                const tb = String(exportOpts.titleBairro);
                stats.filename = /\.(kml|kmz)$/i.test(tb) ? tb : tb + ".kml";
            }
            if (exportOpts.titleBairro) {
                const label = String(exportOpts.titleBairro);
                const short =
                    label.length > 25 ? label.substring(0, 25) + "..." : label;
                const resName = document.getElementById("res-name");
                if (resName) resName.textContent = short;
            }
            if (exportOpts.scheduleText) {
                stats.scheduleText = String(exportOpts.scheduleText).replace(
                    / · prioritário$/i,
                    ""
                );
            }

            const overlay = document.getElementById('export-msg');
            const statusEl = document.getElementById("export-status-text");
            const manageOverlay = !exportOpts.skipOverlay;
            if (manageOverlay) {
                if (statusEl) {
                    statusEl.innerText = exportOpts.climateOnly
                        ? "Aguarde: a gerar relatório climático A4…"
                        : "Aguarde: a gerar relatório A4 retrato…";
                }
                overlay.style.display = "flex";
            }
            window.__aeroplanPdfExporting = true;
            if(currentTool) toggleTool(currentTool);
            const forceFlightPlan =
                exportOpts.forceFlightPlanning ||
                exportOpts.fitMapToAoi ||
                !!exportOpts.titleBairro;
            if (aoiFC) {
                if (
                    forceFlightPlan &&
                    window.AEROPLAN_BATCH &&
                    typeof window.AEROPLAN_BATCH.computeFlightPlanning === "function"
                ) {
                    window.AEROPLAN_BATCH.computeFlightPlanning();
                } else {
                    recalculateFlight();
                }
            }
            await ensurePdfPlaceMeta();
            if (
                !exportOpts.skipWeatherFetch &&
                stats.centroidLat != null &&
                stats.centroidLng != null
            ) {
                document.getElementById("export-status-text").innerText =
                    "A atualizar previsão meteorológica para o relatório (Open-Meteo / INPE)…";
                await fetchWeather(stats.centroidLat, stats.centroidLng);
                if (
                    forceFlightPlan &&
                    window.AEROPLAN_BATCH &&
                    typeof window.AEROPLAN_BATCH.computeFlightPlanning === "function"
                ) {
                    window.AEROPLAN_BATCH.computeFlightPlanning();
                } else {
                    recalculateFlight();
                }
            }

            try {
                if (exportOpts.climateOnly) {
                    const pdfFilename =
                        exportOpts.filename || buildClimatePdfDownloadFilename();
                    if (statusEl) {
                        statusEl.innerText =
                            "A montar relatório climático (sem mapa)…";
                    }
                    const htmlString = await buildClimateOnlyPdfHtmlString(
                        exportOpts
                    );
                    if (exportOpts.returnHtml) return htmlString;
                    return await saveClimatePdfFromHtmlString(
                        htmlString,
                        pdfFilename,
                        {
                            returnBlob: !!exportOpts.returnBlob,
                            onProgress: (cur, total) => {
                                if (statusEl) {
                                    statusEl.innerText = `A gerar PDF climático A4 (${cur}/${total})…`;
                                }
                            },
                        }
                    );
                }

                const bairroPdfModeEarly = !!(exportOpts.titleBairro || exportOpts.bairroPdfMode);
                const singleAoiPdf =
                    !bairroPdfModeEarly &&
                    stats.singleAoiUpload &&
                    !(
                        typeof window.hasBairrosKmlBatch === "function" &&
                        window.hasBairrosKmlBatch()
                    );

                const pdfSavedCenter = L.latLng(map.getCenter());
                const pdfSavedZoom = map.getZoom();
                const captureContainer = document.getElementById('capture-zone');
                const rbmcLegend = document.getElementById('rbmc-legend-list');
                const legendPanel = document.getElementById('legend-panel');

                const mapContainerEl = map.getContainer();
                let liveW = mapContainerEl.clientWidth;
                let liveH = mapContainerEl.clientHeight;
                if (liveW < 8 || liveH < 8) {
                    const z = captureContainer.getBoundingClientRect();
                    liveW = Math.max(320, Math.round(z.width));
                    liveH = Math.max(240, Math.round(z.height));
                }
                const minSide = Math.min(liveW, liveH);
                const targetMinSide = 960;
                const pxScale = Math.max(1.2, Math.min(2.4, targetMinSide / minSide));
                const capW = Math.max(640, Math.round(liveW * pxScale));
                const capH = Math.max(480, Math.round(liveH * pxScale));
                
                const oldFlex = captureContainer.style.flex;
                const oldPosition = captureContainer.style.position;
                const oldWidth = captureContainer.style.width;
                const oldHeight = captureContainer.style.height;
                const oldZIndex = captureContainer.style.zIndex;

                captureContainer.style.flex = 'none';
                captureContainer.style.position = 'absolute';
                captureContainer.style.width = capW + 'px';
                captureContainer.style.height = capH + 'px';
                captureContainer.style.top = '0';
                captureContainer.style.left = '0';
                captureContainer.style.zIndex = '-1';
                captureContainer.classList.add("aeroplan-pdf-capture");

                if (rbmcLegend) {
                    rbmcLegend.style.setProperty('max-height', 'none', 'important');
                    rbmcLegend.style.setProperty('overflow', 'visible', 'important');
                }
                const oldLegendMinW = legendPanel ? legendPanel.style.minWidth : "";
                const oldLegendW = legendPanel ? legendPanel.style.width : "";
                if (legendPanel) {
                    legendPanel.style.setProperty("max-height", "none", "important");
                    legendPanel.style.setProperty("overflow", "visible", "important");
                    legendPanel.style.minWidth = "288px";
                    legendPanel.style.width = "auto";
                    legendPanel.classList.add("legend-pdf-boost");
                }

                map.invalidateSize();
                await new Promise((r) => setTimeout(r, 250));

                /** moveend pode já ter disparado antes de se registar o listener — nunca esperar moveend aqui. */
                async function waitForBaseTilesQuiet(extraMs) {
                    const settleMs = typeof extraMs === "number" ? extraMs : 900;
                    await new Promise((r) => map.whenReady(r));
                    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                    const tileLayers = [];
                    map.eachLayer((ly) => {
                        if (ly instanceof L.TileLayer) tileLayers.push(ly);
                    });
                    if (tileLayers.length === 0) {
                        await new Promise((r) => setTimeout(r, Math.max(900, settleMs)));
                        return;
                    }
                    await new Promise((resolve) => {
                        let pending = tileLayers.length;
                        let finished = false;
                        const finish = () => {
                            if (finished) return;
                            finished = true;
                            setTimeout(resolve, settleMs);
                        };
                        tileLayers.forEach((ly) => {
                            try {
                                ly.redraw();
                            } catch (_) {}
                            ly.once("load", () => {
                                pending--;
                                if (pending <= 0) finish();
                            });
                        });
                        setTimeout(finish, 8000);
                    });
                }

                /**
                 * moveend tem de ser registado ANTES de fitBounds/setZoom, senão o evento dispara
                 * antes do .once() e a Promise fica pendente para sempre.
                 */
                async function runMapViewThenSettle(runViewChange, maxMs) {
                    const cap = maxMs != null ? maxMs : 2800;
                    await new Promise((r) => map.whenReady(r));
                    await new Promise((resolve) => {
                        let done = false;
                        const finish = () => {
                            if (done) return;
                            done = true;
                            resolve();
                        };
                        map.once("moveend", finish);
                        try {
                            runViewChange();
                        } catch (_) {
                            setTimeout(finish, 0);
                            return;
                        }
                        setTimeout(finish, cap);
                    });
                    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                }

                async function captureMapForPdf(statusLine) {
                    const st = document.getElementById("export-status-text");
                    if (st && statusLine) {
                        st.innerText = statusLine + " · a rasterizar o mapa…";
                    }
                    await new Promise((r) => setTimeout(r, 50));
                    return (
                        await html2canvas(captureContainer, {
                            useCORS: true,
                            allowTaint: true,
                            scale: 2,
                            backgroundColor: "#010409",
                            logging: false,
                            imageTimeout: 15000,
                            removeContainer: false,
                            letterRendering: true,
                        })
                    ).toDataURL("image/jpeg", 0.93);
                }

                async function captureMapAtSavedView(statusMsg) {
                    const settleMs = 850;
                    const capMs = 2200;
                    document.getElementById("export-status-text").innerText = statusMsg;
                    await runMapViewThenSettle(() => {
                        map.invalidateSize();
                        map.setView(pdfSavedCenter, pdfSavedZoom, { animate: false });
                    }, capMs);
                    await waitForBaseTilesQuiet(settleMs);
                    return captureMapForPdf(statusMsg);
                }

                async function captureMapAtBounds(bounds, statusMsg, maxZoom) {
                    if (!bounds || !bounds.isValid()) {
                        return captureMapAtSavedView(statusMsg);
                    }
                    const settleMs = 950;
                    const capMs = 3200;
                    const mz = maxZoom != null ? maxZoom : 18;
                    document.getElementById("export-status-text").innerText = statusMsg;
                    await runMapViewThenSettle(() => {
                        map.invalidateSize();
                        map.fitBounds(bounds, {
                            padding: [40, 40],
                            maxZoom: mz,
                            animate: false,
                        });
                    }, capMs);
                    await waitForBaseTilesQuiet(settleMs);
                    return captureMapForPdf(statusMsg);
                }

                const useAoiPdfFrame =
                    exportOpts.fitMapToAoi === true || !!exportOpts.titleBairro;
                let campaignWasOnMap = false;
                let pointsWereOnMap = false;
                if (useAoiPdfFrame && exportOpts.hideCampaignInPdf !== false) {
                    campaignWasOnMap = map.hasLayer(campaignLayerGroup);
                    setOverlayGroupVisible(campaignLayerGroup, false);
                }
                if (useAoiPdfFrame && exportOpts.hidePointsInPdf !== false) {
                    pointsWereOnMap = map.hasLayer(pointsLayerGroup);
                    setOverlayGroupVisible(pointsLayerGroup, false);
                }
                applyInteractiveMapLayerVisibility();
                if (useAoiPdfFrame) {
                    computeAirportConeOverlapAndHighlight();
                    if (typeof fetchRBMC === "function" && aoiFC) {
                        try {
                            await fetchRBMC(aoiFC);
                        } catch (_) {}
                    }
                    updateLegendAreaQuantities();
                }

                let mapImgAreaVoo;
                let mapCaptureMeta = null;
                let insetCaptureMeta = null;
                if (singleAoiPdf) {
                    const bounds = getPdfBoundsAoiFlight();
                    if (statusEl) {
                        statusEl.innerText =
                            "A enquadrar limite municipal em alta resolução…";
                    }
                    map.invalidateSize();
                    await new Promise((r) => setTimeout(r, 280));
                    mapCaptureMeta = await captureHighResMapForPdf(bounds, {
                        maxZoom: 18,
                        scale: 4,
                        maxPixelSide: 2800,
                        tileSettleMs: 1200,
                    });
                    if (
                        stats.centroidLat != null &&
                        stats.centroidLng != null
                    ) {
                        if (statusEl) {
                            statusEl.innerText =
                                "A capturar mapa de localização regional…";
                        }
                        insetCaptureMeta = await captureLocationInsetForPdf(
                            stats.centroidLat,
                            stats.centroidLng
                        );
                    }
                    mapImgAreaVoo = mapCaptureMeta;
                } else if (useAoiPdfFrame) {
                    const bounds = getPdfBoundsAreaVoo({ bairroOnly: true });
                    const bairroLabel = exportOpts.titleBairro
                        ? String(exportOpts.titleBairro)
                        : "área de voo";
                    mapImgAreaVoo = await captureMapAtBounds(
                        bounds,
                        `Captura 1/1: bairro «${bairroLabel}» (polígono + malha de voo)…`,
                        18
                    );
                } else {
                    mapImgAreaVoo = await captureMapAtSavedView(
                        "Captura 1/1: vista atual do mapa (zoom e posição que definiu)…"
                    );
                }

                if (useAoiPdfFrame && exportOpts.hideCampaignInPdf !== false && campaignWasOnMap) {
                    setOverlayGroupVisible(campaignLayerGroup, true);
                }
                if (useAoiPdfFrame && exportOpts.hidePointsInPdf !== false && pointsWereOnMap) {
                    setOverlayGroupVisible(pointsLayerGroup, true);
                }

                captureContainer.style.flex = oldFlex;
                captureContainer.style.position = oldPosition;
                captureContainer.style.width = oldWidth;
                captureContainer.style.height = oldHeight;
                captureContainer.style.zIndex = oldZIndex;
                captureContainer.style.top = '';
                captureContainer.style.left = '';
                captureContainer.classList.remove("aeroplan-pdf-capture");
                
                if (rbmcLegend) {
                    rbmcLegend.style.removeProperty('max-height');
                    rbmcLegend.style.removeProperty('overflow');
                }
                if (legendPanel) {
                    legendPanel.style.removeProperty("max-height");
                    legendPanel.style.removeProperty("overflow");
                    legendPanel.style.minWidth = oldLegendMinW;
                    legendPanel.style.width = oldLegendW;
                    legendPanel.classList.remove("legend-pdf-boost");
                }
                
                map.invalidateSize();
                setTimeout(() => {
                    map.setView(pdfSavedCenter, pdfSavedZoom, { animate: false });
                    map.invalidateSize();
                }, 200);

                if (singleAoiPdf && !exportOpts.returnHtml) {
                    const pdfFilename =
                        exportOpts.filename || buildPdfDownloadFilename();
                    if (statusEl) {
                        statusEl.innerText =
                            "A gerar PDF (1 limite municipal · 1 página)…";
                    }
                    const bytes = await renderSingleAoiPlanoPdfJs(
                        mapCaptureMeta || mapImgAreaVoo,
                        insetCaptureMeta
                    );
                    if (exportOpts.returnBlob) {
                        return new Blob([bytes], { type: "application/pdf" });
                    }
                    downloadPdfBytesApp(bytes, pdfFilename);
                    return null;
                }

                const droneName = document.getElementById('drone-profile').options[document.getElementById('drone-profile').selectedIndex].text;
                let fsColor = { 'danger':'#ef4444', 'authorization':'#3b82f6', 'altitude':'#94a3b8', 'enhanced_warning':'#f97316', 'warning':'#eab308', 'offline':'#94a3b8', 'low':'#4ade80' }[stats.airspaceRisk];

                let procStyles = {
                    'danger': { bg: '#fef2f2', border: '#fecaca', text: '#991b1b' },
                    'authorization': { bg: '#eff6ff', border: '#bfdbfe', text: '#1e3a8a' },
                    'altitude': { bg: '#f8fafc', border: '#e2e8f0', text: '#334155' },
                    'enhanced_warning': { bg: '#fff7ed', border: '#fed7aa', text: '#9a3412' },
                    'warning': { bg: '#fefce8', border: '#fef08a', text: '#854d0e' },
                    'offline': { bg: '#f8fafc', border: '#e2e8f0', text: '#334155' },
                    'low': { bg: '#f0fdf4', border: '#bbf7d0', text: '#166534' }
                }[stats.airspaceRisk];

                let djiRuleText = "";
                let djiProcedureText = "";

                if (stats.airspaceRisk === 'danger') {
                    djiRuleText = "<b>ZONAS RESTRITAS:</b> Nestas Zonas (vermelho), o voo será impedido. Contacte <b>flysafe@dji.com</b> ou solicite o Desbloqueio online com autorização governamental.";
                    djiProcedureText = `<b>PROCEDIMENTOS:</b> 1. Obter autorização de voo DECEA/ANAC. 2. Submeter pedido de "Custom Unlocking" no portal DJI. 3. Sincronizar licença no rádio antes de ir para o terreno.`;
                } else if (stats.airspaceRisk === 'authorization') {
                    djiRuleText = "<b>ZONAS COM AUTORIZAÇÃO:</b> Nestas zonas (azul), o voo é limitado por padrão e necessita ser desbloqueado usando uma conta verificada da DJI.";
                    djiProcedureText = `<b>PROCEDIMENTOS:</b> 1. Aceder ao portal DJI FlySafe. 2. Realizar o "Self-Unlock" para a zona planeada. 3. Confirmar a responsabilidade no momento da descolagem na App.`;
                } else if (stats.airspaceRisk === 'altitude') {
                    djiRuleText = "<b>ZONAS DE ALTITUDE:</b> Nestas áreas (cinza), a altitude do voo é limitada fisicamente pelo drone protegendo o cone de aproximação.";
                    djiProcedureText = `<b>PROCEDIMENTOS:</b> 1. O firmware bloqueará ascensão acima do teto (habitualmente 60m ou 150m AGL). 2. Revise se a altitude planeada (${document.getElementById('flight-alt').value}m) respeita este teto.`;
                } else if (stats.airspaceRisk === 'enhanced_warning') {
                    djiRuleText = "<b>ZONAS DE ADVERTÊNCIA APRIMORADA:</b> Nestas zonas (laranja), será solicitado o desbloqueio no momento da descolagem (sem necessitar internet).";
                    djiProcedureText = `<b>PROCEDIMENTOS:</b> 1. Nenhuma autorização prévia é obrigatória online. 2. O rádio apresentará advertências no local. 3. Aceitar as caixas de responsabilidade civil no ecrã tátil.`;
                } else if (stats.airspaceRisk === 'warning') {
                    djiRuleText = "<b>ÁREAS DE ADVERTÊNCIA:</b> Nestas Zonas (amarelo), usuários receberão apenas uma mensagem de aviso visual no ecrã.";
                    djiProcedureText = `<b>PROCEDIMENTOS:</b> 1. O sistema não bloqueará os motores. 2. Confirme a leitura do aviso na interface e mantenha vigilância atenta ao tráfego de Classe E local.`;
                } else if (stats.airspaceRisk === 'offline') {
                    djiRuleText = "<b>SISTEMA INDISPONÍVEL:</b> Não foi possível mapear os cones aeroportuários devido a restrições temporárias de rede de dados de origem.";
                    djiProcedureText = `<b>PROCEDIMENTOS:</b> 1. Verifique manualmente o mapa GEO na aplicação oficial DJI. 2. Opere sempre respeitando as regras locais e altitude de segurança civil.`;
                } else {
                    djiRuleText = "<b>ZONAS LIVRES:</b> Estas zonas não apresentam intersecções com infraestruturas aeroportuárias (risco geo-restritivo nulo).";
                    djiProcedureText = `<b>PROCEDIMENTOS:</b> 1. A DJI não imporá restrições automáticas neste local. 2. Efetuar o checklist pré-voo habitual e manter monitoramento VLOS padrão.`;
                }

                // RBMC no PDF: mesma lista que mapa/legenda (≤50 km ao centróide)
                let rbmcText = '<span style="color:#64748b;">Nenhum mountpoint NTRIP (RBMC, GEODNET ou Geo+) a ≤50 km do centróide.</span>';
                if (window.__rbmcCatalogFailed) {
                    rbmcText = '<span style="color:#ef4444; font-weight:bold;">Erro ao explorar os casters NTRIP.</span>';
                } else if (window.activeRBMCs && window.activeRBMCs.length > 0) {
                    rbmcText = window.activeRBMCs
                        .map((b) => {
                            const net = escapeHtmlPdf(b.networkLabel || "NTRIP");
                            const mp = escapeHtmlPdf(b.mountpoint || b.code || b.name);
                            const qShow = ntripStationDisplayQuality(b);
                            const extra = qShow
                                ? ` Q${escapeHtmlPdf(String(qShow))}`
                                : "";
                            const info = b.stationInfo;
                            const live =
                                info && info.uptime
                                    ? ` · uptime ${info.uptime.avg.toFixed(0)}%`
                                    : info && info.sats && info.sats.total
                                      ? ` · ${info.sats.total} sats`
                                      : "";
                            return `<span style="font-weight:900;color:#166534;">${net} ${mp}${extra}</span> <span style="color:#475569;">(${b.distKm.toFixed(1)} km${live})</span>`;
                        })
                        .join(" &nbsp;&bull;&nbsp; ");
                }
                const geodPdf = window.__geodnetPointCoverage;
                if (geodPdf && geodPdf.queried) {
                    const geodLead = !geodPdf.hasCoverage
                        ? '<span style="color:#b45309;font-weight:700;">GEODNET sem cobertura no centróide.</span> '
                        : `<span style="color:#0e7490;font-weight:700;">GEODNET no centróide: ${escapeHtmlPdf(
                              geodnetQualityNote(geodPdf.best && geodPdf.best.quality)
                          )}${
                              geodPdf.best && geodPdf.best.name
                                  ? " · " + escapeHtmlPdf(geodPdf.best.name)
                                  : ""
                          }.</span> `;
                    rbmcText = geodLead + rbmcText;
                }

                const cenLatStr = stats.centroidLat != null ? stats.centroidLat.toFixed(6) : "—";
                const cenLngStr = stats.centroidLng != null ? stats.centroidLng.toFixed(6) : "—";
                const cenUtmE = stats.sirgasUtmE != null ? stats.sirgasUtmE.toFixed(2) : "—";
                const cenUtmN = stats.sirgasUtmN != null ? stats.sirgasUtmN.toFixed(2) : "—";
                const utmZonaPdf =
                    stats.sirgasUtmZone != null
                        ? String(stats.sirgasUtmZone) + (stats.sirgasUtmSouth ? "S" : "N")
                        : "—";
                const pdfCrsFoot = escapeHtmlPdf(stats.sirgasCrsLabel || "SIRGAS2000 UTM (zona do centróide)");
                const pdfEpsgPart =
                    stats.sirgasEpsg != null
                        ? " · EPSG:" + stats.sirgasEpsg
                        : "";
                let coneOverlapPdf =
                    '<span style="color:#64748b;">Sem interseção mensurável. Ver quadro técnico abaixo.</span>';
                if (stats.coneOverlapKm2 != null && stats.coneOverlapKm2 > 1e-10) {
                    const pctRef =
                        stats.areaKm2 > 0
                            ? ((stats.coneOverlapKm2 / stats.areaKm2) * 100).toFixed(2)
                            : null;
                    coneOverlapPdf = `<span style="font-weight:900;color:#b45309;">${stats.coneOverlapHa.toFixed(2)} ha</span> <span style="color:#475569;">(${stats.coneOverlapKm2.toFixed(4)} km²)</span>${pctRef != null ? ` · <b>${pctRef} %</b> da área delimitada (união geométrica)` : ""}. Sobreposição sobre o mapa em amarelo. Detalhe por módulo de cone no quadro seguinte.`;
                }
                const wxInpeRow = stats.wxInpeCondition
                    ? `<tr><td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;width:42%;">Síntese CPTEC/INPE</td><td style="padding:7px 10px;border:1px solid #cbd5e1;word-break:break-word;">${escapeHtmlPdf(stats.wxInpeCondition)}</td></tr>`
                    : "";
                const flightStartPdf = document.getElementById("flight-start-date").value || "—";
                const pdfGeradoEm = new Date().toLocaleString("pt-PT");
                const pdfLocalLinha = stats.pdfMunicipio
                    ? `${stats.pdfMunicipio}${stats.pdfUf ? " — " + stats.pdfUf : ""}`
                    : "Município não identificado (geocódigo)";
                const safeFilename = escapeHtmlPdf(stats.filename);
                const bairroPdfMode = !!(exportOpts.titleBairro || exportOpts.bairroPdfMode);
                const pdfDaysLimit = exportOpts.daysNeeded != null ? exportOpts.daysNeeded : null;
                const safeSchedule = escapeHtmlPdf(
                    exportOpts.scheduleTextCompact ||
                        exportOpts.scheduleText ||
                        stats.scheduleText
                );
                const safeSectionSeq = exportOpts.sectionSeqLabel
                    ? escapeHtmlPdf(String(exportOpts.sectionSeqLabel))
                    : "";
                const safeAirport = escapeHtmlPdf(stats.nearestAirportName || "");
                const safeWxSource = escapeHtmlPdf(stats.wxSourceLine || "");
                const safeDrone = escapeHtmlPdf(droneName);
                const safePdfLocal = escapeHtmlPdf(pdfLocalLinha);
                const safeFlightAlt = escapeHtmlPdf(document.getElementById("flight-alt").value || "");
                const safeFlightFront = escapeHtmlPdf(document.getElementById("flight-front").value || "");
                const safeFlightLat = escapeHtmlPdf(document.getElementById("flight-lat").value || "");
                const safeDroneSpeed = escapeHtmlPdf(document.getElementById("drone-speed").value || "");
                const safeBatteryCount = escapeHtmlPdf(document.getElementById("battery-count").value || "");
                const safeEstTime = escapeHtmlPdf(document.getElementById("est-time").innerText || "");
                const safeEstFlights = escapeHtmlPdf(document.getElementById("est-flights").innerText || "");
                const safeEstDays = escapeHtmlPdf(
                    pdfDaysLimit != null ? String(pdfDaysLimit) : document.getElementById("est-days").innerText || ""
                );
                const safeFlightGsd = escapeHtmlPdf(document.getElementById("flight-gsd").innerText || "");
                const safeAirspaceMsg = escapeHtmlPdf(stats.airspaceMsg || "");
                const safeWxStatusLabel = escapeHtmlPdf(stats.wxStatusLabel || "");
                const pdfWxOpts = {
                    scheduleStartIso: exportOpts.scheduleStartIso || null,
                    daysNeeded: pdfDaysLimit,
                };
                const wxDailyRows = buildMissionWeatherRowsForPdf(pdfWxOpts);
                const wxClimateSectionHtml = buildClimatePdfFullSectionHtml(pdfWxOpts, {
                    compact: singleAoiPdf,
                });
                const wxDailyCardsHtml = singleAoiPdf
                    ? ""
                    : buildMissionWeatherDayCardsHtml(wxDailyRows);
                const flightWindowPdfHtml = buildFlightWindowPdfHtml(
                    exportOpts.flightWindowRows || [],
                    exportOpts.campaignRangeText || ""
                );
                const pdfConeTechnicalBlock = buildPdfConeIntersectionTechnicalHtml();
                const pdfLogoData = await resolveAeroPlanLogoSrcForPdf();
                const pdfHeaderBrandHtml = pdfLogoData
                    ? `<img src="${pdfLogoData}" alt="AeroPlan" style="height:44px;width:auto;max-width:260px;object-fit:contain;display:block;" /><div style="font-size:7px;font-weight:700;color:#0f172a;margin-top:6px;letter-spacing:0.05em;">TECNOLOGIA EM GEOPROCESSAMENTO</div>`
                    : `<div style="font-size:24px;font-weight:900;color:#1e3a8a;margin:0;line-height:1.05;">AERO<span style="color:#22C55E;">Plan</span></div><div style="font-size:7px;font-weight:700;color:#0f172a;margin-top:4px;letter-spacing:0.05em;">TECNOLOGIA EM GEOPROCESSAMENTO</div>`;
                const safeProfileTech = escapeHtmlPdf(
                    profileHasLidar(activeProfile)
                        ? `${activeProfile.name} · sensor RGB ${activeProfile.sensorW}×${activeProfile.sensorH} mm · f ${activeProfile.focal} mm · ${activeProfile.rgbWidthPx}×${activeProfile.rgbHeightPx} px (${activeProfile.rgbMp} MP) · LiDAR ${(activeProfile.lidarPPS / 1000).toFixed(0)} kHz · ${activeProfile.lidarReturns} ret. (${activeProfile.lidarScanningMode || "nonRepetitive"}) · FOV ~${activeProfile.lidarHFovDeg}° · v ${activeProfile.defaultSpeed} m/s (máx. ${activeProfile.maxHorizontalSpeedMps} m/s) · curva ${activeProfile.turnTimeSec} s/faixa`
                        : `${activeProfile.name} · sensor RGB ${activeProfile.sensorW}×${activeProfile.sensorH} mm · f ${activeProfile.focal} mm · ${activeProfile.rgbWidthPx}×${activeProfile.rgbHeightPx} px (${activeProfile.rgbMp} MP) · FOV ~${activeProfile.lidarHFovDeg || 84}° · v ${activeProfile.defaultSpeed} m/s (máx. ${activeProfile.maxHorizontalSpeedMps} m/s) · curva ${activeProfile.turnTimeSec} s/faixa`
                );

                const pdfMapFigure = (imgData, legendPt) => {
                    const cap = escapeHtmlPdf(legendPt);
                    if (!imgData) {
                        return `<div class="pdf-keep" style="page-break-inside:avoid;break-inside:avoid;margin:0 0 8px 0;border:1px dashed #cbd5e1;border-radius:8px;padding:10px;background:#f8fafc;color:#64748b;font-size:8.5px;line-height:1.35;text-align:center;">${cap}<br/><span style="font-size:8px;margin-top:4px;display:block;">Sem extensão aplicável ou mapa não capturado.</span></div>`;
                    }
                    return `<div class="pdf-keep" style="page-break-inside:avoid;break-inside:avoid;margin:0 0 8px 0;border:1px solid #cbd5e1;border-radius:8px;overflow:hidden;background:#010409;box-shadow:0 1px 2px rgba(15,23,42,0.12);"><div style="text-align:center;line-height:0;padding:6px 4px;background:#010409;"><img src="${imgData}" alt="" style="display:inline-block;max-width:100%;max-height:90mm;width:auto;height:auto;vertical-align:middle;object-fit:contain;image-rendering:auto;" /></div><div style="font-size:9px;color:#cbd5e1;padding:8px 10px;background:#0d1117;border-top:1px solid #1e293b;line-height:1.45;">${cap}</div></div>`;
                };

                const pdfFigAreaVoo = pdfMapFigure(
                    mapImgAreaVoo,
                    useAoiPdfFrame
                        ? "Enquadramento automático do polígono deste bairro — malha de voo, GCP/Check e RBMC no âmbito da área delimitada."
                        : "Vista do mapa ao gerar o relatório — polígono, malha de voo, GCP/Check, cones modelados (8,5°) e RBMC visíveis no enquadramento."
                );

                const htmlString = `
                    <div class="pdf-root" style="box-sizing:border-box;width:100%;max-width:700px;margin:0 auto;padding:10px 12px 14px;background:#ffffff;color:#0f172a;font-family:'Segoe UI',system-ui,-apple-system,BlinkMacSystemFont,'Helvetica Neue',Helvetica,Arial,sans-serif;font-size:10px;line-height:1.45;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;print-color-adjust:exact;-webkit-print-color-adjust:exact;">
                        <style type="text/css">
                            .pdf-root .pdf-pb-before { page-break-before: always; break-before: page; }
                            .pdf-root .pdf-chunk { page-break-inside: avoid; break-inside: avoid; }
                            .pdf-root .pdf-keep { page-break-inside: avoid; break-inside: avoid; }
                            .pdf-root .pdf-clima-day-card { page-break-inside: avoid; break-inside: avoid; }
                            .pdf-root table.pdf-data > tbody > tr { page-break-inside: avoid; break-inside: avoid; }
                        </style>
                        <div class="pdf-chunk">
                        <div style="font-size:8px;color:#64748b;margin-bottom:10px;padding:8px 10px;background:#f8fafc;border-radius:6px;border:1px solid #e2e8f0;line-height:1.4;"><b>Conteúdo:</b> Parte I — execução (mapa, malha, DJI, RBMC). Parte II — clima com <b>tabela principal (síntese)</b> e <b>tabelas separadas por fonte</b> (CPTEC, janelas horárias, Open-Meteo, ECMWF, GFS, MET Norway), ordenadas por confiabilidade. Formato <b>A4 retrato</b>.</div>
                        
                        <table style="width:100%;border-collapse:collapse;border-bottom:3px solid #22C55E;margin-bottom:12px;">
                            <tr>
                                <td style="vertical-align:bottom;padding:4px 0 10px;width:52%;">
                                    ${pdfHeaderBrandHtml}
                                </td>
                                <td style="text-align:right;vertical-align:bottom;padding:4px 0 10px;width:48%;">
                                    <div style="font-size:10px;font-weight:800;color:#1e3a8a;letter-spacing:0.5px;text-transform:uppercase;">Cronograma operacional</div>
                                    <div style="font-size:14px;color:#d97706;font-weight:800;margin-top:4px;line-height:1.2;word-break:break-word;">${safeSchedule}</div>
                                </td>
                            </tr>
                        </table>

                        <table style="width:100%;border-collapse:collapse;margin-bottom:10px;">
                            <tr>
                                <td style="padding:0 0 8px 0;">
                                    <div style="font-size:16px;color:#0f172a;font-weight:900;text-transform:uppercase;letter-spacing:0.03em;margin-bottom:4px;">Plano fotogramétrico de voo${safeSectionSeq ? ` <span style="color:#7c3aed;font-size:11px;">· Bairro ${safeSectionSeq}</span>` : ""}</div>
                                    <div style="color:#475569;font-size:10px;font-weight:600;margin-bottom:6px;line-height:1.35;">${safePdfLocal} · Documento gerado em ${pdfGeradoEm}</div>
                                    <div style="color:#64748b;font-size:10px;font-weight:600;">Ficheiro do polígono: <span style="color:#db2777;">${safeFilename}</span></div>
                                </td>
                            </tr>
                        </table>

                        <div style="margin-bottom:10px;padding:10px 12px;background:#f0f9ff;border:1px solid #bae6fd;border-radius:8px;border-left:4px solid #0284c7;">
                            <div style="font-size:10px;font-weight:900;color:#0369a1;text-transform:uppercase;letter-spacing:0.05em;">Parte I — Execução do voo</div>
                            <div style="font-size:9px;color:#475569;margin-top:4px;line-height:1.4;">${useAoiPdfFrame ? "O mapa enquadra automaticamente o <b>polígono deste bairro</b> e a respetiva malha de voo (área de campanha e GCP omitidos nesta vista para legibilidade)." : "O mapa reproduz o <b>zoom e a posição</b> que tinha no painel antes de exportar (polígono, malha, pontos, cones e RBMC visíveis nessa vista)."} Quantificação escrita da interseção cone×polígono (ha, km², %). Segue geometria, parâmetros fotogramétricos/LiDAR, RBMC e DJI GeoZone. Meteorologia na <b>Parte II</b>.</div>
                        </div>
                        </div>
                        
                        <div class="pdf-chunk pdf-keep" style="margin-bottom:10px;">
                        <div style="margin-bottom:6px;font-size:9px;font-weight:800;color:#1e3a8a;text-transform:uppercase;letter-spacing:0.05em;">Mapa do planeamento — ${useAoiPdfFrame ? "bairro enquadrado" : "vista atual do mapa"}</div>
                        <div style="width:100%;margin-bottom:8px;">${pdfFigAreaVoo}</div>
                        </div>
                        <div class="pdf-chunk pdf-keep" style="margin-bottom:10px;page-break-inside:avoid;break-inside:avoid;">
                            <div style="font-size:9px;font-weight:900;color:#b45309;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:6px;border-bottom:1px solid #fde68a;padding-bottom:4px;">Quadro técnico — interseção cones modelados × polígono de voo</div>
                            ${pdfConeTechnicalBlock}
                        </div>

                        <div class="pdf-chunk">
                        <table class="pdf-data" style="width:100%;border-collapse:collapse;margin-bottom:12px;font-size:10px;table-layout:fixed;">
                            <tr>
                                <td colspan="2" style="background:#1e3a8a;color:#fff;padding:8px 10px;font-weight:800;text-transform:uppercase;letter-spacing:0.06em;font-size:10px;">Levantamento e geometria</td>
                            </tr>
                            <tr>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;font-weight:700;width:32%;vertical-align:top;background:#fafafa;">Data prevista de início</td>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;word-break:break-word;">${escapeHtmlPdf(flightStartPdf)}</td>
                            </tr>
                            <tr>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;font-weight:700;vertical-align:top;background:#f8fafc;">Centróide (SIRGAS2000 UTM)</td>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;font-family:Consolas,'Courier New',monospace;font-size:9.5px;">Zona ${escapeHtmlPdf(utmZonaPdf)} · E ${cenUtmE} m · N ${cenUtmN} m${pdfEpsgPart}</td>
                            </tr>
                            <tr>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;font-weight:700;vertical-align:top;background:#fafafa;">Centróide (WGS84 geográficas)</td>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;font-family:Consolas,'Courier New',monospace;font-size:9.5px;">${cenLatStr}° lat · ${cenLngStr}° lon</td>
                            </tr>
                            <tr>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;font-weight:700;vertical-align:top;background:#fafafa;">Área delimitada</td>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;">${stats.areaKm2.toFixed(2)} km² · ${stats.areaHa.toFixed(2)} ha</td>
                            </tr>
                            <tr>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;font-weight:700;color:#b45309;vertical-align:top;background:#fffbeb;">Sobreposição cone × área de voo (resumo)</td>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;word-break:break-word;">${coneOverlapPdf}</td>
                            </tr>
                            <tr>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;font-weight:700;vertical-align:top;background:#fafafa;">Aeródromo de referência</td>
                                <td style="border:1px solid #cbd5e1;padding:7px 10px;word-break:break-word;">${safeAirport || "—"}${stats.nearestAirportDist != null ? " · ~" + stats.nearestAirportDist.toFixed(1) + " km ao centróide" : ""}</td>
                            </tr>
                        </table>
                        </div>

                        <div class="pdf-chunk">
                        <div>
                            <table style="width:100%;margin-bottom:12px;border-collapse:separate;border-spacing:6px;table-layout:fixed;">
                                <tr>
                                    <td style="background:#f8fafc;padding:10px 8px;border:1px solid #e2e8f0;border-left:4px solid #22C55E;border-radius:6px;width:50%;vertical-align:top;">
                                        <div style="font-size:8.5px;text-transform:uppercase;color:#64748b;font-weight:800;letter-spacing:0.04em;">Área total</div>
                                        <div style="font-size:16px;font-weight:900;color:#65a30d;margin-top:4px;line-height:1.1;">${stats.areaKm2.toFixed(2)} <span style="font-size:9px;color:#94a3b8;font-weight:700;">km²</span></div>
                                    </td>
                                    <td style="background:#f8fafc;padding:10px 8px;border:1px solid #e2e8f0;border-left:4px solid #0ea5e9;border-radius:6px;width:50%;vertical-align:top;">
                                        <div style="font-size:8.5px;text-transform:uppercase;color:#64748b;font-weight:800;letter-spacing:0.04em;">GSD estimado</div>
                                        <div style="font-size:16px;font-weight:900;color:#0284c7;margin-top:4px;line-height:1.1;">${safeFlightGsd} <span style="font-size:9px;color:#94a3b8;font-weight:700;">cm</span></div>
                                    </td>
                                </tr>
                                <tr>
                                    <td style="background:#f8fafc;padding:10px 8px;border:1px solid #e2e8f0;border-left:4px solid #f59e0b;border-radius:6px;width:50%;vertical-align:top;">
                                        <div style="font-size:8.5px;text-transform:uppercase;color:#64748b;font-weight:800;letter-spacing:0.04em;">Distância linear</div>
                                        <div style="font-size:16px;font-weight:900;color:#d97706;margin-top:4px;line-height:1.1;">${stats.distanceKm.toFixed(1)} <span style="font-size:9px;color:#94a3b8;font-weight:700;">km</span></div>
                                    </td>
                                    <td style="background:#f8fafc;padding:10px 8px;border:1px solid #e2e8f0;border-left:4px solid #ef4444;border-radius:6px;width:50%;vertical-align:top;">
                                        <div style="font-size:8.5px;text-transform:uppercase;color:#64748b;font-weight:800;letter-spacing:0.04em;">GCP / Check</div>
                                        <div style="font-size:16px;font-weight:900;color:#dc2626;margin-top:4px;line-height:1.1;">${stats.gcpCount} <span style="font-size:9px;color:#94a3b8;font-weight:700;">/ ${stats.checkCount}</span></div>
                                    </td>
                                </tr>
                            </table>

                            <table style="width:100%;border-collapse:collapse;table-layout:fixed;">
                                <tr>
                                    <td style="width:100%;vertical-align:top;padding:0;">
                                        <div style="font-size:11px;color:#1e3a8a;text-transform:uppercase;font-weight:900;border-bottom:2px solid #e2e8f0;padding-bottom:6px;margin-bottom:8px;letter-spacing:0.04em;">Dinâmica de voo e aerolocalização</div>
                                        <table class="pdf-data" style="width:100%;border-collapse:collapse;font-size:10px;">
                                            <tr style="background-color:#f1f5f9;">
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;width:32%;vertical-align:top;">Equipamento</td>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;word-break:break-word;">${safeDrone}</td>
                                            </tr>
                                            <tr>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;vertical-align:top;background:#fafafa;">Configuração técnica (aeronave)</td>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-size:9px;line-height:1.4;word-break:break-word;">${safeProfileTech}</td>
                                            </tr>
                                            <tr>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;vertical-align:top;background:#fafafa;">Altitude / sobreposições</td>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;word-break:break-word;">${safeFlightAlt} m · F ${safeFlightFront}% / L ${safeFlightLat}%</td>
                                            </tr>
                                            <tr>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;vertical-align:top;background:#f1f5f9;">Extrato LiDAR / foto</td>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;color:#b45309;font-weight:800;">${stats.imagesCount} imagens${profileHasLidar(activeProfile) && stats.lidarPoints && stats.lidarPoints !== "—" ? " · máx. ~" + stats.lidarPoints + " pontos LiDAR" : ""}</td>
                                            </tr>
                                            <tr>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;vertical-align:top;background:#fafafa;">Malha de voo (síntese)</td>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;word-break:break-word;">${stats.numLines} faixas · ${stats.distanceKm.toFixed(1)} km lineares · linear ~${Math.round(stats.detLinearMin)} min + curvas ~${Math.round(stats.detTurnsMin)} min</td>
                                            </tr>
                                            <tr style="background-color:#f0fdf4;">
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:900;color:#15803d;vertical-align:top;">NTRIP ≤50 km (RBMC · GEODNET · Geo+)</td>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-size:9px;line-height:1.45;word-break:break-word;">${rbmcText}</td>
                                            </tr>
                                            <tr>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;vertical-align:top;background:#fafafa;">Velocidade / baterias</td>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;">${safeDroneSpeed} m/s · ${safeBatteryCount} ciclos/dia</td>
                                            </tr>
                                            <tr style="background-color:#fef3c7;">
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:800;color:#b45309;">Tempo de ar</td>
                                                <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:800;color:#b45309;">${safeEstTime} (${safeEstFlights} subvoos)</td>
                                            </tr>
                                        </table>
                                    </td>
                                </tr>
                            </table>
                        </div>
                        </div>

                        <div class="pdf-chunk">
                            <div style="font-size:11px;color:#1e3a8a;text-transform:uppercase;font-weight:900;border-bottom:2px solid #e2e8f0;padding-bottom:6px;margin-bottom:8px;letter-spacing:0.04em;">Risco DJI GeoZone</div>
                            <div style="border:1px solid #cbd5e1;border-radius:6px;padding:10px 12px;background:#fafafa;">
                                <div style="font-weight:900;color:${fsColor};text-transform:uppercase;margin-bottom:8px;font-size:9.5px;line-height:1.25;letter-spacing:0.02em;">
                                    ${safeAirspaceMsg}${safeAirport ? " (Ref: " + safeAirport + ")" : ""}
                                </div>
                                <div style="font-size:8.5px;color:#475569;line-height:1.35;background:#f8fafc;padding:8px;border-radius:4px;border:1px solid #e2e8f0;margin-bottom:8px;">
                                    ${djiRuleText}
                                </div>
                                <div style="font-size:8.5px;color:${procStyles.text};line-height:1.35;background:${procStyles.bg};padding:8px;border-radius:4px;border:1px solid ${procStyles.border};">
                                    ${djiProcedureText}
                                </div>
                            </div>
                        </div>

                        <div class="pdf-chunk" style="margin-top:10px;margin-bottom:6px;padding:8px 10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;text-align:center;font-size:8.5px;color:#475569;line-height:1.4;">
                            <span style="font-weight:800;color:#1e3a8a;">Fim da Parte I</span> — execução e espaço aéreo modelado. A seguir: Parte II (clima).
                        </div>

                        <div class="pdf-chunk pdf-pb-before" style="margin-bottom:10px;padding:8px 10px;border-bottom:2px solid #c7d2fe;page-break-before:always;break-before:page;">
                            <div style="font-size:12px;font-weight:900;color:#312e81;text-transform:uppercase;letter-spacing:0.03em;">Parte II — ${bairroPdfMode ? "Cronograma e janelas de voo" : "Boletim climático"}</div>
                            <div style="font-size:8.5px;color:#475569;margin-top:4px;line-height:1.4;">${safePdfLocal} · <span style="color:#db2777;font-weight:700;">${safeFilename}</span> · <b>${safeSchedule}</b> · ${safeEstDays} dia(s) operacionais neste bairro · ${pdfGeradoEm}</div>
                        </div>

                        ${bairroPdfMode ? `<div class="pdf-chunk"><div style="font-size:11px;color:#b45309;text-transform:uppercase;font-weight:900;border-bottom:2px solid #fde68a;padding-bottom:6px;margin-bottom:8px;">Janelas de voo sugeridas (este bairro)</div>${flightWindowPdfHtml}</div><div class="pdf-chunk"><div style="font-size:10px;font-weight:900;color:#4338ca;text-transform:uppercase;border-bottom:1px solid #e2e8f0;padding-bottom:4px;margin-bottom:8px;">Clima — ${safeEstDays} dia(s) deste bairro</div></div>${wxClimateSectionHtml}` : ""}

                        <div class="pdf-chunk" style="margin-bottom:12px;${bairroPdfMode ? "display:none;" : ""}">
                            <div style="font-size:11px;color:#4338ca;text-transform:uppercase;font-weight:900;border-bottom:2px solid #e2e8f0;padding-bottom:6px;margin-bottom:8px;letter-spacing:0.04em;">Risco climático — síntese do período</div>
                            <table class="pdf-data" style="width:100%;border-collapse:collapse;font-size:10px;table-layout:fixed;">
                                <tr style="background-color:#eef2ff;">
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;width:32%;color:#3730a3;vertical-align:top;">Fonte meteorológica</td>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;word-break:break-word;">${safeWxSource || "Open-Meteo / modelo global"}</td>
                                </tr>
                                <tr>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;vertical-align:top;">Dias analisados</td>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;word-break:break-word;">${stats.wxDays || "—"} (período: ${safeSchedule})</td>
                                </tr>
                                ${wxInpeRow}
                                <tr style="background-color:#eef2ff;">
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;vertical-align:top;">Viabilidade</td>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:900;color:${stats.wxStatusColor};word-break:break-word;">${safeWxStatusLabel} (Sc. ${stats.wxScore}/100)</td>
                                </tr>
                                <tr>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;">Prob. máx. chuva</td>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;">${stats.wxMaxRain}%</td>
                                </tr>
                                <tr style="background-color:#eef2ff;">
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;">Temperatura média</td>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;">${stats.wxAvgTemp} °C</td>
                                </tr>
                                <tr>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;">Vento contínuo máx.</td>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;">${stats.wxMaxWind} km/h</td>
                                </tr>
                                <tr style="background-color:#eef2ff;">
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;color:#3730a3;">Rajadas</td>
                                    <td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:800;color:${stats.wxMaxGust > 35 ? "#ef4444" : "#1e293b"};">${stats.wxMaxGust} km/h</td>
                                </tr>
                            </table>
                            <div style="font-size:8px;color:#64748b;margin-top:8px;line-height:1.35;">Valores agregados sobre o período de cronograma; o detalhe dia a dia segue na tabela abaixo.</div>
                        </div>

                        ${bairroPdfMode ? "" : wxClimateSectionHtml}

                        <div class="pdf-chunk pdf-pb-before" style="margin-top:4px;margin-bottom:8px;page-break-before:always;break-before:page;${bairroPdfMode || singleAoiPdf ? "display:none;" : ""}">
                            <div style="font-size:11px;font-weight:900;color:#312e81;text-transform:uppercase;letter-spacing:0.04em;border-bottom:2px solid #c7d2fe;padding-bottom:8px;margin-bottom:8px;">
                                Relatório climático diário (detalhe)
                            </div>
                            <div style="font-size:9px;color:#475569;line-height:1.45;">Um cartão por dia de campanha (mesmos números da tabela resumo). Se não aparecerem valores, confirme que a previsão foi carregada antes de exportar.</div>
                        </div>
                        ${bairroPdfMode || singleAoiPdf ? "" : wxDailyCardsHtml || '<div class="pdf-chunk"><p style="font-size:10px;color:#64748b;padding:8px;border:1px dashed #cbd5e1;border-radius:6px;">Sem dias para listar.</p></div>'}

                        <div class="pdf-chunk pdf-keep" style="text-align:center;font-size:8.5px;color:#94a3b8;border-top:1px solid #e2e8f0;padding-top:10px;margin-top:12px;line-height:1.4;page-break-inside:avoid;break-inside:avoid;">
                            <div style="font-weight:800;text-transform:uppercase;letter-spacing:0.04em;color:#475569;">AeroPlan · Plano fotogramétrico + clima · A4 retrato</div>
                            <div>Processamento: ${new Date().toLocaleString("pt-PT")} · Referência do projeto: ${pdfCrsFoot}${pdfEpsgPart} · mapa base em Web Mercator</div>
                        </div>
                        <div aria-hidden="true" style="height:12px;"></div>
                    </div>
                `;

                const pdfFilename =
                    exportOpts.filename || buildPdfDownloadFilename();

                if (exportOpts.returnHtml) {
                    return htmlString;
                }
                return await savePdfFromHtmlString(htmlString, pdfFilename, {
                    returnBlob: !!exportOpts.returnBlob,
                    onProgress: (cur, total) => {
                        if (statusEl) {
                            statusEl.innerText = singleAoiPdf
                                ? `A gerar PDF — 1 limite · secção ${cur}/${total}…`
                                : `A gerar PDF (${cur}/${total} blocos)…`;
                        }
                    },
                });
            } catch (e) {
                if (!exportOpts.returnBlob && !exportOpts.returnHtml && !exportOpts.skipOverlay) {
                    alert(
                        "Erro ao gerar PDF: " +
                            (e && e.message ? e.message : e)
                    );
                }
                throw e;
            } finally {
                if (!exportOpts.skipOverlay) {
                    window.__aeroplanPdfExporting = false;
                    overlay.style.display = "none";
                }
            }
        };

        window.exportClimatePDF = async function() {
            if (!aoiFC) {
                alert(
                    "Carregue primeiro a área de levantamento (KML/KMZ) para obter o centróide e o período de campanha."
                );
                return;
            }
            try {
                await exportPDF({ climateOnly: true });
            } catch (e) {
                console.error("exportClimatePDF:", e);
            }
        };

        function setUI(state) {
            document.getElementById('welcome-msg').classList.toggle('hidden', state !== 'welcome');
            document.getElementById('loading-state').classList.toggle('hidden', state !== 'loading');
            document.getElementById('results-state').classList.toggle('hidden', state !== 'results');
            document.body.classList.toggle('has-aoi', state === 'results' || state === 'loading');
            if (state === 'results') showSideTab('planeamento');
        }
        window.setUI = setUI;
        window.updateProgress = updateProgress;

        function updateProgress(val, text) {
            if(progressBar) progressBar.style.width = val + '%';
            if(progressPercent) progressPercent.textContent = Math.round(val) + '%';
            if(statusText) statusText.textContent = text;
        }

        function limparMapa() {
            aoiLayerGroup.clearLayers();
            aoiLayer = null;
            flightLayerGroup.clearLayers();
            pointsLayerGroup.clearLayers();
            airspaceLayerGroup.clearLayers();
            coneOverlapLayerGroup.clearLayers();
            rbmcLayerGroup.clearLayers();
            
            rawAOIFeatures = []; aoiFC = null;
            rawCampaignAOIFeatures = [];
            campaignAoiFC = null;
            campaignAreaKm2 = 0;
            campaignLayerGroup.clearLayers();
            pointsGeoJSON.features = []; flightLinesGeoJSON.features = [];
            updateCampaignAreaUi();
            window.conflictingGeoZones = [];
            window.airportConePolys = [];
            window.activeRBMCs = [];
            window.__rbmcCatalogFailed = false;
            stats.coneOverlapKm2 = null;
            stats.coneOverlapHa = null;
            stats.nearestAirportLat = null;
            stats.nearestAirportLon = null;
            stats.centroidLat = null;
            stats.centroidLng = null;
            stats.sirgasUtmZone = null;
            stats.sirgasUtmSouth = null;
            stats.sirgasEpsg = null;
            stats.sirgasUtmE = null;
            stats.sirgasUtmN = null;
            stats.sirgasCrsLabel = null;
            stats.pdfMunicipio = null;
            stats.pdfUf = null;
            stats.singleAoiUpload = false;
            stats.aoiPartCount = 1;
            globalForecastData = null;
            globalINPEData = null;
            globalWeatherAux = {
                ecmwf: null,
                metNo: null,
                gfsSeamless: null,
                cptec: null,
                opsHourly: null,
                fetchErrors: {},
                fetchedAt: null,
                locationLabel: "",
            };
            updateLegendAreaQuantities();
            renderClimateDetailPanel();
            
            document.getElementById('rbmc-count').innerText = "A aguardar mountpoints NTRIP...";
            const listContainer = document.getElementById('rbmc-list-container');
            if (listContainer) { listContainer.innerHTML = ''; listContainer.classList.add('hidden'); listContainer.classList.remove('flex'); }
            const legendList = document.getElementById('rbmc-legend-list');
            if (legendList) { legendList.innerHTML = ''; legendList.classList.add('hidden'); }
            
            stats.distanceKm = 0;
            updatePointCounts();
            if(currentTool) toggleTool(currentTool);
        }

        function geoJsonHasPolygonFeatures(geojson) {
            const fc = normalizeGeojsonToFeatureCollection(geojson);
            return fc.features.some((f) => {
                const t = f && f.geometry && f.geometry.type;
                return t === "Polygon" || t === "MultiPolygon";
            });
        }

        function parseKmlCoordinateTuples(text) {
            return String(text || "")
                .trim()
                .split(/\s+/)
                .map((tok) => {
                    const p = tok.split(",");
                    const lon = parseFloat(p[0]);
                    const lat = parseFloat(p[1]);
                    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
                    return [lon, lat];
                })
                .filter(Boolean);
        }

        function closeRingIfNeeded(ring) {
            if (!ring || ring.length < 3) return ring;
            const a = ring[0];
            const b = ring[ring.length - 1];
            if (a[0] !== b[0] || a[1] !== b[1]) ring.push([a[0], a[1]]);
            return ring;
        }

        /** Fallback quando toGeoJSON não lê Polygon WPML / namespaces DJI. */
        function polygonsFromKmlDom(dom) {
            const features = [];
            const nodes = dom.getElementsByTagNameNS
                ? dom.getElementsByTagNameNS("*", "Polygon")
                : dom.getElementsByTagName("Polygon");
            for (let i = 0; i < nodes.length; i++) {
                const poly = nodes[i];
                const rings = [];
                const coordsNodes = poly.getElementsByTagNameNS
                    ? poly.getElementsByTagNameNS("*", "coordinates")
                    : poly.getElementsByTagName("coordinates");
                for (let j = 0; j < coordsNodes.length; j++) {
                    const ring = closeRingIfNeeded(
                        parseKmlCoordinateTuples(coordsNodes[j].textContent)
                    );
                    if (ring && ring.length >= 4) rings.push(ring);
                }
                if (rings.length) {
                    features.push(
                        turf.feature({
                            type: "Polygon",
                            coordinates: rings,
                        })
                    );
                }
            }
            return turf.featureCollection(features);
        }

        function geoJsonFromKmlText(text) {
            const parser = new DOMParser();
            const dom = parser.parseFromString(text, "text/xml");
            let gj = null;
            try {
                gj = toGeoJSON.kml(dom);
            } catch (_) {
                gj = null;
            }
            if (!geoJsonHasPolygonFeatures(gj)) {
                const fallback = polygonsFromKmlDom(dom);
                if (geoJsonHasPolygonFeatures(fallback)) return fallback;
            }
            return gj || turf.featureCollection([]);
        }

        function kmzEntryScore(name) {
            const l = String(name || "")
                .replace(/\\/g, "/")
                .toLowerCase();
            if (l.endsWith("/doc.kml") || l === "doc.kml") return 100;
            if (l.endsWith("template.kml")) return 90;
            if (l.endsWith(".kml")) return 50;
            if (l.endsWith("waylines.wpml")) return 15;
            if (l.endsWith(".wpml")) return 10;
            return 0;
        }

        async function geojsonFromKmzArrayBuffer(buffer) {
            if (typeof JSZip === "undefined") {
                throw new Error("JSZip necessário para KMZ. Recarregue a página (F5).");
            }
            const zip = await JSZip.loadAsync(buffer);
            const names = Object.keys(zip.files)
                .filter((n) => {
                    const f = zip.files[n];
                    return f && !f.dir && kmzEntryScore(n) > 0;
                })
                .sort((a, b) => kmzEntryScore(b) - kmzEntryScore(a));
            if (!names.length) {
                throw new Error("KMZ sem ficheiro KML (doc.kml / template.kml).");
            }
            let firstValid = null;
            for (const n of names) {
                const text = await zip.files[n].async("string");
                const gj = geoJsonFromKmlText(text);
                if (geoJsonHasPolygonFeatures(gj)) return gj;
                if (!firstValid && gj && gj.features && gj.features.length) {
                    firstValid = gj;
                }
            }
            if (firstValid) return firstValid;
            throw new Error("KMZ sem polígonos (Polygon/LinearRing).");
        }

        async function parseKmlFileForBatch(file) {
            const ext = String(file.name || "")
                .split(".")
                .pop()
                .toLowerCase();
            if (ext === "kml") {
                return geoJsonFromKmlText(await file.text());
            }
            if (ext === "kmz") {
                return geojsonFromKmzArrayBuffer(await file.arrayBuffer());
            }
            throw new Error("Use ficheiros .kml ou .kmz.");
        }

        function applyAoiFromGeojsonFeatures(geojson, displayLabel, opts) {
            opts = opts || {};
            rawAOIFeatures = [];
            pushPolygonsFromGeojsonInto(geojson, rawAOIFeatures);
            if (!rawAOIFeatures.length) {
                throw new Error("Não foram encontrados polígonos no KML/KMZ.");
            }
            aoiFC = turf.featureCollection(rawAOIFeatures);
            aoiLayerGroup.clearLayers();
            aoiLayer = L.geoJSON(aoiFC, {
                pane: "pane_aoi",
                style: {
                    color: "#ec4899",
                    weight: 3,
                    fillOpacity: 0.15,
                    fillColor: "#ec4899",
                    dashArray: "5, 5",
                },
            }).addTo(aoiLayerGroup);
            if (opts.fitMap !== false) {
                map.fitBounds(aoiLayer.getBounds(), { padding: [28, 28], maxZoom: 18 });
            }
            applyInteractiveMapLayerVisibility();
            const centroid = turf.centroid(aoiFC);
            stats.centroidLng = centroid.geometry.coordinates[0];
            stats.centroidLat = centroid.geometry.coordinates[1];
            refreshStatsSirgasUtm();
            applyAreaMetricsToStats(computeGeojsonAreaMetrics(aoiFC));
            if (opts.kmlFilename) {
                stats.filename = String(opts.kmlFilename);
            } else if (displayLabel) {
                const dl = String(displayLabel);
                stats.filename = /\.(kml|kmz)$/i.test(dl) ? dl : dl + ".kml";
            }
            const short =
                String(displayLabel || stats.filename).length > 25
                    ? String(displayLabel || stats.filename).substring(0, 25) + "..."
                    : String(displayLabel || stats.filename);
            document.getElementById("res-name").textContent = short;
            if (
                typeof window.hasBairrosKmlBatch === "function" &&
                window.hasBairrosKmlBatch() &&
                typeof window.updateMissionSummaryDisplays === "function"
            ) {
                window.updateMissionSummaryDisplays();
            } else {
                updateResAreaUi(stats.areaKm2, stats.areaHa);
                updateLegendAreaQuantities();
            }
            flightLayerGroup.clearLayers();
            flightLinesGeoJSON.features = [];
            stats.distanceKm = 0;
            stats.numLines = 0;
            redrawAllControlPointsOnMap();
        }

        function snapshotPlanningForBatch() {
            return {
                hasAoi: !!aoiFC && rawAOIFeatures.length > 0,
                raw: rawAOIFeatures.map((f) => turf.clone(f)),
                filename: stats.filename,
                flightLines: turf.clone(flightLinesGeoJSON),
            };
        }

        function restorePlanningFromBatch(snap) {
            if (!snap || !snap.hasAoi) return;
            const savedPoints = turf.clone(pointsGeoJSON);
            rawAOIFeatures = snap.raw.map((f) => turf.clone(f));
            aoiFC = turf.featureCollection(rawAOIFeatures);
            stats.filename = snap.filename || stats.filename;
            aoiLayerGroup.clearLayers();
            aoiLayer = L.geoJSON(aoiFC, {
                pane: "pane_aoi",
                style: {
                    color: "#ec4899",
                    weight: 3,
                    fillOpacity: 0.15,
                    fillColor: "#ec4899",
                    dashArray: "5, 5",
                },
            }).addTo(aoiLayerGroup);
            flightLinesGeoJSON = turf.clone(snap.flightLines);
            flightLayerGroup.clearLayers();
            if (flightLinesGeoJSON.features.length) {
                L.geoJSON(flightLinesGeoJSON, {
                    style: { color: "#f97316", weight: 1.5, opacity: 0.8 },
                }).addTo(flightLayerGroup);
            }
            pointsGeoJSON = savedPoints;
            redrawAllControlPointsOnMap();
            redrawCampaignAoiLayer();
            recalculateFlight();
            setUI("results");
        }

        async function ensureCampaignAoiFromBairrosJobs(jobs) {
            if (campaignAoiFC && rawCampaignAOIFeatures.length) return;
            if (!jobs || !jobs.length) return;
            const polys = [];
            for (const job of jobs) {
                const gj = job.geojson || (await parseKmlFileForBatch(job.file));
                job.geojson = gj;
                pushPolygonsFromGeojsonInto(gj, polys);
            }
            if (!polys.length) return;
            setCampaignAoiFromPolys(polys);
        }

        /** FlySafe + RBMC + meteorologia para a área total da campanha (lote de bairros). */
        async function bootstrapBairrosCampaignLayers(opts) {
            opts = opts || {};
            if (!campaignAoiFC || !rawCampaignAOIFeatures.length) return false;
            const prog =
                typeof updateProgress === "function" ? updateProgress : null;
            if (prog && opts.showProgress) {
                prog(55, "Modelando GeoZone DJI (campanha de bairros)...");
            }
            await fetchAirspaceData(campaignAoiFC);
            if (prog && opts.showProgress) {
                prog(70, "A explorar mountpoints NTRIP (campanha)...");
            }
            await fetchRBMC(campaignAoiFC);
            if (!opts.skipWeather) {
                try {
                    const c = turf.centroid(campaignAoiFC);
                    const lng = c.geometry.coordinates[0];
                    const lat = c.geometry.coordinates[1];
                    if (prog && opts.showProgress) {
                        prog(80, "A extrair previsão meteorológica (campanha)...");
                    }
                    await fetchWeather(lat, lng);
                } catch (_) {}
            }
            updateCampaignAreaUi();
            applyInteractiveMapLayerVisibility();
            return true;
        }

        function formatIsoDatePt(isoYmd) {
            if (!isoYmd) return "—";
            const p = String(isoYmd).trim().split("-").map(Number);
            if (p.length < 3) return isoYmd;
            return new Date(Date.UTC(p[0], p[1] - 1, p[2])).toLocaleDateString("pt-PT", {
                day: "2-digit",
                month: "2-digit",
                year: "numeric",
                timeZone: "UTC",
            });
        }

        function formatScheduleRangePt(startIso, endIso) {
            if (!startIso) return "Data não selecionada";
            if (!endIso || startIso === endIso) return formatIsoDatePt(startIso);
            return `${formatIsoDatePt(startIso)} ATÉ ${formatIsoDatePt(endIso)}`;
        }

        function daysBetweenInclusive(startIso, endIso) {
            if (!startIso || !endIso) return 0;
            const a = String(startIso).trim().split("-").map(Number);
            const b = String(endIso).trim().split("-").map(Number);
            if (a.length < 3 || b.length < 3) return 0;
            const u1 = Date.UTC(a[0], a[1] - 1, a[2]);
            const u2 = Date.UTC(b[0], b[1] - 1, b[2]);
            return Math.max(1, Math.round((u2 - u1) / 86400000) + 1);
        }

        function parseEstTimeToMinutes(text) {
            const s = String(text || "");
            const hm = /(\d+)\s*h/i.exec(s);
            const mm = /(\d+)\s*m/i.exec(s);
            return (hm ? parseInt(hm[1], 10) : 0) * 60 + (mm ? parseInt(mm[1], 10) : 0);
        }

        function formatClockFromMinutes(minFromMidnight) {
            const total = Math.max(0, Math.round(minFromMidnight));
            const h = Math.floor(total / 60) % 24;
            const m = total % 60;
            return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
        }

        /** Janela operacional: manhã 08:00–12:00 + tarde 13:00–15:00 (almoço 12:00–13:00 sem voo). */
        const AEROPLAN_OPS_WINDOW = {
            startMin: 8 * 60,
            endMin: 15 * 60,
            lunchStartMin: 12 * 60,
            lunchEndMin: 13 * 60,
        };

        function getMorningWindowTimelineLen() {
            return AEROPLAN_OPS_WINDOW.lunchStartMin - AEROPLAN_OPS_WINDOW.startMin;
        }

        function getOpsWindowFlightCapacityMin() {
            const w = AEROPLAN_OPS_WINDOW;
            return getMorningWindowTimelineLen() + (w.endMin - w.lunchEndMin);
        }

        function getDailyBatteryCapacityMin() {
            const inputs = getDroneUiInputs();
            const usable = getUsableBatteryMinutes(
                inputs.battTimeMin,
                inputs.profile
            );
            return Math.max(30, inputs.battCount * usable);
        }

        function getEffectiveDailyFlightCapacityMin() {
            const inputs = getDroneUiInputs();
            const dailySetup = getAircraftDailySetupMin(inputs.profile);
            return Math.min(
                getDailyBatteryCapacityMin(),
                Math.max(25, getOpsWindowFlightCapacityMin() - dailySetup)
            );
        }

        /** Minutos na linha do tempo da janela (0 = 08:00) → relógio. */
        function windowTimelineMinToClock(timelineMin) {
            const w = AEROPLAN_OPS_WINDOW;
            const morningLen = getMorningWindowTimelineLen();
            const cap = getOpsWindowFlightCapacityMin();
            const tl = Math.max(0, Math.min(Number(timelineMin) || 0, cap));
            if (tl <= morningLen) return w.startMin + tl;
            return w.lunchEndMin + (tl - morningLen);
        }

        /** Soma minutos de voo na linha do tempo, saltando o almoço. */
        function addMinutesOnWindowTimeline(startTimeline, deltaMin) {
            const morningLen = getMorningWindowTimelineLen();
            const cap = getOpsWindowFlightCapacityMin();
            let pos = Math.max(0, Number(startTimeline) || 0);
            let left = Math.max(0, Number(deltaMin) || 0);
            if (pos < morningLen) {
                const inMorning = Math.min(left, morningLen - pos);
                pos += inMorning;
                left -= inMorning;
            }
            if (left > 0) {
                pos = Math.max(pos, morningLen);
                pos = Math.min(cap, pos + left);
            }
            return Math.min(pos, cap);
        }

        function getOpsWindowBlocksLabel() {
            const w = AEROPLAN_OPS_WINDOW;
            return (
                formatClockFromMinutes(w.startMin) +
                "–" +
                formatClockFromMinutes(w.lunchStartMin) +
                " e " +
                formatClockFromMinutes(w.lunchEndMin) +
                "–" +
                formatClockFromMinutes(w.endMin)
            );
        }

        function getOpsWindowLabelShort() {
            const w = AEROPLAN_OPS_WINDOW;
            return (
                getOpsWindowBlocksLabel() +
                " (almoço " +
                formatClockFromMinutes(w.lunchStartMin) +
                "–" +
                formatClockFromMinutes(w.lunchEndMin) +
                ")"
            );
        }

        /** Janelas diárias (08:00–12:00 e 13:00–15:00, tempo repartido pelos dias do bairro). */
        function buildFlightWindowRows(startIso, daysNeeded, totalTimeMin, battCount) {
            if (!startIso || !daysNeeded || daysNeeded < 1) return [];
            const flights = parseInt(String(battCount || 4), 10) || 4;
            const minPerDay = Math.min(
                Math.max(45, Math.ceil(totalTimeMin / daysNeeded)),
                getOpsWindowFlightCapacityMin()
            );
            const flightsPerDay = Math.max(1, Math.ceil(flights / daysNeeded));
            const swapPad = Math.min(
                25,
                Math.max(
                    getAircraftSwapMin(),
                    Math.ceil(flightsPerDay * getAircraftSwapMin() * 0.85)
                )
            );
            const rows = [];
            for (let i = 0; i < daysNeeded; i++) {
                const iso = addDaysToISODate(startIso, i);
                if (!iso) continue;
                const endTimeline = addMinutesOnWindowTimeline(0, minPerDay + swapPad);
                rows.push({
                    dayIndex: i + 1,
                    dateIso: iso,
                    dateLabel: formatIsoDatePt(iso),
                    weekday: new Date(Date.UTC(
                        parseInt(iso.slice(0, 4), 10),
                        parseInt(iso.slice(5, 7), 10) - 1,
                        parseInt(iso.slice(8, 10), 10)
                    )).toLocaleDateString("pt-PT", { weekday: "short", timeZone: "UTC" }),
                    windowLabel:
                        formatClockFromMinutes(windowTimelineMinToClock(0)) +
                        " – " +
                        formatClockFromMinutes(windowTimelineMinToClock(endTimeline)),
                    flightsPerDay: flightsPerDay,
                    hoursDay: (minPerDay / 60).toFixed(1),
                });
            }
            return rows;
        }

        function buildFlightWindowPdfHtml(rows, campaignRangeText) {
            if (!rows || !rows.length) {
                return '<p style="font-size:9px;color:#64748b;">Defina a data de início e calcule o planeamento para gerar janelas de voo.</p>';
            }
            const campLine = campaignRangeText
                ? `<p style="font-size:8.5px;color:#475569;margin:0 0 8px 0;line-height:1.4;"><b>Campanha completa (todos os bairros):</b> ${escapeHtmlPdf(campaignRangeText)}</p>`
                : "";
            const body = rows
                .map(
                    (r) =>
                        `<tr><td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;font-weight:800;">${r.dayIndex}</td>` +
                        `<td style="padding:6px 8px;border:1px solid #cbd5e1;">${escapeHtmlPdf(r.dateLabel)} <span style="color:#64748b;font-size:8px;">(${escapeHtmlPdf(r.weekday)})</span></td>` +
                        `<td style="padding:6px 8px;border:1px solid #cbd5e1;font-weight:800;color:#b45309;">${escapeHtmlPdf(r.windowLabel)}</td>` +
                        `<td style="padding:6px 8px;border:1px solid #cbd5e1;text-align:center;">~${r.flightsPerDay} · ${escapeHtmlPdf(r.hoursDay)} h</td></tr>`
                )
                .join("");
            return (
                campLine +
                `<table class="pdf-data" style="width:100%;border-collapse:collapse;font-size:9px;margin-bottom:8px;">` +
                `<tr style="background:#fffbeb;"><th style="padding:6px 8px;border:1px solid #fde68a;">Dia</th>` +
                `<th style="padding:6px 8px;border:1px solid #fde68a;">Data</th>` +
                `<th style="padding:6px 8px;border:1px solid #fde68a;">Janela sugerida de voo</th>` +
                `<th style="padding:6px 8px;border:1px solid #fde68a;">Carga/dia</th></tr>${body}</table>` +
                `<p style="font-size:8px;color:#64748b;margin:0;line-height:1.35;">Janela operacional ${escapeHtmlPdf(getOpsWindowLabelShort())}. Horários sugeridos incluem tempo de voo e trocas de bateria; ajustar ao clima do dia.</p>`
            );
        }

        window.setPlanningStartDate = function (isoYmd, opts) {
            opts = opts || {};
            const el = document.getElementById("flight-start-date");
            if (!el || !isoYmd) return;
            if (window.__lockCampaignStartDate && !opts.force) return;
            el.value = String(isoYmd).trim();
            if (opts.force) {
                window.__lockCampaignStartDate = false;
            }
        };

        window.capturePlanningMetricsFromUi = function () {
            if (aoiFC && (!stats.distanceKm || stats.distanceKm <= 0)) {
                runFlightPlanningForCurrentAoi();
            }
            const start = (document.getElementById("flight-start-date") || {}).value;
            const startIso = start ? String(start).trim() : "";
            const days =
                parseInt(
                    String((document.getElementById("est-days") || {}).textContent || "0").replace(
                        /\D/g,
                        ""
                    ),
                    10
                ) || 0;
            const endIso =
                days > 0 && startIso ? addDaysToISODate(startIso, days - 1) : startIso || null;
            const estTime = (document.getElementById("est-time") || {}).textContent || "—";
            const battCount = parseInt(document.getElementById("battery-count").value, 10) || 4;
            const totalTimeMin = parseEstTimeToMinutes(estTime);
            const flightWindowRows =
                startIso && days > 0
                    ? buildFlightWindowRows(startIso, days, totalTimeMin, battCount)
                    : [];
            const scheduleText =
                stats.scheduleText && stats.scheduleText !== "Data não selecionada"
                    ? stats.scheduleText
                    : formatScheduleRangePt(startIso, endIso);
            const scheduleTextCompact =
                startIso && days > 0 && flightWindowRows.length
                    ? `${formatScheduleRangePt(startIso, endIso)} (${days}d) · ${flightWindowRows[0].windowLabel}/dia`
                    : scheduleText;
            return {
                scheduleStartIso: startIso || null,
                scheduleEndIso: endIso,
                daysNeeded: days,
                estTime,
                estDays: days ? String(days) : "0",
                estFlights: (document.getElementById("est-flights") || {}).textContent || "—",
                scheduleText,
                scheduleTextCompact,
                flightWindowRows,
                totalTimeMin,
                distanceKm: stats.distanceKm,
                numLines: stats.numLines,
                areaKm2: stats.areaKm2,
            };
        };

        window.addDaysToISODate = addDaysToISODate;
        window.formatScheduleRangePt = formatScheduleRangePt;
        window.daysBetweenInclusive = daysBetweenInclusive;
        window.AEROPLAN_OPS_WINDOW = AEROPLAN_OPS_WINDOW;
        window.getOpsWindowFlightCapacityMin = getOpsWindowFlightCapacityMin;
        window.getEffectiveDailyFlightCapacityMin = getEffectiveDailyFlightCapacityMin;
        window.windowTimelineMinToClock = windowTimelineMinToClock;
        window.addMinutesOnWindowTimeline = addMinutesOnWindowTimeline;
        window.getOpsWindowBlocksLabel = getOpsWindowBlocksLabel;
        window.getOpsWindowLabelShort = getOpsWindowLabelShort;
        window.getFlightDaysFromOpsWindow = getFlightDaysFromOpsWindow;
        window.getAircraftClimateLimits = getAircraftClimateLimits;
        window.estimateOperationalCalendarDays = estimateOperationalCalendarDays;
        window.computeAircraftMissionMinutes = computeAircraftMissionMinutes;
        window.estimateFlightLineKmFromArea = estimateFlightLineKmFromArea;
        window.getNominalLineKmPerKm2FromFlightParams =
            getNominalLineKmPerKm2FromFlightParams;
        window.computeFlightTimeMinFromMetrics = computeFlightTimeMinFromMetrics;
        window.buildFlightWindowRows = buildFlightWindowRows;
        window.buildFlightWindowPdfHtml = buildFlightWindowPdfHtml;

        window.stats = stats;
        window.AEROPLAN_BATCH = {
            parseKmlFile: parseKmlFileForBatch,
            extractBairroJobsFromGeojson: extractBairroJobsFromGeojson,
            computeGeojsonAreaMetrics: computeGeojsonAreaMetrics,
            formatAreaKm2Ha: formatAreaKm2Ha,
            buildKmlForBairroPilot2: buildKmlForBairroPilot2,
            buildWpmlTemplateKmlForBairroPilot2:
                buildWpmlTemplateKmlForBairroPilot2,
            getDjiBairroMetaFromJob: getDjiBairroMetaFromJob,
            ensureCampaignAoiForBatch: ensureCampaignAoiFromBairrosJobs,
            setCampaignFromCurrentAoi: setCampaignAoiFromCurrent,
            getCampaignAreaKm2: function () {
                return campaignAreaKm2;
            },
            fitMapToCampaignExtent: function () {
                if (!campaignAoiFC || !rawCampaignAOIFeatures.length) return;
                try {
                    const tmp = L.geoJSON(campaignAoiFC);
                    const b = tmp.getBounds();
                    if (b && b.isValid()) {
                        map.fitBounds(b, { padding: [28, 28], maxZoom: 17 });
                    }
                    map.removeLayer(tmp);
                } catch (_) {}
            },
            collectBairroFeaturesFromItems: function (items) {
                const feats = [];
                (items || []).forEach(({ job }) => {
                    if (!job || !job.geojson) return;
                    try {
                        turf.flatten(job.geojson).features.forEach((f) => {
                            if (f.geometry) feats.push(f);
                        });
                    } catch (_) {}
                });
                return feats;
            },
            getChoroplethLatLngBounds: function (items, opts) {
                opts = opts || {};
                const feats = this.collectBairroFeaturesFromItems(items);
                if (!feats.length) return null;

                let minX = Infinity;
                let minY = Infinity;
                let maxX = -Infinity;
                let maxY = -Infinity;
                feats.forEach((f) => {
                    try {
                        const b = turf.bbox(f);
                        if (b[0] < minX) minX = b[0];
                        if (b[1] < minY) minY = b[1];
                        if (b[2] > maxX) maxX = b[2];
                        if (b[3] > maxY) maxY = b[3];
                    } catch (_) {}
                });
                if (!isFinite(minX)) return null;

                const diagKm = turf.distance(
                    turf.point([minX, minY]),
                    turf.point([maxX, maxY]),
                    { units: "kilometers" }
                );
                const bufferKm =
                    opts.bufferKm != null
                        ? Number(opts.bufferKm)
                        : Math.min(0.35, Math.max(0.08, diagKm * 0.04));

                let bbox;
                try {
                    const box = turf.bboxPolygon([minX, minY, maxX, maxY]);
                    const buf = turf.buffer(box, bufferKm, { units: "kilometers" });
                    bbox = turf.bbox(buf || box);
                } catch (_) {
                    bbox = [minX, minY, maxX, maxY];
                }
                return L.latLngBounds(
                    [bbox[1], bbox[0]],
                    [bbox[3], bbox[2]]
                );
            },
            /**
             * Zoom apertado no aglomerado de bairros.
             * opts.bufferKm: margem em km; opts.forExport: desloca o mapa para a legenda (sem afastar o zoom).
             */
            fitMapToChoroplethExtent: function (items, opts) {
                opts = opts || {};
                const bounds = this.getChoroplethLatLngBounds(items, opts);
                if (!bounds || !bounds.isValid()) {
                    this.fitMapToCampaignExtent();
                    return false;
                }
                map.invalidateSize();
                const maxZoom = opts.maxZoom != null ? Number(opts.maxZoom) : 19;
                map.fitBounds(bounds, {
                    padding: opts.forExport ? [36, 36] : [18, 18],
                    maxZoom: maxZoom,
                    animate: false,
                });

                const diagKm =
                    map.distance(bounds.getNorthEast(), bounds.getSouthWest()) /
                    1000;
                let floorZoom = 12;
                if (diagKm < 2.5) floorZoom = 16;
                else if (diagKm < 5) floorZoom = 15;
                else if (diagKm < 9) floorZoom = 14;
                else if (diagKm < 14) floorZoom = 13;
                if (map.getZoom() < floorZoom) {
                    map.setZoom(Math.min(maxZoom, floorZoom), { animate: false });
                }

                if (opts.forExport) {
                    const sz = map.getSize();
                    const panX = Math.round(Math.min(220, Math.max(140, sz.x * 0.14)));
                    map.panBy(L.point(-panX, 0), { animate: false });
                }
                return true;
            },
            async setAoiFromGeojson(geojson, filename, opts) {
                opts = opts || {};
                const kmlName = filename || "bairro.kml";
                stats.filename = kmlName;
                applyAoiFromGeojsonFeatures(
                    geojson,
                    opts.displayName || kmlName,
                    Object.assign({ kmlFilename: kmlName }, opts)
                );
                if (!opts.skipAirspace) {
                    await fetchAirspaceData(aoiFC);
                    await fetchRBMC(aoiFC);
                } else {
                    if (
                        (!window.airportConePolys ||
                            !window.airportConePolys.length) &&
                        campaignAoiFC
                    ) {
                        await fetchAirspaceData(campaignAoiFC);
                    }
                    if (opts.refreshRbmc !== false) {
                        await fetchRBMC(aoiFC);
                    }
                }
                if (!opts.skipWeather && stats.centroidLat != null) {
                    await fetchWeather(stats.centroidLat, stats.centroidLng);
                }
                window.__bairrosCascadeActive = true;
                try {
                    runFlightPlanningForCurrentAoi();
                } finally {
                    window.__bairrosCascadeActive = false;
                }
                computeAirportConeOverlapAndHighlight();
                updateLegendAreaQuantities();
                syncControlPointsLayerAndLegend();
                applyInteractiveMapLayerVisibility();
                setUI("results");
            },
            bootstrapBairrosCampaignLayers: bootstrapBairrosCampaignLayers,
            computeFlightPlanning: runFlightPlanningForCurrentAoi,
            getAoiPolygonCount: function () {
                return rawAOIFeatures ? rawAOIFeatures.length : 0;
            },
            clearBairrosChoropleth: function () {
                bairrosChoroplethLayerGroup.clearLayers();
            },
            appendControlPointsToChoroplethGroup: function (group, exportMode) {
                if (!group || !layerToggleChecked("layer-toggle-points")) return;
                if (!pointsGeoJSON.features.length) return;
                pointsGeoJSON.features.forEach((f) => {
                    if (!f.geometry || f.geometry.type !== "Point") return;
                    const type = f.properties && f.properties.type;
                    if (type !== "GCP" && type !== "CHECK") return;
                    const c = f.geometry.coordinates;
                    const lat = c[1];
                    const lng = c[0];
                    const isGcp = type === "GCP";
                    const size = exportMode ? 18 : 14;
                    const cls = isGcp ? "gcp-marker" : "check-marker";
                    const extra = exportMode
                        ? isGcp
                            ? " gcp-marker--choro-export"
                            : " check-marker--choro-export"
                        : isGcp
                          ? " gcp-marker--choro"
                          : " check-marker--choro";
                    const marker = L.marker([lat, lng], {
                        pane: "pane_bairros_seq",
                        zIndexOffset: isGcp ? 180 : 260,
                        draggable: !exportMode,
                        autoPan: !exportMode,
                        title: exportMode
                            ? ""
                            : (f.properties.name || type) + " — arraste para reposicionar",
                        icon: L.divIcon({
                            className: cls + extra,
                            iconSize: [size, size],
                            iconAnchor: [size / 2, size / 2],
                        }),
                    });
                    marker.ptId = f.properties && f.properties.id;
                    if (!exportMode && marker.ptId) bindControlPointDrag(marker);
                    marker.addTo(group);
                });
            },
            renderBairrosChoropleth: function (items, opts) {
                opts = opts || {};
                const exportMode = !!opts.exportMode;
                const startIdx =
                    opts.startIdx != null ? Number(opts.startIdx) : null;
                bairrosChoroplethLayerGroup.clearLayers();
                if (!items || !items.length) return;
                const palette = [
                    "#4f46e5", "#7c3aed", "#a855f7", "#d946ef", "#ec4899",
                    "#f43f5e", "#f97316", "#eab308", "#84cc16", "#22c55e",
                    "#10b981", "#14b8a6", "#06b6d4", "#0ea5e9", "#3b82f6",
                    "#6366f1", "#8b5cf6", "#c026d3", "#db2777", "#ea580c",
                    "#ca8a04", "#65a30d", "#059669", "#0891b2", "#2563eb",
                    "#4338ca", "#6d28d9", "#be185d", "#c2410c", "#a16207",
                ];
                const markerSpecs = [];
                items.forEach(({ job, seqNum, jobIndex }) => {
                    if (!job || !job.geojson) return;
                    const n = Math.max(1, Number(seqNum) || 1);
                    const color = palette[(n - 1) % palette.length];
                    L.geoJSON(job.geojson, {
                        pane: "pane_bairros_seq",
                        style: {
                            color: color,
                            weight: exportMode ? 3 : 2,
                            fillColor: color,
                            fillOpacity: exportMode ? 0.52 : 0.42,
                        },
                    }).addTo(bairrosChoroplethLayerGroup);
                    try {
                        const labelPt = getBairroLabelLatLng(job.geojson);
                        if (!labelPt) return;
                        const isPriority =
                            startIdx != null && Number(jobIndex) === startIdx;
                        const gcp = job.gcpInBairro || 0;
                        const chk = job.checkInBairro || 0;
                        const days =
                            job.daysNeeded > 0
                                ? job.daysNeeded
                                : parseInt(String(job.estDays), 10) || 0;
                        const areaTxt =
                            job.areaKm2 > 0
                                ? formatAreaKm2Ha(
                                      job.areaKm2,
                                      job.areaHa != null
                                          ? job.areaHa
                                          : job.areaKm2 * 100
                                  )
                                : "—";
                        const daysTxt =
                            days > 0
                                ? days + (days === 1 ? " dia" : " dias")
                                : "— dias";
                        markerSpecs.push({
                            lat: labelPt.lat,
                            lng: labelPt.lng,
                            geojson: job.geojson,
                            seqNum: n,
                            isPriority,
                            exportMode,
                            usePill: exportMode && items.length <= 18,
                            daysShort:
                                days > 0
                                    ? days + "d"
                                    : exportMode
                                      ? "—"
                                      : "",
                            tooltip: buildChoroplethMarkerTooltip(
                                job,
                                n,
                                areaTxt,
                                daysTxt
                            ),
                            jobNome: job.nome || "",
                        });
                    } catch (_) {}
                });
                resolveChoroplethLabelPositions(markerSpecs, exportMode);
                markerSpecs.forEach((spec) => {
                    const size = getChoroplethMarkerIconSize(spec);
                    const marker = L.marker([spec.lat, spec.lng], {
                        pane: "pane_bairros_seq",
                        icon: L.divIcon({
                            className: exportMode
                                ? "bairro-seq-marker bairro-seq-marker--export"
                                : "bairro-seq-marker",
                            html: buildChoroplethMarkerIconHtml(spec),
                            iconSize: [size.w, size.h],
                            iconAnchor: [size.w / 2, size.h / 2],
                        }),
                    });
                    if (!exportMode && spec.tooltip) {
                        marker.bindTooltip(spec.tooltip, {
                            direction: "top",
                            offset: [0, -size.h / 2 - 4],
                            opacity: 0.96,
                            className: "bairro-choro-tooltip",
                        });
                    }
                    marker.addTo(bairrosChoroplethLayerGroup);
                });
                this.appendControlPointsToChoroplethGroup(
                    bairrosChoroplethLayerGroup,
                    exportMode
                );
                applyInteractiveMapLayerVisibility();
            },
            setChoroplethCaptureMode: function (active, modeOpts) {
                modeOpts = modeOpts || {};
                window.__aeroplanChoroplethCapture = !!active;
                const captureContainer = document.getElementById("capture-zone");
                const opLeg = document.getElementById("legend-panel");
                const layersPanel = document.getElementById("map-layers-panel");
                const choroLeg = document.getElementById("bairros-choropleth-legend");
                if (captureContainer) {
                    captureContainer.classList.toggle(
                        "choropleth-capture-mode",
                        !!active
                    );
                    captureContainer.classList.toggle(
                        "choropleth-export-preview",
                        !!active && !!modeOpts.preview
                    );
                }
                if (choroLeg) {
                    choroLeg.classList.toggle(
                        "bairros-choropleth-legend--export",
                        !!active
                    );
                }
                if (opLeg) opLeg.style.visibility = active ? "hidden" : "";
                if (layersPanel) layersPanel.style.visibility = active ? "hidden" : "";
                applyInteractiveMapLayerVisibility();
            },
            captureMapImagePng: async function (filename, opts) {
                opts = opts || {};
                const captureContainer = document.getElementById("capture-zone");
                if (!captureContainer || typeof html2canvas === "undefined") {
                    throw new Error("Captura de mapa indisponível.");
                }
                const exportW = opts.width || 2560;
                const exportH = opts.height || 1440;
                const canvasScale = opts.scale || 2;
                const viewBefore = {
                    center: map.getCenter(),
                    zoom: map.getZoom(),
                };
                const captureCenter =
                    opts.center != null
                        ? L.latLng(opts.center.lat, opts.center.lng)
                        : viewBefore.center;
                const captureZoom =
                    opts.zoom != null ? Number(opts.zoom) : viewBefore.zoom;
                map.invalidateSize();
                const sizeBeforeCapture = map.getSize();
                const oldFlex = captureContainer.style.flex;
                const oldPosition = captureContainer.style.position;
                const oldWidth = captureContainer.style.width;
                const oldHeight = captureContainer.style.height;
                const oldZ = captureContainer.style.zIndex;
                captureContainer.style.flex = "none";
                captureContainer.style.position = "absolute";
                captureContainer.style.width = exportW + "px";
                captureContainer.style.height = exportH + "px";
                captureContainer.style.top = "0";
                captureContainer.style.left = "0";
                captureContainer.style.zIndex = "-1";
                captureContainer.classList.add("aeroplan-pdf-capture");
                map.invalidateSize();
                let zoomForCapture = captureZoom;
                const sizeAfterResize = map.getSize();
                if (
                    opts.compensateResize !== false &&
                    sizeBeforeCapture &&
                    sizeAfterResize &&
                    sizeBeforeCapture.x > 0 &&
                    sizeAfterResize.x > 0
                ) {
                    const comp = Math.log2(
                        sizeAfterResize.x / sizeBeforeCapture.x
                    );
                    if (isFinite(comp) && Math.abs(comp) > 0.02) {
                        zoomForCapture += comp;
                    }
                }
                zoomForCapture = Math.min(20, Math.max(9, zoomForCapture));
                map.setView(captureCenter, zoomForCapture, { animate: false });
                await new Promise((r) => map.whenReady(r));
                await new Promise((r) =>
                    requestAnimationFrame(() => requestAnimationFrame(r))
                );
                const tileLayers = [];
                map.eachLayer((ly) => {
                    if (ly instanceof L.TileLayer) tileLayers.push(ly);
                });
                await new Promise((resolve) => {
                    if (!tileLayers.length) {
                        setTimeout(resolve, 1400);
                        return;
                    }
                    let pending = tileLayers.length;
                    let done = false;
                    const finish = () => {
                        if (done) return;
                        done = true;
                        setTimeout(resolve, 1100);
                    };
                    tileLayers.forEach((ly) => {
                        try {
                            ly.redraw();
                        } catch (_) {}
                        ly.once("load", () => {
                            pending--;
                            if (pending <= 0) finish();
                        });
                    });
                    setTimeout(finish, 10000);
                });
                if (
                    window.__aeroplanChoroplethCapture === true &&
                    typeof window.fitBairrosChoroplethLegendForCapture ===
                        "function"
                ) {
                    window.fitBairrosChoroplethLegendForCapture(
                        exportW,
                        exportH
                    );
                    map.invalidateSize();
                    await new Promise((r) =>
                        requestAnimationFrame(() => requestAnimationFrame(r))
                    );
                }
                if (
                    opts.choroplethItems &&
                    opts.choroplethItems.length &&
                    typeof this.renderBairrosChoropleth === "function"
                ) {
                    this.renderBairrosChoropleth(opts.choroplethItems, {
                        exportMode: true,
                        startIdx: opts.choroplethStartIdx,
                    });
                    map.invalidateSize();
                    await new Promise((r) =>
                        requestAnimationFrame(() => requestAnimationFrame(r))
                    );
                }
                const dataUrl = (
                    await html2canvas(captureContainer, {
                        useCORS: true,
                        allowTaint: true,
                        scale: canvasScale,
                        width: exportW,
                        height: exportH,
                        windowWidth: exportW,
                        windowHeight: exportH,
                        backgroundColor: "#010409",
                        logging: false,
                        imageTimeout: 20000,
                    })
                ).toDataURL("image/png", 1);
                captureContainer.style.flex = oldFlex;
                captureContainer.style.position = oldPosition;
                captureContainer.style.width = oldWidth;
                captureContainer.style.height = oldHeight;
                captureContainer.style.zIndex = oldZ;
                captureContainer.classList.remove("aeroplan-pdf-capture");
                if (
                    typeof window.resetBairrosChoroplethLegendCaptureLayout ===
                    "function"
                ) {
                    window.resetBairrosChoroplethLegendCaptureLayout();
                }
                map.invalidateSize();
                map.setView(viewBefore.center, viewBefore.zoom, { animate: false });
                const a = document.createElement("a");
                a.href = dataUrl;
                a.download = filename || "AeroPlan_mapa_bairros.png";
                document.body.appendChild(a);
                a.click();
                a.remove();
            },
            snapshot: snapshotPlanningForBatch,
            restore: restorePlanningFromBatch,
        };

        window.onload = init;
