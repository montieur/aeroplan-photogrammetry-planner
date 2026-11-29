/**
 * Planeamento em lote: pasta com um KML por bairro → malha + cronograma em cascata → PDF por bairro.
 * O mapa permanece fixo (área de campanha + um bairro em pré-visualização); o lote corre só ao pedir.
 */
(function () {
    "use strict";

    let bairrosKmlJobs = [];
    let bairrosFolderLabel = "";
    let cascadeTimer = null;
    let cascadeToken = 0;
    let cascadeRunning = false;
    let cascadeActive = false;
    let planningSnapshot = null;
    let cascadeStartIndex = 0;
    let renderPanelScheduled = false;
    let previewDebounceTimer = null;
    let choroplethExportSession = null;
    let legendCaptureLayoutBackup = null;

    function backupLegendInlineStyle(el) {
        if (!el) return {};
        return {
            width: el.style.width,
            height: el.style.height,
            maxHeight: el.style.maxHeight,
            minHeight: el.style.minHeight,
            fontSize: el.style.fontSize,
            flex: el.style.flex,
            flexBasis: el.style.flexBasis,
            columnCount: el.style.columnCount,
            columnGap: el.style.columnGap,
        };
    }

    function restoreLegendInlineStyle(el, backup) {
        if (!el || !backup) return;
        Object.keys(backup).forEach((key) => {
            el.style[key] = backup[key];
        });
    }

    /** Garante legenda completa dentro do quadro PNG (colunas + escala de texto). */
    window.fitBairrosChoroplethLegendForCapture = function (exportW, exportH) {
        const shell = document.getElementById("bairros-choropleth-legend");
        const body = document.getElementById("bairros-choropleth-legend-body");
        if (!shell || !body || shell.classList.contains("hidden")) {
            return null;
        }

        window.resetBairrosChoroplethLegendCaptureLayout();

        legendCaptureLayoutBackup = {
            shell: backupLegendInlineStyle(shell),
            body: backupLegendInlineStyle(body),
        };

        const itemCount = body.querySelectorAll(".choropleth-row").length;
        const legendWidth = Math.min(
            660,
            Math.max(420, Math.round(Number(exportW) * 0.46))
        );
        const maxH = Math.max(320, Number(exportH) - 8);
        const isExport = shell.classList.contains(
            "bairros-choropleth-legend--export"
        );
        const baseFont = isExport ? 14 : 10;
        const minFont = isExport ? 9.5 : 5.5;
        const maxCols = isExport ? 3 : 4;
        const startCols =
            isExport && itemCount > 20
                ? 2
                : isExport && itemCount > 10
                  ? 2
                  : 1;

        shell.style.flex = "0 0 " + legendWidth + "px";
        shell.style.flexBasis = legendWidth + "px";
        shell.style.width = legendWidth + "px";
        shell.style.height = "auto";
        shell.style.maxHeight = maxH + "px";
        shell.style.minHeight = "0";
        body.style.columnFill = "balance";

        let applied = { cols: startCols, fontSize: baseFont, legendWidth: legendWidth };

        outer: for (let cols = startCols; cols <= maxCols; cols++) {
            body.style.columnCount = cols > 1 ? String(cols) : "";
            body.style.columnGap = cols > 1 ? (cols >= 3 ? "16px" : "20px") : "";
            for (let fs = baseFont; fs >= minFont; fs -= 0.5) {
                shell.style.fontSize = fs + "px";
                void shell.offsetHeight;
                if (shell.scrollHeight <= maxH + 1) {
                    applied = {
                        cols: cols,
                        fontSize: fs,
                        legendWidth: legendWidth,
                    };
                    break outer;
                }
            }
        }

        if (shell.scrollHeight > maxH + 1) {
            shell.style.fontSize = minFont + "px";
            body.style.columnCount = String(maxCols);
            body.style.columnGap = "10px";
            applied = { cols: maxCols, fontSize: minFont, legendWidth: legendWidth };
        }

        legendCaptureLayoutBackup.applied = applied;
        return applied;
    };

    window.resetBairrosChoroplethLegendCaptureLayout = function () {
        const shell = document.getElementById("bairros-choropleth-legend");
        const body = document.getElementById("bairros-choropleth-legend-body");
        const backup = legendCaptureLayoutBackup;
        if (shell && backup && backup.shell) {
            restoreLegendInlineStyle(shell, backup.shell);
        }
        if (body && backup && backup.body) {
            restoreLegendInlineStyle(body, backup.body);
        }
        legendCaptureLayoutBackup = null;
    };

    function nomeFromKmlFilename(name) {
        return String(name || "bairro")
            .replace(/\.(kml|kmz)$/i, "")
            .replace(/_/g, " ")
            .trim();
    }

    function sanitizePdfBase(name) {
        return String(name || "bairro")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[\\/:*?"<>|]/g, "")
            .replace(/\s+/g, "_")
            .replace(/_+/g, "_")
            .slice(0, 72) || "bairro";
    }

    /** Nome do PDF com ordem de execução (01_, 02_, …) para ordenar no explorador de ficheiros. */
    function buildSequentialPdfFilename(job, sequenceNum, totalInSequence) {
        const total = Math.max(1, totalInSequence || bairrosKmlJobs.length || 1);
        const seq = Math.max(1, Math.min(total, Number(sequenceNum) || 1));
        const padLen = Math.max(2, String(total).length);
        const prefix = String(seq).padStart(padLen, "0");
        const base = sanitizePdfBase(job.nome);
        return prefix + "_" + base + "_PlanoVoo.pdf";
    }

    function statusLabel(st) {
        const m = {
            pending: "Aguarda",
            processing: "A calcular…",
            done: "Pronto",
            stale: "Desatual.",
            error: "Erro",
        };
        return m[st] || st;
    }

    function escapeHtmlAttr(s) {
        return String(s == null ? "" : s)
            .replace(/&/g, "&amp;")
            .replace(/"/g, "&quot;")
            .replace(/</g, "&lt;");
    }

    window.hasBairrosKmlBatch = function () {
        return bairrosKmlJobs.length > 0;
    };

    function syncChoroplethPointCounts(order) {
        order.forEach((idx) => {
            const job = bairrosKmlJobs[idx];
            if (!job) return;
            if (
                typeof window.countControlPointsInGeojson === "function" &&
                job.geojson
            ) {
                const pts = window.countControlPointsInGeojson(job.geojson);
                job.gcpInBairro = pts.gcp;
                job.checkInBairro = pts.check;
                job.pointsInBairro = pts.total;
            }
        });
    }

    async function previewChoroplethScheduleForOrder(startIdx) {
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length) return;
        await ensureBairrosRoutePoints();
        bairrosKmlJobs.forEach((job) => syncJobCheckCountsForOrder(job));
        const order = buildOperationalSequenceIndices(startIdx);
        const campaignStart = getPlanningStartDateFromDom();
        if (!campaignStart) return;
        let scheduleState = createInitialScheduleState(campaignStart);
        window.__bairrosCascadeActive = true;
        try {
            for (let s = 0; s < order.length; s++) {
                const job = bairrosKmlJobs[order[s]];
                const gj = await readJobGeojson(job);
                await api.setAoiFromGeojson(gj, job.filename, {
                    skipWeather: true,
                    skipAirspace: true,
                    displayName: job.nome,
                    fitMap: false,
                });
                const raw = captureFlightMetricsOnly(api);
                if (raw && scheduleState) {
                    if (typeof api.getAoiPolygonCount === "function") {
                        raw.aoiPolygonCount = api.getAoiPolygonCount();
                    }
                    const scheduled = scheduleJobMetricsInCampaign(
                        raw,
                        scheduleState
                    );
                    applyPreviewMetricsToJob(job, scheduled.metrics);
                    job.scheduleTextPreview =
                        scheduled.metrics.scheduleTextCompact ||
                        scheduled.metrics.scheduleText;
                    scheduleState = enforceSequentialScheduleState(
                        job,
                        scheduled.nextState
                    );
                }
                if (typeof window.countControlPointsInGeojson === "function") {
                    const pts = window.countControlPointsInGeojson(gj);
                    job.gcpInBairro = pts.gcp;
                    job.checkInBairro = pts.check;
                    job.pointsInBairro = pts.total;
                }
            }
        } finally {
            window.__bairrosCascadeActive = false;
        }
    }

    window.refreshBairrosChoroplethDisplay = async function (opts) {
        opts = opts || {};
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length || cascadeRunning) return;
        const startIdx = getCascadeStartIndex();
        if (opts.schedulePreview !== false) {
            await previewChoroplethScheduleForOrder(startIdx);
        } else {
            bairrosKmlJobs.forEach((job) => syncJobCheckCountsForOrder(job));
        }
        const order = buildOperationalSequenceIndices(startIdx);
        syncChoroplethPointCounts(order);
        const items = buildChoroplethItemsFromOrder(order);
        const legendShell = document.getElementById("bairros-choropleth-legend");
        const legendBody = document.getElementById("bairros-choropleth-legend-body");
        if (legendShell && legendBody) {
            legendBody.innerHTML = buildChoroplethLegendHtml(order, startIdx);
            legendShell.classList.remove("hidden");
            legendShell.setAttribute("aria-hidden", "false");
        }
        if (
            opts.fitMap !== false &&
            typeof api.fitMapToChoroplethExtent === "function"
        ) {
            api.fitMapToChoroplethExtent(items, { bufferKm: 0.2 });
        }
        if (typeof api.renderBairrosChoropleth === "function") {
            api.renderBairrosChoropleth(items, {
                startIdx,
                exportMode: !!opts.exportMode,
            });
        }
        if (opts.schedulePreview !== false) {
            scheduleRenderBairrosJobsPanel();
            updateCampaignSequenceSummary(startIdx);
            if (typeof window.updateCampaignPeriodFromBatch === "function") {
                window.updateCampaignPeriodFromBatch();
            }
            if (typeof window.updateMissionSummaryDisplays === "function") {
                window.updateMissionSummaryDisplays();
            }
        }
        const metaEl = document.getElementById("bairros-batch-meta");
        if (metaEl) {
            metaEl.textContent = formatBairrosBatchMetaLine(startIdx);
        }
    };

    function buildChoroplethItemsFromOrder(order) {
        return order.map((idx, s) => ({
            job: bairrosKmlJobs[idx],
            seqNum: s + 1,
            jobIndex: idx,
        }));
    }

    function clearBairrosScheduleState() {
        bairrosKmlJobs.forEach((j) => {
            j.sequenceNum = null;
            j.scheduleStartIso = null;
            j.scheduleEndIso = null;
            j.scheduleText = "—";
            j.estDays = "—";
            j.flightWindowRows = [];
            j.totalTimeMin = 0;
        });
    }

    function formatJobAreaLine(job) {
        if (!job) return "—";
        const km = Number(job.areaKm2) || 0;
        const ha =
            job.areaHa != null && !Number.isNaN(Number(job.areaHa))
                ? Number(job.areaHa)
                : km * 100;
        if (km <= 0 && ha <= 0) return "—";
        if (typeof window.AEROPLAN_BATCH !== "undefined" && window.AEROPLAN_BATCH.formatAreaKm2Ha) {
            return window.AEROPLAN_BATCH.formatAreaKm2Ha(km, ha);
        }
        return ha.toFixed(1) + " ha · " + km.toFixed(2) + " km²";
    }

    function syncJobAreaFromGeojson(job) {
        if (!job) return;
        const api = window.AEROPLAN_BATCH;
        if (!api || typeof api.computeGeojsonAreaMetrics !== "function") return;
        const gj = job.geojson;
        if (!gj) return;
        const m = api.computeGeojsonAreaMetrics(gj);
        job.areaKm2 = m.areaKm2;
        job.areaHa = m.areaHa;
        job.areaM2 = m.areaM2;
        job.polygonPartCount = m.polygonCount;
    }

    async function refreshAllBairrosJobAreas() {
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length) return;
        for (const job of bairrosKmlJobs) {
            if (!job.geojson && job.file && typeof api.parseKmlFile === "function") {
                try {
                    job.geojson = await api.parseKmlFile(job.file);
                    cacheJobRoutePoint(job);
                } catch (_) {}
            }
            syncJobAreaFromGeojson(job);
        }
    }

    function sumBairrosAreaMetrics() {
        let totalKm2 = 0;
        let totalHa = 0;
        bairrosKmlJobs.forEach((j) => {
            const km = Math.max(0, Number(j.areaKm2) || 0);
            const ha =
                j.areaHa != null && !Number.isNaN(Number(j.areaHa))
                    ? Number(j.areaHa)
                    : km * 100;
            totalKm2 += km;
            totalHa += ha;
        });
        return { totalKm2, totalHa };
    }

    function formatLidarPointsAggregate(n) {
        const v = Math.max(0, Number(n) || 0);
        if (v <= 0) return "—";
        if (v >= 1e9) return (v / 1e9).toFixed(2) + " B";
        if (v >= 1e6) return (v / 1e6).toFixed(1) + " M";
        if (v >= 1e3) return (v / 1e3).toFixed(1) + " k";
        return String(Math.round(v));
    }

    window.computeCampaignMissionTotals = function () {
        const st = window.stats || {};
        const areaEmpty = { totalKm2: 0, totalHa: 0 };
        const batchArea =
            bairrosKmlJobs.length > 0 ? sumBairrosAreaMetrics() : areaEmpty;
        if (!bairrosKmlJobs.length) {
            let totalTimeMin = 0;
            if (typeof window.computeFlightTimeMinFromMetrics === "function") {
                totalTimeMin = window.computeFlightTimeMinFromMetrics({
                    totalTimeMin: 0,
                    estTime: (document.getElementById("est-time") || {}).textContent,
                    distanceKm: st.distanceKm,
                    numLines: st.numLines,
                });
            }
            if (totalTimeMin <= 0) {
                totalTimeMin = parseEstTimeToMinutesFromUi(
                    (document.getElementById("est-time") || {}).textContent
                );
            }
            const km = Math.max(0, Number(st.areaKm2) || 0);
            const ha =
                st.areaHa != null && !Number.isNaN(Number(st.areaHa))
                    ? Number(st.areaHa)
                    : km * 100;
            return {
                polygonCount: 1,
                plannedCount: st.distanceKm > 0 ? 1 : 0,
                totalTimeMin,
                timeLabel:
                    totalTimeMin > 0
                        ? formatMinutesAsEstTime(totalTimeMin)
                        : "—",
                totalAreaKm2: km,
                totalAreaHa: ha,
                totalImages: Math.max(0, Number(st.imagesCount) || 0),
                lidarPointsRaw: Math.max(0, Number(st.lidarPointsRaw) || 0),
                lidarLabel: st.lidarPoints || "—",
            };
        }
        let totalTimeMin = 0;
        let totalImages = 0;
        let totalLidarRaw = 0;
        let plannedCount = 0;
        bairrosKmlJobs.forEach((j) => {
            const t =
                Math.max(0, Number(j.totalTimeMin) || 0) ||
                parseEstTimeToMinutesFromUi(j.estTime);
            if (t > 0) {
                totalTimeMin += t;
                plannedCount += 1;
            }
            totalImages += Math.max(0, Number(j.imagesCount) || 0);
            totalLidarRaw += Math.max(0, Number(j.lidarPointsRaw) || 0);
        });
        return {
            polygonCount: bairrosKmlJobs.length,
            plannedCount,
            totalTimeMin,
            timeLabel:
                totalTimeMin > 0 ? formatMinutesAsEstTime(totalTimeMin) : "—",
            totalAreaKm2: batchArea.totalKm2,
            totalAreaHa: batchArea.totalHa,
            totalImages,
            lidarPointsRaw: totalLidarRaw,
            lidarLabel: formatLidarPointsAggregate(totalLidarRaw),
        };
    };

    /** Estima fotos/LiDAR/área por polígono (soma campanha) sem replanejar cronograma. */
    window.estimateAllBairrosAcquisitionMetrics = async function () {
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length || cascadeRunning) return false;
        window.__bairrosCascadeActive = true;
        try {
            for (const job of bairrosKmlJobs) {
                const gj = await readJobGeojson(job);
                await api.setAoiFromGeojson(gj, job.filename, {
                    skipWeather: true,
                    skipAirspace: true,
                    displayName: job.nome,
                    fitMap: false,
                });
                const raw = captureFlightMetricsOnly(api);
                if (!raw) continue;
                job.areaKm2 = raw.areaKm2;
                job.areaHa = raw.areaHa;
                job.imagesCount = Math.max(0, Number(raw.imagesCount) || 0);
                job.lidarPointsRaw = Math.max(0, Number(raw.lidarPointsRaw) || 0);
                job.lidarPoints = raw.lidarPoints || "—";
                if (!job.totalTimeMin && raw.totalTimeMin > 0) {
                    job.totalTimeMin = raw.totalTimeMin;
                }
                if (job.estTime === "—" && raw.estTime) {
                    job.estTime = raw.estTime;
                }
                syncJobAreaFromGeojson(job);
            }
        } finally {
            window.__bairrosCascadeActive = false;
        }
        if (typeof window.updateMissionSummaryDisplays === "function") {
            window.updateMissionSummaryDisplays();
        }
        scheduleRenderBairrosJobsPanel();
        return true;
    };

    function applyPreviewMetricsToJob(job, metrics) {
        if (!job || !metrics) return;
        job.estTime = metrics.estTime;
        job.estFlights = metrics.estFlights;
        job.distanceKm = metrics.distanceKm;
        job.numLines = metrics.numLines;
        job.areaKm2 = metrics.areaKm2;
        if (metrics.areaHa != null) {
            job.areaHa = metrics.areaHa;
        } else if (metrics.areaKm2 > 0) {
            job.areaHa = metrics.areaKm2 * 100;
        }
        job.totalTimeMin = metrics.totalTimeMin || 0;
        job.daysNeeded = metrics.daysNeeded || 0;
        job.estDays = metrics.estDays || "—";
        job.scheduleStartIso = metrics.scheduleStartIso || null;
        job.scheduleEndIso = metrics.scheduleEndIso || null;
        job.scheduleText =
            metrics.scheduleTextCompact ||
            metrics.scheduleText ||
            job.scheduleText;
        job.flightWindowRows = metrics.flightWindowRows || [];
        job.imagesCount = Math.max(0, Number(metrics.imagesCount) || 0);
        job.lidarPoints = metrics.lidarPoints || "—";
        job.lidarPointsRaw = Math.max(0, Number(metrics.lidarPointsRaw) || 0);
        if (metrics.aoiPolygonCount != null) {
            job.aoiPolygonCount = metrics.aoiPolygonCount;
        }
    }

    window.__fitBairrosChoroplethOnMap = function () {
        if (typeof window.refreshBairrosChoroplethDisplay === "function") {
            window.refreshBairrosChoroplethDisplay({
                fitMap: true,
                schedulePreview: false,
            });
            return true;
        }
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length) return false;
        const order = buildOperationalSequenceIndices(getCascadeStartIndex());
        if (typeof api.fitMapToChoroplethExtent !== "function") return false;
        return api.fitMapToChoroplethExtent(
            buildChoroplethItemsFromOrder(order),
            { bufferKm: 0.2 }
        );
    };

    function getCascadeStartIndex() {
        const sel = document.getElementById("bairros-cascade-start");
        if (sel && bairrosKmlJobs.length) {
            const v = parseInt(sel.value, 10);
            if (!Number.isNaN(v)) {
                return Math.max(0, Math.min(bairrosKmlJobs.length - 1, v));
            }
        }
        return Math.max(
            0,
            Math.min(bairrosKmlJobs.length ? bairrosKmlJobs.length - 1 : 0, cascadeStartIndex)
        );
    }

    function getJobRoutePoint(job) {
        if (!job) return null;
        if (
            job.labelLat != null &&
            job.labelLng != null &&
            Number.isFinite(job.labelLat) &&
            Number.isFinite(job.labelLng)
        ) {
            return { lat: job.labelLat, lng: job.labelLng };
        }
        if (job.geojson && typeof window.getBairroLabelLatLng === "function") {
            const ll = window.getBairroLabelLatLng(job.geojson);
            if (ll) {
                job.labelLat = ll.lat;
                job.labelLng = ll.lng;
                return ll;
            }
        }
        return null;
    }

    function cacheJobRoutePoint(job) {
        getJobRoutePoint(job);
    }

    async function ensureBairrosRoutePoints() {
        const pending = bairrosKmlJobs.filter(
            (j) => getJobRoutePoint(j) == null
        );
        if (!pending.length) return true;
        await Promise.all(
            pending.map(async (job) => {
                try {
                    await readJobGeojson(job);
                } catch (_) {}
            })
        );
        return true;
    }

    function syncJobCheckCountsForOrder(job) {
        if (
            !job ||
            typeof window.countControlPointsInGeojson !== "function" ||
            !job.geojson
        ) {
            return;
        }
        const pts = window.countControlPointsInGeojson(job.geojson);
        job.gcpInBairro = pts.gcp;
        job.checkInBairro = pts.check;
        job.pointsInBairro = pts.total;
    }

    function getJobMinCheckNumber(job) {
        let minNum = Infinity;
        if (
            typeof window.getCheckFeaturesInGeojson !== "function" ||
            !job ||
            !job.geojson
        ) {
            return minNum;
        }
        window.getCheckFeaturesInGeojson(job.geojson).forEach((f) => {
            const n =
                typeof window.parseCheckPointNumber === "function"
                    ? window.parseCheckPointNumber(
                          f.properties && f.properties.name
                      )
                    : null;
            if (n != null && n < minNum) minNum = n;
        });
        return minNum;
    }

    function getJobCheckAnchor(job) {
        if (
            typeof window.getCheckFeaturesInGeojson === "function" &&
            job &&
            job.geojson &&
            typeof turf !== "undefined"
        ) {
            const checks = window.getCheckFeaturesInGeojson(job.geojson);
            if (checks.length) {
                const fc = turf.featureCollection(checks);
                const c = turf.centroid(fc);
                return {
                    lat: c.geometry.coordinates[1],
                    lng: c.geometry.coordinates[0],
                };
            }
        }
        return getJobRoutePoint(job);
    }

    function distanceKmBetweenAnchors(a, b) {
        if (!a || !b || typeof turf === "undefined") return Infinity;
        return turf.distance(
            turf.point([a.lng, a.lat]),
            turf.point([b.lng, b.lat]),
            { units: "kilometers" }
        );
    }

    function campaignHasDistributedChecks() {
        if (window.stats && (window.stats.checkCount || 0) > 0) {
            return true;
        }
        return bairrosKmlJobs.some((j) => (j.checkInBairro || 0) > 0);
    }

    function compareCheckOrderKeys(key, bestKey) {
        return (
            bestKey == null ||
            key[0] < bestKey[0] ||
            (key[0] === bestKey[0] && key[1] < bestKey[1]) ||
            (key[0] === bestKey[0] &&
                key[1] === bestKey[1] &&
                key[2] < bestKey[2]) ||
            (key[0] === bestKey[0] &&
                key[1] === bestKey[1] &&
                key[2] === bestKey[2] &&
                key[3] < bestKey[3])
        );
    }

    /** Greedy entre bairros com CHECK (não inclui fromIdx no resultado). */
    function orderIndicesByGreedyChecks(fromIdx, candidates) {
        const rest = candidates.slice();
        const out = [];
        let current = fromIdx;
        while (rest.length) {
            const curAnchor = getJobCheckAnchor(bairrosKmlJobs[current]);
            let bestIdx = rest[0];
            let bestKey = null;
            rest.forEach((idx) => {
                const job = bairrosKmlJobs[idx];
                const checks = job.checkInBairro || 0;
                const minChk = getJobMinCheckNumber(job);
                const dist = distanceKmBetweenAnchors(
                    curAnchor,
                    getJobCheckAnchor(job)
                );
                const key = [-checks, minChk, dist, idx];
                if (compareCheckOrderKeys(key, bestKey)) {
                    bestKey = key;
                    bestIdx = idx;
                }
            });
            rest.splice(rest.indexOf(bestIdx), 1);
            out.push(bestIdx);
            current = bestIdx;
        }
        return out;
    }

    /** Proximidade geográfica (não inclui fromIdx no resultado). */
    function orderIndicesByProximity(fromIdx, candidates) {
        const rest = candidates.slice();
        const out = [];
        let current = fromIdx;
        while (rest.length) {
            const cur = getJobRoutePoint(bairrosKmlJobs[current]);
            let bestRi = 0;
            let bestD = Infinity;
            for (let ri = 0; ri < rest.length; ri++) {
                const idx = rest[ri];
                const pt = getJobRoutePoint(bairrosKmlJobs[idx]);
                if (!cur || !pt) continue;
                const d = distanceKmBetweenAnchors(cur, pt);
                if (d < bestD) {
                    bestD = d;
                    bestRi = ri;
                }
            }
            const pick = rest.splice(bestRi, 1)[0];
            out.push(pick);
            current = pick;
        }
        return out;
    }

    /** Ordem: 1.º = polígono prioritário (★); restantes = vizinho mais próximo em cadeia. */
    function buildOperationalSequenceIndices(startIdx) {
        const n = bairrosKmlJobs.length;
        if (!n) return [];
        startIdx = Math.max(0, Math.min(n - 1, startIdx));
        bairrosKmlJobs.forEach((job) => syncJobCheckCountsForOrder(job));

        const remaining = [];
        for (let i = 0; i < n; i++) {
            if (i !== startIdx) remaining.push(i);
        }

        return [startIdx, ...orderIndicesByProximity(startIdx, remaining)];
    }

    function getOperationalSequenceContext() {
        const startIdx = getCascadeStartIndex();
        return {
            startIdx,
            order: buildOperationalSequenceIndices(startIdx),
            priorityJob: bairrosKmlJobs[startIdx] || null,
        };
    }

    /** Fallback quando ainda não há CHECK distribuídos. */
    function buildOperationalSequenceIndicesByProximity(startIdx, remaining) {
        return [startIdx, ...orderIndicesByProximity(startIdx, remaining)];
    }

    function sequenceNumForIndex(idx, startIdx) {
        const order = buildOperationalSequenceIndices(startIdx);
        const pos = order.indexOf(idx);
        return pos === -1 ? null : pos + 1;
    }

    function isScheduleAlignedWithOrder(order) {
        if (!order.length) return true;
        return order.every((idx, s) => {
            const j = bairrosKmlJobs[idx];
            return (
                j &&
                j.status === "done" &&
                j.scheduleStartIso &&
                j.sequenceNum === s + 1
            );
        });
    }

    window.setBairrosCascadeStart = async function (index) {
        if (!bairrosKmlJobs.length) return;
        cascadeStartIndex = Math.max(
            0,
            Math.min(bairrosKmlJobs.length - 1, Number(index) || 0)
        );
        const sel = document.getElementById("bairros-cascade-start");
        if (sel) sel.value = String(cascadeStartIndex);
        markJobsStaleFrom();
        scheduleRenderBairrosJobsPanel();
        await ensureBairrosRoutePoints();
        await window.refreshBairrosChoroplethDisplay({ fitMap: true });
        window.previewBairroPlanningAtStart(false);
    };

    function populateCascadeStartSelect() {
        const sel = document.getElementById("bairros-cascade-start");
        if (!sel) return;
        if (!bairrosKmlJobs.length) {
            sel.innerHTML = "";
            return;
        }
        const cur = getCascadeStartIndex();
        sel.innerHTML = bairrosKmlJobs
            .map(
                (j, i) =>
                    `<option value="${i}">${i + 1}. ${escapeHtmlAttr(j.nome)}</option>`
            )
            .join("");
        sel.value = String(cur);
        cascadeStartIndex = cur;
    }

    function scheduleRenderBairrosJobsPanel() {
        if (renderPanelScheduled) return;
        renderPanelScheduled = true;
        requestAnimationFrame(() => {
            renderPanelScheduled = false;
            window.renderBairrosJobsPanel();
        });
    }

    function formatBairrosBatchMetaLine(startIdx) {
        const priJob = bairrosKmlJobs[startIdx];
        if (!priJob) {
            return bairrosFolderLabel
                ? `${bairrosKmlJobs.length} KML · prioritário #${startIdx + 1} · ${bairrosFolderLabel}`
                : `${bairrosKmlJobs.length} KML · prioritário #${startIdx + 1} · ordem por proximidade`;
        }
        const gcp = priJob.gcpInBairro || 0;
        const chk = priJob.checkInBairro || 0;
        const days =
            priJob.daysNeeded > 0
                ? priJob.daysNeeded
                : parseInt(String(priJob.estDays), 10) || 0;
        const ptsPart =
            gcp + chk > 0
                ? `${gcp} GCP + ${chk} check`
                : "sem pontos no bairro";
        const daysPart =
            days > 0
                ? `${days} dia(s) operacionais`
                : "dias: defina data início";
        return `${bairrosKmlJobs.length} KML · ★ ${priJob.nome} · ${formatJobAreaLine(priJob)} · ${daysPart}${bairrosFolderLabel ? " · " + bairrosFolderLabel : ""}`;
    }

    function renderBairrosAreaTotalRow() {
        const totals = sumBairrosAreaMetrics();
        if (!bairrosKmlJobs.length || totals.totalKm2 <= 0) return "";
        const areaLine =
            typeof window.AEROPLAN_BATCH !== "undefined" &&
            window.AEROPLAN_BATCH.formatAreaKm2Ha
                ? window.AEROPLAN_BATCH.formatAreaKm2Ha(
                      totals.totalKm2,
                      totals.totalHa
                  )
                : totals.totalHa.toFixed(1) +
                  " ha · " +
                  totals.totalKm2.toFixed(2) +
                  " km²";
        return (
            `<tr class="border-t border-violet-500/40 bg-violet-950/25">` +
            `<td colspan="3" class="py-1.5 pr-2 text-right font-black uppercase text-[8px] text-violet-300">Total campanha</td>` +
            `<td class="py-1.5 pr-2 text-right font-mono font-bold text-emerald-300">${escapeHtmlAttr(areaLine)}</td>` +
            `<td colspan="4" class="py-1.5 text-right text-[8px] text-slate-500">${bairrosKmlJobs.length} polígono(s)</td>` +
            `</tr>`
        );
    }

    window.renderBairrosJobsPanel = function () {
        const panel = document.getElementById("bairros-batch-panel");
        const tbody = document.getElementById("bairros-batch-tbody");
        const meta = document.getElementById("bairros-batch-meta");
        const btnPdf = document.getElementById("btn-export-bairros-pdfs");
        const btnPdfUnico = document.getElementById("btn-export-bairros-pdf-unico");
        const exportBar = document.getElementById("bairros-batch-exports");
        const btnCalc = document.getElementById("btn-bairros-calc-cascade");
        if (!panel || !tbody) return;
        if (!bairrosKmlJobs.length) {
            panel.classList.add("hidden");
            if (exportBar) exportBar.classList.add("hidden");
            return;
        }
        panel.classList.remove("hidden");
        if (exportBar) exportBar.classList.remove("hidden");
        populateCascadeStartSelect();
        const startIdx = getCascadeStartIndex();
        if (meta) {
            meta.textContent = formatBairrosBatchMetaLine(startIdx);
        }
        bairrosKmlJobs.forEach((job) => {
            syncJobCheckCountsForOrder(job);
            if (job.geojson) syncJobAreaFromGeojson(job);
        });
        const order = buildOperationalSequenceIndices(startIdx);
        const displayIndices = order.concat(
            bairrosKmlJobs.map((_, i) => i).filter((i) => order.indexOf(i) === -1)
        );
        tbody.innerHTML = displayIndices
            .map((idx) => {
                const j = bairrosKmlJobs[idx];
                const st = j.status || "pending";
                const isStart = idx === startIdx;
                const execPos = order.indexOf(idx);
                const seqOrd =
                    execPos >= 0
                        ? execPos + 1
                        : j.sequenceNum != null
                          ? j.sequenceNum
                          : sequenceNumForIndex(idx, startIdx);
                const ordCell = `<span class="font-mono text-violet-300">${seqOrd != null ? seqOrd : "…"}</span>`;
                const stCls =
                    st === "done"
                        ? "text-emerald-400"
                        : st === "error"
                          ? "text-red-400"
                          : st === "processing"
                            ? "text-amber-300"
                            : st === "stale"
                              ? "text-slate-500"
                              : "text-slate-500";
                const stText = statusLabel(st);
                const rowCls = isStart
                    ? "border-b border-violet-500/50 bg-violet-950/40 cursor-pointer"
                    : "border-b border-slate-800/80 cursor-pointer hover:bg-slate-900/50";
                return `<tr class="${rowCls}" data-bairro-idx="${idx}" onclick="setBairrosCascadeStart(${idx})" title="${isStart ? "Polígono prioritário — 1.º na sequência (depois por proximidade)" : "Clique para definir como prioritário — ordem seguinte a partir deste polígono"}">
                    <td class="py-1.5 pr-1 text-center w-6">${ordCell}</td>
                    <td class="py-1 pr-2 max-w-[120px]" onclick="event.stopPropagation()">
                        <input type="text" class="bairro-rename-input w-full bg-[#0a0d14] border border-slate-700 rounded px-1 py-0.5 text-[9px] font-bold truncate ${isStart ? "text-violet-200 border-violet-500/50" : "text-slate-200"}" value="${escapeHtmlAttr(j.nome)}" title="Nome da camada — duplo-clique ou edite aqui" onchange="renameBairroJob(${idx}, this.value)" onkeydown="if(event.key==='Enter'){event.preventDefault();this.blur();}" />
                    </td>
                    <td class="py-1.5 pr-2 font-mono text-slate-500 text-[8px] max-w-[90px] truncate" title="${escapeHtmlAttr(j.sourceFile ? j.sourceFile + " · " + j.filename : j.filename)}">${escapeHtmlAttr(j.sourceFile || j.filename)}</td>
                    <td class="py-1.5 pr-2 text-right font-mono font-bold text-emerald-300 whitespace-nowrap" title="Área geodésica (SIRGAS2000/WGS84)">${escapeHtmlAttr(formatJobAreaLine(j))}</td>
                    <td class="py-1.5 pr-2 text-right font-mono text-amber-200">${j.estTime || "—"}</td>
                    <td class="py-1.5 pr-2 text-right font-mono text-slate-400">${j.estDays || "—"}</td>
                    <td class="py-1.5 pr-2 font-mono text-[8px] text-violet-300 max-w-[100px] truncate" title="${escapeHtmlAttr(j.scheduleText || "")}">${j.scheduleText || "—"}</td>
                    <td class="py-1.5 text-right font-mono text-[8px] ${stCls}">${stText}</td>
                </tr>`;
            })
            .join("") + renderBairrosAreaTotalRow();
        if (typeof window.updateMissionSummaryDisplays === "function") {
            window.updateMissionSummaryDisplays();
        }
        if (btnPdf) {
            btnPdf.disabled = cascadeRunning || !bairrosKmlJobs.length;
        }
        if (btnPdfUnico) {
            btnPdfUnico.disabled = cascadeRunning || !bairrosKmlJobs.length;
        }
        const btnChoro = document.getElementById("btn-export-bairros-choropleth");
        if (btnChoro) {
            btnChoro.disabled = cascadeRunning || !bairrosKmlJobs.length;
        }
        const btnSplit = document.getElementById("btn-bairros-split-multipolygon");
        if (btnSplit) {
            const splitSummary = getBairrosMultipolygonSplitSummary();
            btnSplit.disabled = cascadeRunning || !splitSummary.canSplit;
            btnSplit.title = splitSummary.canSplit
                ? "Separar " +
                  splitSummary.jobsToSplit +
                  " multipolígono(s) em " +
                  splitSummary.totalParts +
                  " bairros"
                : "Disponível quando um bairro contém MultiPolygon com várias partes";
        }
        const btnSplitDji = document.getElementById("btn-bairros-split-dji-pilot2");
        if (btnSplitDji) {
            const splitSummary = getBairrosMultipolygonSplitSummary();
            btnSplitDji.disabled = cascadeRunning || !splitSummary.canSplit;
            btnSplitDji.title = splitSummary.canSplit
                ? "Separar em polígonos individuais e escolher pasta ou ZIP para guardar"
                : "Importe KML DJI com MultiPolygon ou use «KML DJI Pilot 2» no topo";
        }
        const btnDjiZip = document.getElementById("btn-export-bairros-dji-kml");
        if (btnDjiZip) {
            btnDjiZip.disabled = cascadeRunning || !bairrosKmlJobs.length;
        }
        if (btnCalc) btnCalc.disabled = cascadeRunning;
        if (typeof lucide !== "undefined" && lucide.createIcons) lucide.createIcons();
    };

    function countJobPartsAfterSplit(job) {
        const api = window.AEROPLAN_BATCH;
        if (
            !job ||
            !job.geojson ||
            !api ||
            typeof api.extractBairroJobsFromGeojson !== "function"
        ) {
            return 1;
        }
        return Math.max(
            1,
            api.extractBairroJobsFromGeojson(job.geojson, job.filename, {
                splitMultiPolygon: true,
            }).length
        );
    }

    function getBairrosMultipolygonSplitSummary() {
        if (!bairrosKmlJobs.length) {
            return {
                canSplit: false,
                jobsToSplit: 0,
                totalParts: 0,
                currentCount: 0,
            };
        }
        let jobsToSplit = 0;
        let totalParts = 0;
        bairrosKmlJobs.forEach((job) => {
            if (!job.geojson) return;
            const parts = countJobPartsAfterSplit(job);
            totalParts += parts;
            if (parts > 1) jobsToSplit++;
        });
        return {
            canSplit: totalParts > bairrosKmlJobs.length,
            jobsToSplit,
            totalParts,
            currentCount: bairrosKmlJobs.length,
        };
    }

    function jobSpecFromExistingJob(job) {
        return {
            nome: job.nome,
            filename: job.filename,
            file: job.file || null,
            geojson: job.geojson || null,
            sourceFile: job.sourceFile || null,
            sourceKind: job.sourceKind || "folder",
            djiCodigo: job.djiCodigo || null,
            djiNome: job.djiNome || null,
        };
    }

    function jobSpecFromExtractedSpec(spec, sourceJob, sourceKind) {
        return {
            nome: spec.nome,
            filename: spec.filename,
            geojson: spec.geojson,
            file: null,
            sourceFile: sourceJob.sourceFile || sourceJob.filename,
            sourceKind: sourceKind || "dji-pilot2-split",
            djiCodigo: spec.djiCodigo || null,
            djiNome: spec.djiNome || spec.nome,
        };
    }

    async function applySplitSpecsToBatch(newSpecs, labelSuffix, newStartIdx) {
        const labelBase = bairrosFolderLabel
            ? bairrosFolderLabel.replace(/\s*·\s*\d+\s*bairros.*/i, "")
            : "Lote";
        assignBairrosKmlJobs(
            newSpecs,
            labelBase + " · " + newSpecs.length + " bairros (" + labelSuffix + ")"
        );
        cascadeStartIndex = Math.max(
            0,
            Math.min(bairrosKmlJobs.length - 1, newStartIdx)
        );
        populateCascadeStartSelect();
        clearBairrosScheduleState();
        await bootstrapBairrosBatchOnMap();
    }

    async function buildSplitSpecsFromJobs(splitOpts) {
        splitOpts = splitOpts || {};
        const api = window.AEROPLAN_BATCH;
        await Promise.all(
            bairrosKmlJobs.map((job) => readJobGeojson(job).catch(() => null))
        );
        const startIdx = getCascadeStartIndex();
        let newStartIdx = 0;
        const newSpecs = [];
        for (let i = 0; i < bairrosKmlJobs.length; i++) {
            const job = bairrosKmlJobs[i];
            const splitSpecs = api.extractBairroJobsFromGeojson(
                job.geojson,
                job.filename || job.nome,
                Object.assign(
                    { splitMultiPolygon: true, djiPilot2: !!splitOpts.djiPilot2 },
                    splitOpts.extractOpts || {}
                )
            );
            if (i < startIdx) {
                newStartIdx += Math.max(1, splitSpecs.length);
            }
            if (splitSpecs.length > 1) {
                splitSpecs.forEach((spec) => {
                    newSpecs.push(
                        jobSpecFromExtractedSpec(
                            spec,
                            job,
                            splitOpts.sourceKind || "split-multipolygon"
                        )
                    );
                });
            } else if (splitSpecs.length === 1) {
                const s = splitSpecs[0];
                newSpecs.push({
                    nome: s.nome,
                    filename: s.filename,
                    geojson: s.geojson,
                    file: job.file || null,
                    sourceFile: job.sourceFile || job.filename,
                    sourceKind: job.sourceKind || "folder",
                    djiCodigo: s.djiCodigo || job.djiCodigo || null,
                    djiNome: s.djiNome || job.djiNome || s.nome,
                });
            } else {
                newSpecs.push(jobSpecFromExistingJob(job));
            }
        }
        return { newSpecs, newStartIdx, startIdx };
    }

    window.splitBairrosMultipolygonParts = async function () {
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length || cascadeRunning) {
            return;
        }
        if (
            typeof api.extractBairroJobsFromGeojson !== "function" ||
            typeof api.parseKmlFile !== "function"
        ) {
            alert("Módulo de lote indisponível. Recarregue a página (F5).");
            return;
        }

        const summary = getBairrosMultipolygonSplitSummary();
        if (!summary.canSplit) {
            alert(
                "Não há multipolígonos para separar. Importe um KML com MultiPolygon ou vários polígonos no mesmo bairro."
            );
            return;
        }

        if (
            !confirm(
                "Separar " +
                    summary.jobsToSplit +
                    " bairro(s) multipolígono em " +
                    summary.totalParts +
                    " bairros individuais?\n\nO cronograma actual será reposto."
            )
        ) {
            return;
        }

        const built = await buildSplitSpecsFromJobs({
            djiPilot2: false,
            sourceKind: "split-multipolygon",
        });
        await applySplitSpecsToBatch(
            built.newSpecs,
            "separados",
            built.newStartIdx
        );
    };

    const DJI_PILOT2_README_TEXT =
        "AeroPlan — exportação DJI Pilot 2 (Matrice 400 / L3)\n\n" +
        "IMPORTANTE — dois caminhos diferentes no Pilot 2:\n\n" +
        "A) ÁREA DE MAPEAMENTO (recomendado para delimitar bairro)\n" +
        "   Ficheiro: pasta kml/  (*.kml)  OU  00_TESTE_importar_no_PLANEAMENTO.kml\n" +
        "   Menu: Planeamento → Importar KML → Mapeamento\n" +
        "   Formato: nucleo_urbano (clampToGround, Z=0, sem ExtendedData)\n\n" +
        "B) ROTA PRÉ-CONFIGURADA (WPML template.kml v1.15 — mapping2d)\n" +
        "   Ficheiro: pasta kmz/  (*.kmz → wpmz/template.kml)\n" +
        "   Menu: Rota de voo → Importar rota (KML/KMZ)\n" +
        "   Contém: missionConfig + Folder mapping2d + Polygon lon,lat,0\n\n" +
        "Se aparecer «invalid kmz file format» ao importar um .kml,\n" +
        "está no menu B) — use o menu A) para ficheiros .kml.\n\n" +
        "Passos:\n" +
        "  1. Extraia o ZIP (NÃO copie o ZIP para o cartão SD).\n" +
        "  2. Copie UM ficheiro para a RAIZ do cartão SD.\n" +
        "  3. Teste primeiro: 00_TESTE_importar_no_PLANEAMENTO.kml (menu A).\n" +
        "  4. Se o KMZ (menu B) ainda falhar no M400+L3, exporte uma missão\n" +
        "     quadrada no Pilot 2 e envie o .kmz — ajustamos os enums.\n\n" +
        "Ordem operacional: prefixos 01_, 02_, … (prioritário ★ + proximidade).\n";

    function sanitizeDjiExportFilename(name) {
        return String(name || "bairro.kml")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[\\/:*?"<>|]/g, "_");
    }

    /** Nome KML com ordem de execução (01_, 02_, …). */
    function buildSequentialDjiKmlFilename(job, sequenceNum, totalInSequence) {
        return buildSequentialDjiKmzFilename(job, sequenceNum, totalInSequence).replace(
            /\.kmz$/i,
            ".kml"
        );
    }

    /** Nome KMZ com ordem de execução (01_, 02_, …), alinhado aos PDFs do lote. */
    function buildSequentialDjiKmzFilename(job, sequenceNum, totalInSequence) {
        const total = Math.max(1, totalInSequence || bairrosKmlJobs.length || 1);
        const seq = Math.max(1, Math.min(total, Number(sequenceNum) || 1));
        const padLen = Math.max(2, String(total).length);
        const prefix = String(seq).padStart(padLen, "0") + "_";
        let baseName;
        if (job.filename) {
            baseName = String(job.filename).replace(/\.(kml|kmz)$/i, "");
        } else if (job.djiCodigo) {
            const slug = sanitizePdfBase(job.djiNome || job.nome);
            baseName = job.djiCodigo + (slug ? "_" + slug : "");
        } else {
            baseName = sanitizePdfBase(job.nome) || "bairro";
        }
        return sanitizeDjiExportFilename(prefix + baseName + ".kmz");
    }

    async function wrapWpmlTemplateAsPilot2KmzBlob(templateKml) {
        if (typeof JSZip === "undefined") {
            throw new Error("JSZip indisponível. Recarregue a página (F5).");
        }
        const zip = new JSZip();
        zip.file("wpmz/template.kml", templateKml);
        return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    }

    async function collectDjiPilot2KmlEntries() {
        const api = window.AEROPLAN_BATCH;
        if (
            !api ||
            typeof api.buildKmlForBairroPilot2 !== "function" ||
            typeof api.buildWpmlTemplateKmlForBairroPilot2 !== "function"
        ) {
            throw new Error("Exportação DJI indisponível.");
        }
        await Promise.all(
            bairrosKmlJobs.map((job) => readJobGeojson(job).catch(() => null))
        );
        await ensureBairrosRoutePoints();
        bairrosKmlJobs.forEach((job) => syncJobCheckCountsForOrder(job));
        const seqCtx = getOperationalSequenceContext();
        const order = seqCtx.order;
        const total = order.length;
        const entries = [];
        for (let s = 0; s < order.length; s++) {
            const job = bairrosKmlJobs[order[s]];
            if (!job) continue;
            const seqNum = s + 1;
            const buildOpts = {
                sequencia: seqNum,
                prioritario: seqNum === 1,
            };
            const kml = api.buildKmlForBairroPilot2(job, buildOpts);
            const wpml = api.buildWpmlTemplateKmlForBairroPilot2(job, buildOpts);
            entries.push({
                kmzName: buildSequentialDjiKmzFilename(job, seqNum, total),
                kmzData: await wrapWpmlTemplateAsPilot2KmzBlob(wpml),
                kmlName: buildSequentialDjiKmlFilename(job, seqNum, total),
                kmlText: kml,
            });
        }
        return entries;
    }

    function canPickDjiPilot2Folder() {
        return typeof window.showDirectoryPicker === "function";
    }

    function canPickDjiPilot2ZipFile() {
        return typeof window.showSaveFilePicker === "function";
    }

    function getDjiPilot2ZipSuggestedName() {
        return (
            "AeroPlan_DJI_Pilot2_Bairros_" +
            new Date().toISOString().slice(0, 10) +
            ".zip"
        );
    }

    /** Pergunta pasta (.kml) vs ZIP; preferredMode força um destino (ex.: export ZIP). */
    function askDjiPilot2SaveMode(entryCount, preferredMode) {
        if (
            preferredMode === "folder" ||
            preferredMode === "zip" ||
            preferredMode === "download"
        ) {
            return preferredMode;
        }

        const canFolder = canPickDjiPilot2Folder();
        const canZip = typeof JSZip !== "undefined";
        if (!canFolder && !canZip) {
            throw new Error("Exportação indisponível neste browser.");
        }

        if (
            !confirm(
                entryCount +
                    " pares KML+KMZ prontos.\n\nDeseja escolher onde guardar os polígonos separados?"
            )
        ) {
            return "cancelled";
        }

        if (canFolder && canZip) {
            return confirm(
                "Escolher uma PASTA (subpastas kml/ e kmz/)?\n\n" +
                    "OK — escolher pasta\n" +
                    "Cancelar — escolher ficheiro ZIP"
            )
                ? "folder"
                : "zip";
        }
        if (canFolder) {
            return "folder";
        }
        return canPickDjiPilot2ZipFile() ? "zip" : "download";
    }

    async function writeDjiPilot2EntriesToFolder(entries, dirHandle, opts) {
        const kmzDir = await dirHandle.getDirectoryHandle("kmz", { create: true });
        const kmlDir = await dirHandle.getDirectoryHandle("kml", { create: true });
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const kmzHandle = await kmzDir.getFileHandle(entry.kmzName, {
                create: true,
            });
            const kmzWritable = await kmzHandle.createWritable();
            await kmzWritable.write(entry.kmzData);
            await kmzWritable.close();
            const kmlHandle = await kmlDir.getFileHandle(entry.kmlName, {
                create: true,
            });
            const kmlWritable = await kmlHandle.createWritable();
            await kmlWritable.write(entry.kmlText);
            await kmlWritable.close();
        }
        if (entries.length && entries[0].kmlText) {
            const testHandle = await dirHandle.getFileHandle(
                "00_TESTE_importar_no_PLANEAMENTO.kml",
                { create: true }
            );
            const testWritable = await testHandle.createWritable();
            await testWritable.write(entries[0].kmlText);
            await testWritable.close();
        }
        const readmeHandle = await dirHandle.getFileHandle(
            "LEIA-ME_DJI_Pilot_2.txt",
            { create: true }
        );
        const readmeWritable = await readmeHandle.createWritable();
        await readmeWritable.write(DJI_PILOT2_README_TEXT);
        await readmeWritable.close();
        if (!opts.silent) {
            alert(
                "Guardados em «" +
                    dirHandle.name +
                    "».\n\n" +
                    "Teste: copie 00_TESTE_importar_no_PLANEAMENTO.kml para o SD\n" +
                    "e importe em Planeamento → Importar KML → Mapeamento."
            );
        }
        return { mode: "folder", count: entries.length };
    }

    async function buildDjiPilot2ZipBlob(entries) {
        if (typeof JSZip === "undefined") {
            throw new Error("JSZip indisponível. Recarregue a página (F5).");
        }
        const zip = new JSZip();
        entries.forEach(function (entry) {
            zip.file("kmz/" + entry.kmzName, entry.kmzData);
            zip.file("kml/" + entry.kmlName, entry.kmlText);
        });
        if (entries.length && entries[0].kmlText) {
            zip.file(
                "00_TESTE_importar_no_PLANEAMENTO.kml",
                entries[0].kmlText
            );
        }
        zip.file("LEIA-ME_DJI_Pilot_2.txt", DJI_PILOT2_README_TEXT);
        return zip.generateAsync({ type: "blob" });
    }

    async function saveDjiPilot2ZipBlob(blob, entryCount, opts) {
        const suggestedName = getDjiPilot2ZipSuggestedName();

        if (canPickDjiPilot2ZipFile()) {
            try {
                const fileHandle = await window.showSaveFilePicker({
                    suggestedName: suggestedName,
                    types: [
                        {
                            description: "Arquivo ZIP",
                            accept: { "application/zip": [".zip"] },
                        },
                    ],
                });
                const writable = await fileHandle.createWritable();
                await writable.write(blob);
                await writable.close();
                if (!opts.silent) {
                    alert(
                        "ZIP guardado.\n\n" +
                            "TESTE no Pilot 2:\n" +
                            "1) Extraia o ZIP\n" +
                            "2) Copie 00_TESTE_importar_no_PLANEAMENTO.kml para o SD\n" +
                            "3) Menu: Planeamento → Importar KML → Mapeamento\n\n" +
                            "(NÃO use «Importar rota» para ficheiros .kml)"
                    );
                }
                return { mode: "zip", count: entryCount };
            } catch (err) {
                if (err && err.name === "AbortError") {
                    return { mode: "cancelled" };
                }
                throw err;
            }
        }

        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = suggestedName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        if (!opts.silent) {
            alert(
                "Transferência iniciada («" +
                    suggestedName +
                    "»).\n\n" +
                    "Extraia o ZIP e teste 00_TESTE_importar_no_PLANEAMENTO.kml\n" +
                    "via Planeamento → Importar KML → Mapeamento."
            );
        }
        return { mode: "download", count: entryCount };
    }

    /** Pede pasta (KML individuais) ou ficheiro ZIP; sem transferência automática silenciosa. */
    async function saveDjiPilot2Entries(entries, opts) {
        opts = opts || {};
        if (!entries || !entries.length) {
            throw new Error("Não foi possível gerar nenhum KMZ DJI Pilot 2.");
        }

        const saveMode = askDjiPilot2SaveMode(
            entries.length,
            opts.preferredMode
        );
        if (saveMode === "cancelled") {
            return { mode: "cancelled" };
        }

        if (saveMode === "folder") {
            if (!canPickDjiPilot2Folder()) {
                throw new Error("Este browser não permite escolher pasta.");
            }
            try {
                const dirHandle = await window.showDirectoryPicker({
                    mode: "readwrite",
                    id: "aeroplan-dji-pilot2-export",
                });
                return await writeDjiPilot2EntriesToFolder(
                    entries,
                    dirHandle,
                    opts
                );
            } catch (err) {
                if (err && err.name === "AbortError") {
                    return { mode: "cancelled" };
                }
                throw err;
            }
        }

        const blob = await buildDjiPilot2ZipBlob(entries);
        return saveDjiPilot2ZipBlob(blob, entries.length, opts);
    }

    window.splitBairrosDjiPilot2Polygons = async function () {
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length || cascadeRunning) {
            return;
        }
        if (
            typeof api.extractBairroJobsFromGeojson !== "function" ||
            typeof api.buildKmlForBairroPilot2 !== "function" ||
            typeof api.buildWpmlTemplateKmlForBairroPilot2 !== "function"
        ) {
            alert("Módulo de lote indisponível. Recarregue a página (F5).");
            return;
        }

        const summary = getBairrosMultipolygonSplitSummary();
        if (!summary.canSplit) {
            alert(
                "Não há polígonos múltiplos para separar.\n\nImporte um KML DJI Pilot 2 com MultiPolygon ou vários polígonos no mesmo Placemark."
            );
            return;
        }

        if (
            !confirm(
                "Separar " +
                    summary.jobsToSplit +
                    " área(s) DJI em " +
                    summary.totalParts +
                    " polígonos individuais (formato Pilot 2)?\n\n" +
                    "Depois escolha a pasta onde guardar os KMZ (ou um ficheiro ZIP). O cronograma actual será reposto."
            )
        ) {
            return;
        }

        const built = await buildSplitSpecsFromJobs({
            djiPilot2: true,
            sourceKind: "dji-pilot2-split",
        });
        await applySplitSpecsToBatch(
            built.newSpecs,
            "DJI Pilot 2",
            built.newStartIdx
        );
        try {
            const entries = await collectDjiPilot2KmlEntries();
            const saved = await saveDjiPilot2Entries(entries, { silent: false });
            if (saved.mode === "cancelled") {
                alert(
                    "Polígonos separados no lote AeroPlan. Exportação cancelada — use «ZIP — KMZ DJI Pilot 2» quando quiser guardar."
                );
            }
        } catch (e) {
            console.error(e);
            alert(
                "Polígonos separados, mas falhou a gravação: " +
                    (e && e.message ? e.message : e)
            );
        }
    };

    window.exportBairrosDjiPilot2KmlZip = async function (opts) {
        opts = opts || {};
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length) {
            if (!opts.silent) {
                alert("Carregue primeiro os KML dos bairros.");
            }
            return;
        }
        try {
            const entries = await collectDjiPilot2KmlEntries();
            await saveDjiPilot2Entries(entries, {
                silent: opts.silent,
                preferredMode: "zip",
            });
        } catch (e) {
            console.error(e);
            alert(
                "Erro ao exportar KMZ DJI: " + (e && e.message ? e.message : e)
            );
        }
    };

    window.ingestBairrosDjiPilot2Kml = async function (file) {
        if (!file) {
            throw new Error("Nenhum ficheiro seleccionado.");
        }
        const api = window.AEROPLAN_BATCH;
        if (
            !api ||
            typeof api.parseKmlFile !== "function" ||
            typeof api.extractBairroJobsFromGeojson !== "function"
        ) {
            throw new Error("Módulo de lote indisponível. Recarregue a página (F5).");
        }
        const geojson = await api.parseKmlFile(file);
        const extracted = api.extractBairroJobsFromGeojson(geojson, file.name, {
            djiPilot2: true,
        });
        if (!extracted.length) {
            throw new Error(
                "Nenhum polígono válido. Use KML/KMZ exportado do DJI Pilot 2 ou AeroPlan."
            );
        }
        const specs = extracted.map((spec) => ({
            nome: spec.nome,
            filename: spec.filename,
            geojson: spec.geojson,
            file: extracted.length === 1 ? file : null,
            sourceFile: file.name,
            sourceKind: "dji-pilot2",
            djiCodigo: spec.djiCodigo || null,
            djiNome: spec.djiNome || spec.nome,
        }));
        const baseName = file.name.replace(/\.(kml|kmz)$/i, "");
        assignBairrosKmlJobs(
            specs,
            baseName + " · " + specs.length + " área(s) DJI Pilot 2"
        );
        await bootstrapBairrosBatchOnMap();
        const summary = getBairrosMultipolygonSplitSummary();
        if (summary.canSplit) {
            alert(
                "Importado com " +
                    specs.length +
                    " área(s). Use «Separar polígonos DJI Pilot 2» para dividir MultiPolygon e obter um KMZ por bairro."
            );
        }
    };

    async function readJobGeojson(job) {
        if (job.geojson) return job.geojson;
        if (!job.file) {
            throw new Error(
                "Geometria do bairro «" +
                    (job.nome || "?") +
                    "» indisponível. Recarregue o KML ou a pasta de bairros."
            );
        }
        const api = window.AEROPLAN_BATCH;
        if (!api || typeof api.parseKmlFile !== "function") {
            throw new Error("Módulo de lote indisponível (recarregue a página).");
        }
        job.geojson = await api.parseKmlFile(job.file);
        cacheJobRoutePoint(job);
        syncJobAreaFromGeojson(job);
        return job.geojson;
    }

    function captureMetricsAfterPlanning(api) {
        if (api && typeof api.computeFlightPlanning === "function") {
            api.computeFlightPlanning();
        }
        return window.capturePlanningMetricsFromUi
            ? window.capturePlanningMetricsFromUi()
            : null;
    }

    /** Métricas de voo recalculadas por bairro (sem ler dias do DOM). */
    function captureFlightMetricsOnly(api) {
        if (api && typeof api.computeFlightPlanning === "function") {
            api.computeFlightPlanning();
        }
        const st = window.stats || {};
        const estTimeEl = document.getElementById("est-time");
        const estFlightsEl = document.getElementById("est-flights");
        const base = {
            estTime: estTimeEl ? estTimeEl.textContent : "—",
            estFlights: estFlightsEl ? estFlightsEl.textContent : "—",
            distanceKm: st.distanceKm || 0,
            numLines: st.numLines || 0,
            areaKm2: st.areaKm2 || 0,
            areaHa: st.areaHa || (st.areaKm2 || 0) * 100,
            totalTimeMin: parseEstTimeToMinutesFromUi(
                estTimeEl ? estTimeEl.textContent : ""
            ),
        };
        if (
            api &&
            typeof api.getAoiPolygonCount === "function"
        ) {
            base.aoiPolygonCount = api.getAoiPolygonCount();
        }
        if (typeof window.computeFlightTimeMinFromMetrics === "function") {
            base.totalTimeMin = window.computeFlightTimeMinFromMetrics(base);
        }
        base.imagesCount = Math.max(0, Number(st.imagesCount) || 0);
        base.lidarPoints = st.lidarPoints || "—";
        base.lidarPointsRaw = Math.max(0, Number(st.lidarPointsRaw) || 0);
        return base;
    }

    /**
     * Garante voo sequencial: o calendário da campanha não volta atrás
     * em relação ao fim do bairro anterior (scheduleEndIso).
     */
    function enforceSequentialScheduleState(prevJob, nextState) {
        if (!prevJob || !prevJob.scheduleEndIso || !nextState) {
            return nextState;
        }
        const prevEnd = String(prevJob.scheduleEndIso).trim();
        const cursor = String(nextState.cursorIso || "").trim();
        if (cursor && cursor >= prevEnd) {
            return nextState;
        }
        return {
            cursorIso: prevEnd,
            usedMinToday:
                cursor === prevEnd
                    ? Math.max(0, Number(nextState.usedMinToday) || 0)
                    : 0,
        };
    }

    function formatJobScheduleCompact(job) {
        if (!job || !job.scheduleStartIso || !job.daysNeeded) return job.scheduleText || "—";
        const end = job.scheduleEndIso || job.scheduleStartIso;
        const range =
            window.formatScheduleRangePt &&
            window.formatScheduleRangePt(job.scheduleStartIso, end);
        const win =
            job.flightWindowRows && job.flightWindowRows[0]
                ? job.flightWindowRows[0].windowLabel + "/dia"
                : "";
        return `${range} (${job.daysNeeded}d)${win ? " · " + win : ""}`;
    }

    function computeCampaignScheduleSummary(startIdx) {
        const order = buildOperationalSequenceIndices(startIdx);
        if (!order.length) return null;
        const first = bairrosKmlJobs[order[0]];
        const last = bairrosKmlJobs[order[order.length - 1]];
        if (!first || !last || !first.scheduleStartIso || !last.scheduleEndIso) {
            return null;
        }
        const calendarSpanDays =
            window.daysBetweenInclusive &&
            first.scheduleStartIso &&
            last.scheduleEndIso
                ? window.daysBetweenInclusive(first.scheduleStartIso, last.scheduleEndIso)
                : 0;
        const cap = getDailyFlightCapacityMin();
        let totalFlightMin = 0;
        let totalAreaKm2 = 0;
        let totalAreaHa = 0;
        order.forEach((i) => {
            const j = bairrosKmlJobs[i];
            totalFlightMin += Math.max(0, Number(j.totalTimeMin) || 0);
            const km = Math.max(0, Number(j.areaKm2) || 0);
            const ha =
                j.areaHa != null && !Number.isNaN(Number(j.areaHa))
                    ? Number(j.areaHa)
                    : km * 100;
            totalAreaKm2 += km;
            totalAreaHa += ha;
        });
        const totalOpDays =
            cap > 0
                ? Math.max(
                      calendarSpanDays,
                      Math.ceil(totalFlightMin / cap)
                  )
                : calendarSpanDays;
        const rangeText =
            window.formatScheduleRangePt &&
            first.scheduleStartIso &&
            last.scheduleEndIso
                ? window.formatScheduleRangePt(first.scheduleStartIso, last.scheduleEndIso)
                : "—";
        const allDone = order.every((i) => bairrosKmlJobs[i].status === "done");
        const allScheduled = order.every(
            (i) => bairrosKmlJobs[i].scheduleStartIso
        );
        return {
            ready: allScheduled && calendarSpanDays > 0,
            allDone,
            rangeText,
            calendarSpanDays,
            totalOpDays,
            totalFlightMin,
            totalAreaKm2,
            totalAreaHa,
            totalFlightHours: totalFlightMin / 60,
            bairroCount: order.length,
            first,
            last,
        };
    }

    window.updateCampaignPeriodFromBatch = function () {
        if (!bairrosKmlJobs.length) return false;
        const summary = computeCampaignScheduleSummary(getCascadeStartIndex());
        const estEl = document.getElementById("est-days");
        const schedEl = document.getElementById("schedule-text");
        const labelEl = document.getElementById("est-days-label");
        if (!summary || !summary.ready) {
            if (labelEl) labelEl.textContent = "bairro em foco";
            return false;
        }
        if (estEl) estEl.textContent = String(summary.calendarSpanDays);
        if (labelEl) labelEl.textContent = summary.allDone ? "campanha completa" : "prévia da campanha";
        if (schedEl) {
            let areaTxt = "";
            if (summary.totalAreaKm2 > 0 || summary.totalAreaHa > 0) {
                areaTxt =
                    typeof window.AEROPLAN_BATCH !== "undefined" &&
                    window.AEROPLAN_BATCH.formatAreaKm2Ha
                        ? window.AEROPLAN_BATCH.formatAreaKm2Ha(
                              summary.totalAreaKm2,
                              summary.totalAreaHa
                          ) + " · "
                        : summary.totalAreaHa.toFixed(1) +
                          " ha · " +
                          summary.totalAreaKm2.toFixed(2) +
                          " km² · ";
            }
            const hoursTxt =
                summary.totalFlightHours > 0
                    ? "~" + summary.totalFlightHours.toFixed(0) + " h voo · "
                    : "";
            schedEl.innerHTML =
                `<span class="block">${summary.rangeText}</span>` +
                `<span class="block text-[9px] font-normal text-amber-200/90 mt-1">${areaTxt}${hoursTxt}${summary.totalOpDays} dias-equivalente · ${summary.bairroCount} bairros</span>`;
        }
        return true;
    };

    function applyMetricsToJob(job, metrics, sequenceNum, isPriority) {
        if (!metrics) return;
        job.sequenceNum = sequenceNum;
        job.scheduleStartIso = metrics.scheduleStartIso;
        job.scheduleEndIso = metrics.scheduleEndIso;
        job.daysNeeded = metrics.daysNeeded || 0;
        job.estTime = metrics.estTime;
        job.estDays = metrics.estDays;
        job.estFlights = metrics.estFlights;
        job.flightWindowRows = metrics.flightWindowRows || [];
        job.totalTimeMin = metrics.totalTimeMin || 0;
        job.scheduleText = metrics.scheduleTextCompact || metrics.scheduleText;
        if (isPriority && job.scheduleText && job.scheduleText !== "—") {
            job.scheduleText += " · prioritário";
        }
        job.distanceKm = metrics.distanceKm;
        job.numLines = metrics.numLines;
        job.areaKm2 = metrics.areaKm2;
        if (metrics.areaHa != null) {
            job.areaHa = metrics.areaHa;
        } else if (metrics.areaKm2 > 0) {
            job.areaHa = metrics.areaKm2 * 100;
        }
        if (metrics.aoiPolygonCount != null) {
            job.aoiPolygonCount = metrics.aoiPolygonCount;
        }
        job.imagesCount = Math.max(0, Number(metrics.imagesCount) || 0);
        job.lidarPoints = metrics.lidarPoints || "—";
        job.lidarPointsRaw = Math.max(0, Number(metrics.lidarPointsRaw) || 0);
    }

    const CHOROPLETH_PALETTE = [
        "#4f46e5", "#7c3aed", "#a855f7", "#d946ef", "#ec4899",
        "#f43f5e", "#f97316", "#eab308", "#84cc16", "#22c55e",
        "#10b981", "#14b8a6", "#06b6d4", "#0ea5e9", "#3b82f6",
        "#6366f1", "#8b5cf6", "#c026d3", "#db2777", "#ea580c",
        "#ca8a04", "#65a30d", "#059669", "#0891b2", "#2563eb",
        "#4338ca", "#6d28d9", "#be185d", "#c2410c", "#a16207",
    ];

    function choroplethColorForSeq(seqNum) {
        const n = Math.max(1, Number(seqNum) || 1);
        return CHOROPLETH_PALETTE[(n - 1) % CHOROPLETH_PALETTE.length];
    }

    function formatScheduleRangeCompact(startIso, endIso) {
        if (!startIso) return "—";
        const p1 = String(startIso).split("-");
        if (!endIso || startIso === endIso) {
            return p1.length >= 3 ? p1[2] + "/" + p1[1] + "/" + p1[0] : startIso;
        }
        const p2 = String(endIso).split("-");
        if (p1.length >= 3 && p2.length >= 3 && p1[0] === p2[0] && p1[1] === p2[1]) {
            return p1[2] + "–" + p2[2] + "/" + p1[1] + "/" + p1[0];
        }
        return (
            formatIsoDatePtLocal(startIso) +
            " – " +
            formatIsoDatePtLocal(endIso)
        );
    }

    function buildChoroplethLegendHtml(order, startIdx, opts) {
        opts = opts || {};
        const compact = !!opts.compact;
        const summary = computeCampaignScheduleSummary(startIdx);
        const campLine =
            summary && summary.rangeText
                ? compact
                    ? `<p class="choropleth-legend-campaign"><b>Campanha</b> ${escapeHtmlAttr(formatScheduleRangeCompact(summary.first.scheduleStartIso, summary.last.scheduleEndIso))}</p>`
                    : `<p style="margin:0 0 8px 0;font-size:9px;color:#475569;"><b>Campanha:</b> ${escapeHtmlAttr(summary.rangeText)}</p>`
                : "";
        const intro = compact
            ? `<p class="choropleth-legend-intro choropleth-legend-intro--compact">★ prioritário · sequência por proximidade</p>`
            : `<p style="margin:0 0 8px 0;font-size:8.5px;color:#64748b;line-height:1.4;">Sequência: polígono prioritário ★ (1.º) → vizinho mais próximo repetidamente. Prévia de dias operacionais a partir da data de início.</p>`;
        const rows = order
            .map((idx, s) => {
                const job = bairrosKmlJobs[idx];
                const seq = s + 1;
                const color = choroplethColorForSeq(seq);
                const dates =
                    job.scheduleStartIso && job.scheduleEndIso
                        ? compact
                            ? formatScheduleRangeCompact(
                                  job.scheduleStartIso,
                                  job.scheduleEndIso
                              )
                            : window.formatScheduleRangePt
                              ? window.formatScheduleRangePt(
                                    job.scheduleStartIso,
                                    job.scheduleEndIso
                                )
                              : job.scheduleStartIso
                        : "—";
                const metaParts = [];
                if (compact) {
                    metaParts.push(dates);
                    if (job.daysNeeded > 0) metaParts.push(job.daysNeeded + "d");
                } else {
                    if (dates !== "—") metaParts.push(dates);
                    if (job.daysNeeded > 0) metaParts.push(job.daysNeeded + "d");
                }
                if (job.gcpInBairro > 0 || job.checkInBairro > 0) {
                    metaParts.push(
                        (job.gcpInBairro || 0) +
                            " GCP · " +
                            (job.checkInBairro || 0) +
                            " chk"
                    );
                }
                if (job.areaKm2 > 0) {
                    const ha =
                        job.areaHa != null ? job.areaHa : job.areaKm2 * 100;
                    metaParts.unshift(
                        ha.toFixed(1) + " ha · " + job.areaKm2.toFixed(2) + " km²"
                    );
                }
                const meta = metaParts.join(" · ");
                const pri =
                    idx === startIdx
                        ? compact
                            ? ' <span class="choropleth-priority">★</span>'
                            : ' <span style="color:#7c3aed;font-weight:900;">★ prioritário</span>'
                        : "";
                const rowCls = compact
                    ? "choropleth-row choropleth-row--compact"
                    : "choropleth-row";
                return (
                    `<div class="${rowCls}">` +
                    `<span class="choropleth-swatch" style="background:${color};"></span>` +
                    `<span class="choropleth-row-text">` +
                    `<span class="choropleth-name"><b>${String(seq).padStart(2, "0")}</b> ${escapeHtmlAttr(job.nome)}${pri}</span>` +
                    (meta
                        ? `<span class="choropleth-dates">${escapeHtmlAttr(meta)}</span>`
                        : "") +
                    `</span></div>`
                );
            })
            .join("");
        return intro + campLine + rows;
    }

    function getPlanningStartDateFromDom() {
        const el = document.getElementById("flight-start-date");
        return el && el.value ? String(el.value).trim() : "";
    }

    /** Capacidade diária = min(janelas 08:00–12:00 + 13:00–15:00, baterias). */
    function getDailyFlightCapacityMin() {
        if (typeof window.getEffectiveDailyFlightCapacityMin === "function") {
            return window.getEffectiveDailyFlightCapacityMin();
        }
        if (typeof window.getOpsWindowFlightCapacityMin === "function") {
            return window.getOpsWindowFlightCapacityMin();
        }
        return 360;
    }

    function formatClockFromMinutesLocal(minFromMidnight) {
        const total = Math.max(0, Math.round(minFromMidnight));
        const h = Math.floor(total / 60) % 24;
        const m = total % 60;
        return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
    }

    function formatIsoDatePtLocal(iso) {
        if (!iso || iso.length < 10) return iso || "—";
        const p = iso.split("-");
        return p[2] + "/" + p[1] + "/" + p[0];
    }

    function weekdayShortPt(iso) {
        return new Date(
            Date.UTC(
                parseInt(iso.slice(0, 4), 10),
                parseInt(iso.slice(5, 7), 10) - 1,
                parseInt(iso.slice(8, 10), 10)
            )
        ).toLocaleDateString("pt-PT", { weekday: "short", timeZone: "UTC" });
    }

    /**
     * Encaixa o tempo de voo do bairro na campanha: se couber na janela do dia
     * (capacidade diária ainda disponível), começa no mesmo dia; senão avança.
     */
    function allocateJobOnCampaignCalendar(totalTimeMin, state) {
        if (!state || !state.cursorIso || !window.addDaysToISODate) {
            return null;
        }
        const cap = getDailyFlightCapacityMin();
        let remaining = Math.max(1, Number(totalTimeMin) || 1);
        let iso = state.cursorIso;
        let used = Math.max(0, Number(state.usedMinToday) || 0);
        const jobStartIso = iso;
        const usedAtJobStart = used;
        const dayChunks = [];

        while (remaining > 0) {
            const avail = cap - used;
            if (avail <= 0) {
                iso = window.addDaysToISODate(iso, 1);
                used = 0;
                continue;
            }
            const chunk = Math.min(remaining, avail);
            dayChunks.push({ iso, minutes: chunk });
            remaining -= chunk;
            used += chunk;
            if (remaining > 0) {
                iso = window.addDaysToISODate(iso, 1);
                used = 0;
            }
        }

        return {
            scheduleStartIso: jobStartIso,
            scheduleEndIso: iso,
            calendarDays: dayChunks.length,
            dayChunks,
            usedAtJobStart,
            nextState: { cursorIso: iso, usedMinToday: used },
        };
    }

    function buildFlightWindowRowsForAllocation(alloc) {
        if (!alloc || !alloc.dayChunks || !alloc.dayChunks.length) return [];
        const toClock =
            window.windowTimelineMinToClock || function (tl) {
                return 8 * 60 + tl;
            };
        const addOnTimeline =
            window.addMinutesOnWindowTimeline ||
            function (start, delta) {
                return start + delta;
            };
        const rows = [];
        alloc.dayChunks.forEach((chunk, idx) => {
            const startTimeline =
                idx === 0 ? alloc.usedAtJobStart || 0 : 0;
            const swapPad = Math.min(
                25,
                Math.max(8, Math.ceil(chunk.minutes / 40) * 8)
            );
            const endTimeline = addOnTimeline(
                startTimeline,
                chunk.minutes + swapPad
            );
            rows.push({
                dayIndex: idx + 1,
                dateIso: chunk.iso,
                dateLabel: formatIsoDatePtLocal(chunk.iso),
                weekday: weekdayShortPt(chunk.iso),
                windowLabel:
                    formatClockFromMinutesLocal(toClock(startTimeline)) +
                    " – " +
                    formatClockFromMinutesLocal(toClock(endTimeline)),
                flightsPerDay: Math.max(
                    1,
                    Math.ceil(
                        chunk.minutes /
                            Math.max(1, getDailyFlightCapacityMin() / 4)
                    )
                ),
                hoursDay: (chunk.minutes / 60).toFixed(1),
            });
        });
        return rows;
    }

    function scheduleJobMetricsInCampaign(rawMetrics, scheduleState) {
        if (!rawMetrics || !scheduleState) {
            return { metrics: rawMetrics, nextState: scheduleState };
        }
        let totalTimeMin =
            typeof window.computeFlightTimeMinFromMetrics === "function"
                ? window.computeFlightTimeMinFromMetrics(rawMetrics)
                : rawMetrics.totalTimeMin > 0
                  ? rawMetrics.totalTimeMin
                  : parseEstTimeToMinutesFromUi(rawMetrics.estTime);
        const alloc = allocateJobOnCampaignCalendar(totalTimeMin, scheduleState);
        if (!alloc) {
            return { metrics: rawMetrics, nextState: scheduleState };
        }
        const days = alloc.calendarDays;
        const endIso = alloc.scheduleEndIso;
        const startIso = alloc.scheduleStartIso;
        const flightWindowRows = buildFlightWindowRowsForAllocation(alloc);
        const scheduleText =
            days <= 1 && window.formatScheduleRangePt
                ? window.formatScheduleRangePt(startIso, endIso)
                : window.formatScheduleRangePt
                  ? window.formatScheduleRangePt(startIso, endIso)
                  : rawMetrics.scheduleText;
        const sameDayContinue =
            alloc.usedAtJobStart > 0 &&
            scheduleState.cursorIso === startIso;
        const scheduleTextCompact =
            (window.formatScheduleRangePt
                ? window.formatScheduleRangePt(startIso, endIso)
                : scheduleText) +
            ` (${days}d)` +
            (flightWindowRows[0]
                ? " · " + flightWindowRows[0].windowLabel + "/dia"
                : "") +
            (sameDayContinue ? " · continua no mesmo dia" : "");

        const metrics = Object.assign({}, rawMetrics, {
            scheduleStartIso: startIso,
            scheduleEndIso: endIso,
            daysNeeded: days,
            estDays: String(days),
            estTime: formatMinutesAsEstTime(totalTimeMin),
            scheduleText,
            scheduleTextCompact,
            flightWindowRows,
            totalTimeMin,
        });
        return { metrics, nextState: alloc.nextState };
    }

    function formatMinutesAsEstTime(totalMin) {
        const m = Math.max(0, Math.round(Number(totalMin) || 0));
        const h = Math.floor(m / 60);
        const r = m % 60;
        if (h > 0 && r > 0) return h + "h " + r + "m";
        if (h > 0) return h + "h";
        return r + "m";
    }

    function parseEstTimeToMinutesFromUi(estTime) {
        const s = String(estTime || "");
        const hm = /(\d+)\s*h/i.exec(s);
        const mm = /(\d+)\s*m/i.exec(s);
        return (hm ? parseInt(hm[1], 10) : 0) * 60 + (mm ? parseInt(mm[1], 10) : 0);
    }

    function createInitialScheduleState(campaignStartIso) {
        const cursorIso =
            campaignStartIso || getPlanningStartDateFromDom();
        if (!cursorIso) return null;
        return { cursorIso: String(cursorIso).trim(), usedMinToday: 0 };
    }

    function jobHasFlightTimeEstimate(job) {
        if (!job) return false;
        const fromStored = Math.max(0, Number(job.totalTimeMin) || 0);
        if (fromStored > 0) return true;
        return parseEstTimeToMinutesFromUi(job.estTime) > 0;
    }

    function buildRawMetricsFromJob(job) {
        let totalTimeMin = Math.max(0, Number(job.totalTimeMin) || 0);
        if (totalTimeMin <= 0) {
            totalTimeMin = parseEstTimeToMinutesFromUi(job.estTime);
        }
        const raw = {
            estTime: job.estTime || formatMinutesAsEstTime(totalTimeMin),
            estFlights: job.estFlights || "—",
            distanceKm: job.distanceKm || 0,
            numLines: job.numLines || 0,
            areaKm2: job.areaKm2 || 0,
            areaHa: job.areaHa || (job.areaKm2 || 0) * 100,
            totalTimeMin,
            aoiPolygonCount: job.aoiPolygonCount,
        };
        if (typeof window.computeFlightTimeMinFromMetrics === "function") {
            raw.totalTimeMin = window.computeFlightTimeMinFromMetrics(raw);
        }
        return raw;
    }

    /** Recalcula cronogramas só com a data de início + tempos já estimados (sem replanejar malha). */
    function rescheduleAllBairrosFromCampaignStart(campaignStartIso, startIdx) {
        const order = buildOperationalSequenceIndices(
            startIdx != null ? startIdx : getCascadeStartIndex()
        );
        if (!order.length || !campaignStartIso) return false;
        let scheduleState = createInitialScheduleState(campaignStartIso);
        if (!scheduleState) return false;
        order.forEach((idx, s) => {
            const job = bairrosKmlJobs[idx];
            if (!job || !jobHasFlightTimeEstimate(job)) return;
            const scheduled = scheduleJobMetricsInCampaign(
                buildRawMetricsFromJob(job),
                scheduleState
            );
            applyPreviewMetricsToJob(job, scheduled.metrics);
            job.sequenceNum = s + 1;
            scheduleState = enforceSequentialScheduleState(
                job,
                scheduled.nextState
            );
        });
        return true;
    }

    /** Actualiza datas da campanha a partir da data de início e parâmetros do painel. */
    window.rescheduleBairrosCampaignFromDom = async function (opts) {
        opts = opts || {};
        if (!bairrosKmlJobs.length || cascadeRunning) return false;
        const campaignStart = getPlanningStartDateFromDom();
        if (!campaignStart) return false;
        const startIdx = getCascadeStartIndex();
        await ensureBairrosRoutePoints();
        const order = buildOperationalSequenceIndices(startIdx);
        const allHaveTime =
            order.length > 0 &&
            order.every((i) => jobHasFlightTimeEstimate(bairrosKmlJobs[i]));
        if (allHaveTime && !opts.forceReplan) {
            rescheduleAllBairrosFromCampaignStart(campaignStart, startIdx);
        } else {
            await previewChoroplethScheduleForOrder(startIdx);
        }
        scheduleRenderBairrosJobsPanel();
        updateCampaignSequenceSummary(startIdx);
        if (typeof window.updateCampaignPeriodFromBatch === "function") {
            window.updateCampaignPeriodFromBatch();
        }
        if (typeof window.refreshBairrosChoroplethDisplay === "function") {
            await window.refreshBairrosChoroplethDisplay({
                fitMap: false,
                schedulePreview: false,
            });
        }
        return true;
    };

    function updateCampaignSequenceSummary(startIdx) {
        const meta = document.getElementById("bairros-batch-meta");
        const hint = document.getElementById("bairros-batch-sequence-line");
        const summary = computeCampaignScheduleSummary(startIdx);
        if (!summary || !summary.ready) {
            if (hint) hint.classList.add("hidden");
            return;
        }
        if (hint) {
            hint.classList.remove("hidden");
            const weeks =
                summary.calendarSpanDays > 0
                    ? (summary.calendarSpanDays / 7).toFixed(1)
                    : "—";
            const winLabel =
                typeof window.getOpsWindowLabelShort === "function"
                    ? window.getOpsWindowLabelShort()
                    : "08:00–12:00 e 13:00–15:00 (almoço 12:00–13:00)";
            const capH = (getDailyFlightCapacityMin() / 60).toFixed(1);
            const hVoo =
                summary.totalFlightHours > 0
                    ? summary.totalFlightHours.toFixed(0) + " h de voo total · "
                    : "";
            const areaLine =
                summary.totalAreaKm2 > 0
                    ? summary.totalAreaKm2.toFixed(1) + " km² · "
                    : "";
            hint.textContent =
                `Campanha (${summary.bairroCount} bairros): ${summary.rangeText} · ${areaLine}${hVoo}${summary.calendarSpanDays} dias de calendário · ~${summary.totalOpDays} dias-equivalente de voo. Ordem a partir do prioritário ★ por proximidade. Janela ${winLabel} · até ~${capH} h úteis/dia. Vários bairros no mesmo dia se couber na janela.`;
        }
        if (meta && bairrosFolderLabel) {
            meta.textContent = `${bairrosKmlJobs.length} KML · prioritário #${startIdx + 1} · ${bairrosFolderLabel}`;
        }
        window.updateCampaignPeriodFromBatch();
    }

    function markJobsStaleFrom() {
        bairrosKmlJobs.forEach((j) => {
            if (j.status === "done") {
                j.status = "stale";
            }
        });
        scheduleRenderBairrosJobsPanel();
    }

    window.markBairrosJobsStale = markJobsStaleFrom;

    /** Renomear camada/polígono no projecto (legenda, PDFs, mapa). */
    window.renameBairroJob = function (idx, newName) {
        const job = bairrosKmlJobs[idx];
        if (!job) return false;
        const n = String(newName || "").trim();
        if (!n || n === job.nome) return false;
        job.nome = n;
        if (job.djiNome != null) job.djiNome = n;
        scheduleRenderBairrosJobsPanel();
        if (typeof window.refreshBairrosChoroplethDisplay === "function") {
            window.refreshBairrosChoroplethDisplay({
                fitMap: false,
                schedulePreview: false,
            });
        }
        return true;
    };

    /** Mesma configuração de voo (painel) aplicada a todos os polígonos na sequência. */
    window.applyFlightParamsToAllPolygons = function () {
        window.runBairrosKmlCascadeFromStart();
    };

    /** Mapa coroplético da campanha (ordem + nomes das camadas). */
    window.showBairrosCampaignMap = async function () {
        if (!bairrosKmlJobs.length) return;
        await ensureBairrosRoutePoints();
        if (typeof window.refreshBairrosChoroplethDisplay === "function") {
            await window.refreshBairrosChoroplethDisplay({
                fitMap: true,
                schedulePreview: false,
            });
        }
    };

    window.previewBairroPlanningDebounced = function () {
        if (cascadeRunning) return;
        clearTimeout(previewDebounceTimer);
        previewDebounceTimer = setTimeout(() => {
            previewDebounceTimer = null;
            window.previewBairroPlanningAtStart(false);
        }, 500);
    };

    /** Pré-visualização no mapa: só o bairro de início (sem percorrer todos). */
    window.previewBairroPlanningAtStart = async function (fitMap) {
        if (!bairrosKmlJobs.length || cascadeRunning) return;
        const api = window.AEROPLAN_BATCH;
        if (!api) return;
        const idx = getCascadeStartIndex();
        const job = bairrosKmlJobs[idx];
        if (!job) return;
        try {
            const gj = await readJobGeojson(job);
            window.__bairrosCascadeActive = true;
            await api.setAoiFromGeojson(gj, job.filename, {
                skipWeather: true,
                skipAirspace: true,
                displayName: job.nome,
                fitMap: fitMap !== false,
            });
            window.__bairrosCascadeActive = false;
            const metrics = captureMetricsAfterPlanning(api);
            if (metrics) {
                applyPreviewMetricsToJob(job, metrics);
            }
            if (job.status === "pending" || job.status === "done") {
                job.status = "stale";
            }
            scheduleRenderBairrosJobsPanel();
        } catch (e) {
            window.__bairrosCascadeActive = false;
            console.error(e);
        }
    };

    window.runBairrosKmlCascadeFromStart = function () {
        cascadeStartIndex = getCascadeStartIndex();
        window.__lockCampaignStartDate = false;
        ++cascadeToken;
        window.runBairrosKmlCascadeNow();
    };

    window.resetBairrosCascadeFromFirst = function () {
        if (!bairrosKmlJobs.length) return;
        cascadeStartIndex = 0;
        const sel = document.getElementById("bairros-cascade-start");
        if (sel) sel.value = "0";
        bairrosKmlJobs.forEach((j) => {
            j.status = "pending";
            j.error = null;
            j.sequenceNum = null;
            j.scheduleStartIso = null;
            j.scheduleEndIso = null;
            j.scheduleText = "—";
            j.estTime = "—";
            j.estDays = "—";
            j.estFlights = "—";
        });
        const seqLine = document.getElementById("bairros-batch-sequence-line");
        if (seqLine) seqLine.classList.add("hidden");
        scheduleRenderBairrosJobsPanel();
        ++cascadeToken;
        window.runBairrosKmlCascadeNow();
    };

    /** Não dispara cascata automaticamente (evita loop de renderização). */
    window.scheduleBairrosKmlCascade = function () {
        markJobsStaleFrom();
    };

    async function planJobInSequence(job, api, seqNum, isPriority, scheduleState) {
        if (!scheduleState || !scheduleState.cursorIso) {
            throw new Error("Data de início da campanha inválida.");
        }
        const gj = await readJobGeojson(job);
        await api.setAoiFromGeojson(gj, job.filename, {
            skipWeather: true,
            skipAirspace: true,
            displayName: job.nome,
            fitMap: false,
        });
        const raw = captureFlightMetricsOnly(api);
        let nextState = scheduleState;
        if (raw) {
            if (typeof api.getAoiPolygonCount === "function") {
                raw.aoiPolygonCount = api.getAoiPolygonCount();
                if (raw.aoiPolygonCount > 3) {
                    console.warn(
                        "«" +
                            job.nome +
                            "»: KML com " +
                            raw.aoiPolygonCount +
                            " polígonos — distância unificada (evita dias inflacionados)."
                    );
                }
            }
            const scheduled = scheduleJobMetricsInCampaign(raw, scheduleState);
            applyMetricsToJob(job, scheduled.metrics, seqNum, isPriority);
            nextState = enforceSequentialScheduleState(job, scheduled.nextState);
        }
        job.status = "done";
        job.error = null;
        return { job, nextState };
    }

    window.__scheduleBairrosKmlCascade = window.scheduleBairrosKmlCascade;

    window.runBairrosKmlCascadeNow = async function () {
        if (!bairrosKmlJobs.length || cascadeRunning) return;
        const api = window.AEROPLAN_BATCH;
        if (!api) return;

        const token = ++cascadeToken;
        cascadeRunning = true;
        const progressEl = document.getElementById("bairros-batch-progress");
        if (progressEl) progressEl.classList.remove("hidden");

        cascadeActive = true;
        window.__bairrosCascadeActive = true;
        const startIdx = getCascadeStartIndex();
        cascadeStartIndex = startIdx;

        const campaignStart = getPlanningStartDateFromDom();
        if (!campaignStart) {
            alert("Defina a data de início prevista (campanha) antes de calcular a sequência de bairros.");
            cascadeRunning = false;
            cascadeActive = false;
            window.__bairrosCascadeActive = false;
            if (progressEl) progressEl.classList.add("hidden");
            return;
        }
        window.__lockCampaignStartDate = true;

        clearBairrosScheduleState();

        if (progressEl) {
            progressEl.textContent = "A ordenar bairros a partir do prioritário (proximidade)…";
        }
        await ensureBairrosRoutePoints();

        const m = window.__aeroplanMap;
        const mapView = m && m.getCenter ? m.getCenter() : null;
        const mapZoom = m && m.getZoom ? m.getZoom() : null;

        const order = buildOperationalSequenceIndices(startIdx);
        const total = order.length;

        try {
            let scheduleState = createInitialScheduleState(campaignStart);
            if (!scheduleState) {
                alert("Defina a data de início prevista (campanha) antes de calcular a sequência de bairros.");
                return;
            }
            let prevEndIso = null;
            for (let s = 0; s < order.length; s++) {
                if (token !== cascadeToken) break;
                const i = order[s];
                const job = bairrosKmlJobs[i];
                const seqNum = s + 1;

                job.status = "processing";
                job.sequenceNum = seqNum;
                scheduleRenderBairrosJobsPanel();
                if (progressEl) {
                    progressEl.textContent = `Sequência ${seqNum}/${total}: ${job.nome}…`;
                }
                try {
                    const planned = await planJobInSequence(
                        job,
                        api,
                        seqNum,
                        seqNum === 1,
                        scheduleState
                    );
                    scheduleState = enforceSequentialScheduleState(
                        job,
                        planned.nextState
                    );
                    if (
                        prevEndIso &&
                        job.scheduleStartIso &&
                        job.scheduleStartIso < prevEndIso
                    ) {
                        console.warn(
                            "Sequência de datas: «" +
                                job.nome +
                                "» começa antes do fim do bairro anterior — verifique prioritário e recalcule."
                        );
                    }
                    if (job.scheduleEndIso) {
                        prevEndIso = job.scheduleEndIso;
                    }
                } catch (err) {
                    job.status = "error";
                    job.error = err && err.message ? err.message : String(err);
                }
                scheduleRenderBairrosJobsPanel();
                window.updateCampaignPeriodFromBatch();
                if (typeof window.updateMissionSummaryDisplays === "function") {
                    window.updateMissionSummaryDisplays();
                }
                await new Promise((r) => setTimeout(r, 0));
            }
            updateCampaignSequenceSummary(startIdx);
        } finally {
            cascadeRunning = false;
            cascadeActive = false;
            window.__bairrosCascadeActive = false;
            if (progressEl) progressEl.classList.add("hidden");
            if (campaignStart && window.setPlanningStartDate) {
                window.setPlanningStartDate(campaignStart, { force: true });
                window.__lockCampaignStartDate = true;
            }

            const idx = getCascadeStartIndex();
            const job = bairrosKmlJobs[idx];
            if (job && job.geojson && api.setAoiFromGeojson) {
                try {
                    await api.setAoiFromGeojson(job.geojson, job.filename, {
                        skipWeather: true,
                        skipAirspace: true,
                        displayName: job.nome,
                        fitMap: false,
                    });
                    if (typeof api.computeFlightPlanning === "function") {
                        window.__bairrosCascadeActive = true;
                        api.computeFlightPlanning();
                        window.__bairrosCascadeActive = false;
                    }
                } catch (_) {}
            }
            if (m && mapView && mapZoom != null) {
                m.setView(mapView, mapZoom, { animate: false });
            } else if (api.fitMapToCampaignExtent) {
                api.fitMapToCampaignExtent();
            }
            scheduleRenderBairrosJobsPanel();
            if (typeof window.refreshBairrosChoroplethDisplay === "function") {
                await window.refreshBairrosChoroplethDisplay({
                    fitMap: true,
                    schedulePreview: false,
                });
            }
        }
    };

    async function ensureBairrosBatchPlanned(api, startIdx, statusEl) {
        const order = buildOperationalSequenceIndices(startIdx);
        const total = bairrosKmlJobs.length;
        const needsPlan =
            !isScheduleAlignedWithOrder(order) ||
            bairrosKmlJobs.some(
                (j) =>
                    j.status === "stale" ||
                    j.status !== "done" ||
                    !j.scheduleStartIso
            );
        const campaignStart = getPlanningStartDateFromDom();
        if (needsPlan && !campaignStart) {
            alert("Defina a data de início prevista antes de gerar os PDFs.");
            return false;
        }
        if (!needsPlan) return true;
        if (statusEl) {
            statusEl.innerText = `A calcular ${total} bairros (sequência a partir de #${startIdx + 1})…`;
        }
        clearBairrosScheduleState();
        await ensureBairrosRoutePoints();
        window.__bairrosCascadeActive = true;
        let scheduleState = createInitialScheduleState(campaignStart);
        if (!scheduleState) {
            window.__bairrosCascadeActive = false;
            return false;
        }
        for (let s = 0; s < order.length; s++) {
            const job = bairrosKmlJobs[order[s]];
            job.status = "processing";
            job.sequenceNum = s + 1;
            scheduleRenderBairrosJobsPanel();
            try {
                const planned = await planJobInSequence(
                    job,
                    api,
                    s + 1,
                    s === 0,
                    scheduleState
                );
                scheduleState = planned.nextState;
            } catch (e) {
                job.status = "error";
                job.error = e && e.message ? e.message : String(e);
            }
        }
        window.__bairrosCascadeActive = false;
        updateCampaignSequenceSummary(startIdx);
        scheduleRenderBairrosJobsPanel();
        return isScheduleAlignedWithOrder(order);
    }

    function formatCampaignSummaryLineForPdf(summary) {
        if (!summary) return "";
        let area = "";
        if (summary.totalAreaKm2 > 0 || summary.totalAreaHa > 0) {
            area =
                typeof window.AEROPLAN_BATCH !== "undefined" &&
                window.AEROPLAN_BATCH.formatAreaKm2Ha
                    ? window.AEROPLAN_BATCH.formatAreaKm2Ha(
                          summary.totalAreaKm2,
                          summary.totalAreaHa
                      ) + " · "
                    : (summary.totalAreaHa || 0).toFixed(1) +
                      " ha · " +
                      (summary.totalAreaKm2 || 0).toFixed(2) +
                      " km² · ";
        }
        const hours =
            summary.totalFlightHours > 0
                ? "~" + summary.totalFlightHours.toFixed(0) + " h voo · "
                : "";
        return (
            area +
            hours +
            summary.calendarSpanDays +
            " dias de calendário · " +
            summary.totalOpDays +
            " dias-equivalente · " +
            summary.bairroCount +
            " bairros"
        );
    }

    function buildCombinedPdfIndexTableHeaderHtml() {
        return (
            `<tr style="background:#1e3a8a;color:#fff;">` +
            `<th style="padding:6px 8px;border:1px solid #cbd5e1;">Ord.</th>` +
            `<th style="padding:6px 8px;border:1px solid #cbd5e1;">Bairro</th>` +
            `<th style="padding:6px 8px;border:1px solid #cbd5e1;">Cronograma</th>` +
            `<th style="padding:6px 8px;border:1px solid #cbd5e1;">Tempo</th>` +
            `<th style="padding:6px 8px;border:1px solid #cbd5e1;">Área</th>` +
            `<th style="padding:6px 8px;border:1px solid #cbd5e1;">PDF</th></tr>`
        );
    }

    function buildCombinedPdfIndexRowHtml(job, seq, s) {
        const st =
            job.status === "error"
                ? "Erro"
                : job.status === "done"
                  ? "Incluído"
                  : "—";
        return (
            `<tr style="background:${s % 2 ? "#f8fafc" : "#fff"};">` +
            `<td style="padding:5px 8px;border:1px solid #e2e8f0;text-align:center;font-weight:800;">${String(seq).padStart(2, "0")}</td>` +
            `<td style="padding:5px 8px;border:1px solid #e2e8f0;font-weight:700;">${escapeHtmlAttr(job.nome)}</td>` +
            `<td style="padding:5px 8px;border:1px solid #e2e8f0;font-size:8px;">${escapeHtmlAttr(job.scheduleText || "—")}</td>` +
            `<td style="padding:5px 8px;border:1px solid #e2e8f0;text-align:right;">${escapeHtmlAttr(job.estTime || "—")}</td>` +
            `<td style="padding:5px 8px;border:1px solid #e2e8f0;text-align:right;">${escapeHtmlAttr(formatJobAreaLine(job))}</td>` +
            `<td style="padding:5px 8px;border:1px solid #e2e8f0;text-align:center;font-size:8px;">${st}</td></tr>`
        );
    }

    function buildCombinedPdfCoverHtml(summary, order, startIdx) {
        const pdfGeradoEm = new Date().toLocaleString("pt-PT");
        const campLine = formatCampaignSummaryLineForPdf(summary);
        const campBlock = summary
            ? `<div class="pdf-chunk pdf-keep" style="margin-bottom:10px;">` +
              `<p style="font-size:11px;color:#0f172a;margin:0 0 6px 0;"><b>Período total da campanha:</b> ${escapeHtmlAttr(summary.rangeText)}</p>` +
              `<p style="font-size:9px;color:#475569;margin:0;line-height:1.45;">${escapeHtmlAttr(campLine)}</p>` +
              `<p style="font-size:8px;color:#64748b;margin:6px 0 0 0;line-height:1.35;">` +
              `<b>Dias de calendário</b> = intervalo real entre o 1.º e o último dia de voo (vários bairros podem partilhar o mesmo dia). ` +
              `<b>Dias-equivalente</b> = carga total de voo ÷ capacidade útil diária (janela horária + baterias).</p></div>`
            : "";
        const intro =
            `<div class="pdf-chunk pdf-keep" style="margin-bottom:8px;">` +
            `<p style="font-size:9px;color:#475569;margin:0;line-height:1.45;">Índice na ordem de execução de voo (prioritário: posição ${startIdx + 1} na lista). Cada secção seguinte traz mapa, malha, janelas horárias e dados do respectivo bairro.</p></div>`;
        const tableChunks = [];
        const chunkSize = 18;
        for (let i = 0; i < order.length; i += chunkSize) {
            const slice = order.slice(i, i + chunkSize);
            const rows = slice
                .map((idx, j) => {
                    const job = bairrosKmlJobs[idx];
                    return buildCombinedPdfIndexRowHtml(job, i + j + 1, i + j);
                })
                .join("");
            const cont =
                i > 0
                    ? `<p style="font-size:8px;color:#64748b;margin:0 0 6px 0;">Índice (continuação)</p>`
                    : "";
            tableChunks.push(
                `<div class="pdf-chunk pdf-keep" style="margin-bottom:8px;">${cont}` +
                    `<table style="width:100%;border-collapse:collapse;font-size:9px;">` +
                    buildCombinedPdfIndexTableHeaderHtml() +
                    rows +
                    `</table></div>`
            );
        }
        return (
            `<div class="pdf-root pdf-combined-cover" style="box-sizing:border-box;width:100%;max-width:700px;margin:0 auto;padding:14px 16px;background:#fff;color:#0f172a;font-family:'Segoe UI',system-ui,sans-serif;font-size:10px;line-height:1.45;">` +
            `<style type="text/css">.pdf-combined-cover .pdf-chunk{page-break-inside:avoid;break-inside:avoid;}</style>` +
            `<div class="pdf-chunk pdf-keep" style="border-bottom:3px solid #22C55E;padding-bottom:10px;margin-bottom:12px;">` +
            `<div style="font-size:18px;font-weight:900;color:#1e3a8a;text-transform:uppercase;">Plano fotogramétrico — campanha municipal</div>` +
            `<div style="font-size:9px;color:#64748b;margin-top:4px;">Documento único com todos os bairros · gerado em ${escapeHtmlAttr(pdfGeradoEm)}</div></div>` +
            campBlock +
            intro +
            tableChunks.join("") +
            `</div>`
        );
    }

    function getHtml2pdfBaseOpts(filename) {
        return {
            margin: [8, 10, 8, 10],
            filename: filename || "documento.pdf",
            image: { type: "jpeg", quality: 0.92 },
            html2canvas: {
                scale: 1.25,
                useCORS: true,
                letterRendering: true,
                logging: false,
                scrollY: 0,
                backgroundColor: "#ffffff",
            },
            pagebreak: {
                mode: ["css", "legacy"],
                avoid: [".pdf-keep", ".pdf-avoid-break", "tr"],
            },
            jsPDF: {
                unit: "mm",
                format: "a4",
                orientation: "portrait",
                compress: true,
            },
        };
    }

    async function htmlFragmentToPdfBlob(html, filename) {
        const pdfApi = window.AEROPLAN_PDF;
        const hasRoot = /\bclass="pdf-root\b/.test(html);
        const wrapped = hasRoot
            ? html
            :
                  `<div class="pdf-root" style="box-sizing:border-box;width:100%;max-width:700px;margin:0 auto;background:#fff;">` +
                  (html.indexOf("pdf-chunk") >= 0
                      ? html
                      : `<div class="pdf-chunk">${html}</div>`) +
                  `</div>`;
        if (pdfApi && typeof pdfApi.savePdfFromHtmlString === "function") {
            return await pdfApi.savePdfFromHtmlString(
                wrapped,
                filename || "_frag.pdf",
                { returnBlob: true }
            );
        }
        return await html2pdf()
            .set(getHtml2pdfBaseOpts(filename))
            .from(
                wrapped.indexOf("pdf-chunk") >= 0
                    ? wrapped
                    : `<div class="pdf-root" style="box-sizing:border-box;width:100%;max-width:700px;margin:0 auto;background:#fff;"><div class="pdf-chunk">${html}</div></div>`
            )
            .outputPdf("blob");
    }

    async function mergePdfBlobs(blobs) {
        const lib = window.PDFLib;
        if (!lib || !lib.PDFDocument) {
            throw new Error(
                "Biblioteca pdf-lib não carregada. Recarregue a página (F5) e verifique a ligação à Internet."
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

    function downloadPdfBytes(bytes, filename) {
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

    function buildJobPdfExportOpts(job, seqNum, total, campSummary) {
        return {
            skipOverlay: true,
            filename: buildSequentialPdfFilename(job, seqNum, total),
            titleBairro: job.nome,
            kmlFilename: job.filename,
            scheduleText: job.scheduleText,
            scheduleTextCompact: formatJobScheduleCompact(job),
            scheduleStartIso: job.scheduleStartIso,
            daysNeeded: job.daysNeeded,
            flightWindowRows: job.flightWindowRows,
            campaignRangeText: campSummary ? campSummary.rangeText : "",
            bairroPdfMode: true,
            fitMapToAoi: true,
            forceFlightPlanning: true,
            hideCampaignInPdf: true,
            hidePointsInPdf: true,
            skipWeatherFetch: true,
            sectionSeqLabel: String(seqNum).padStart(2, "0") + " / " + total,
        };
    }

    function newEmptyBairroJobState() {
        return {
            status: "pending",
            error: null,
            sequenceNum: null,
            scheduleStartIso: null,
            scheduleEndIso: null,
            scheduleText: "—",
            estTime: "—",
            estDays: "—",
            estFlights: "—",
            areaKm2: 0,
            areaHa: 0,
            imagesCount: 0,
            lidarPointsRaw: 0,
            lidarPoints: "—",
        };
    }

    function assignBairrosKmlJobs(specs, batchLabel) {
        bairrosFolderLabel = batchLabel || "";
        cascadeStartIndex = 0;
        planningSnapshot = null;
        bairrosKmlJobs = (specs || []).map((spec, i) => {
            const job = Object.assign(
                {
                    id: "bk_" + i,
                    nome: spec.nome,
                    filename: spec.filename,
                    file: spec.file || null,
                    geojson: spec.geojson || null,
                    sourceFile: spec.sourceFile || null,
                    sourceKind: spec.sourceKind || (spec.file ? "folder" : "multipolygon"),
                },
                newEmptyBairroJobState()
            );
            if (job.geojson) {
                cacheJobRoutePoint(job);
                syncJobAreaFromGeojson(job);
            }
            return job;
        });
    }

    async function bootstrapBairrosBatchOnMap() {
        scheduleRenderBairrosJobsPanel();
        if (typeof window.setUI === "function") {
            window.setUI("results");
        }
        if (typeof window.showSideTab === "function") {
            window.showSideTab("planeamento");
        }

        const api = window.AEROPLAN_BATCH;
        if (!api) {
            console.warn(
                "AEROPLAN_BATCH indisponível — recarregue a página (F5). Lista de bairros carregada na mesma."
            );
            return;
        }
        try {
            if (!api.getCampaignAreaKm2 || api.getCampaignAreaKm2() <= 0) {
                if (typeof api.setCampaignFromCurrentAoi === "function") {
                    api.setCampaignFromCurrentAoi();
                }
                if (
                    (!api.getCampaignAreaKm2 || api.getCampaignAreaKm2() <= 0) &&
                    typeof api.ensureCampaignAoiForBatch === "function"
                ) {
                    await api.ensureCampaignAoiForBatch(bairrosKmlJobs);
                }
            }
            if (typeof api.bootstrapBairrosCampaignLayers === "function") {
                if (typeof window.setUI === "function") {
                    window.setUI("loading");
                }
                await api.bootstrapBairrosCampaignLayers({ showProgress: true });
            }
            await ensureBairrosRoutePoints();
            await refreshAllBairrosJobAreas();
            scheduleRenderBairrosJobsPanel();
            if (typeof window.updateMissionSummaryDisplays === "function") {
                window.updateMissionSummaryDisplays();
            }
            if (typeof window.refreshBairrosChoroplethDisplay === "function") {
                await window.refreshBairrosChoroplethDisplay({ fitMap: true });
            } else if (api.fitMapToCampaignExtent) {
                api.fitMapToCampaignExtent();
            }
        } catch (err) {
            console.error(err);
            alert(
                "Bairros carregados, mas o mapa falhou: " +
                    (err && err.message ? err.message : err) +
                    ". A tabela de bairros está disponível no painel."
            );
        }
        try {
            await window.previewBairroPlanningAtStart(false);
        } catch (err) {
            console.error(err);
        }
        try {
            if (typeof window.estimateAllBairrosAcquisitionMetrics === "function") {
                await window.estimateAllBairrosAcquisitionMetrics();
            }
        } catch (err) {
            console.error(err);
        }
    }

    /**
     * Lê um KML/KMZ e devolve um job por polígono/placemark.
     * Ficheiro com 1 polígono → nome do ficheiro se o Placemark não tiver nome.
     * Ficheiro multipolígono → um job por Placemark (geojson já em memória).
     */
    async function expandKmlFileToBairroSpecs(file, api, opts) {
        opts = opts || {};
        if (!file || !api) return [];
        const geojson = await api.parseKmlFile(file);
        const extracted = api.extractBairroJobsFromGeojson(geojson, file.name);
        if (!extracted.length) return [];
        const multi = extracted.length > 1;
        return extracted.map((spec) => {
            if (!multi && /^Bairro \d+$/i.test(spec.nome)) {
                spec.nome = nomeFromKmlFilename(file.name);
            }
            spec.geojson = spec.geojson || null;
            spec.file = multi ? null : file;
            if (multi) {
                spec.sourceFile = file.name;
            }
            spec.sourceKind =
                opts.sourceKind ||
                (multi ? "folder-multipolygon" : "folder");
            return spec;
        });
    }

    async function ingestKmlFileListAsBatch(fileList, opts) {
        opts = opts || {};
        const files = Array.from(fileList || []).filter((f) =>
            /\.(kml|kmz)$/i.test(f.name)
        );
        if (!files.length) {
            throw new Error("Nenhum ficheiro .kml ou .kmz seleccionado.");
        }
        files.sort((a, b) => a.name.localeCompare(b.name, "pt"));

        const api = window.AEROPLAN_BATCH;
        if (
            !api ||
            typeof api.parseKmlFile !== "function" ||
            typeof api.extractBairroJobsFromGeojson !== "function"
        ) {
            throw new Error("Módulo de lote indisponível. Recarregue a página (F5).");
        }

        const sourceKind = opts.sourceKind || "files";
        const allSpecs = [];
        const skipped = [];
        const total = files.length;
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            if (typeof window.updateProgress === "function") {
                window.updateProgress(
                    15 + Math.round((i / Math.max(1, total)) * 55),
                    `A ler ${i + 1}/${total}: ${file.name}…`
                );
            }
            const specs = await expandKmlFileToBairroSpecs(file, api, {
                sourceKind,
            });
            if (specs.length) {
                allSpecs.push(...specs);
            } else {
                skipped.push(file.name);
            }
        }
        if (!allSpecs.length) {
            throw new Error(
                "Nenhum polígono válido nos ficheiros. Cada KML deve conter um Placemark com Polygon ou MultiPolygon."
            );
        }
        if (skipped.length) {
            console.warn(
                "KML ignorados (sem polígonos): " + skipped.join(", ")
            );
        }
        const batchLabel =
            opts.batchLabel ||
            (files.length === 1
                ? files[0].name.replace(/\.(kml|kmz)$/i, "")
                : `${files.length} ficheiros KML`);
        assignBairrosKmlJobs(
            allSpecs,
            batchLabel + " · " + allSpecs.length + " área(s)"
        );
        if (typeof window.setUI === "function") {
            window.setUI("loading");
        }
        if (typeof window.updateProgress === "function") {
            window.updateProgress(78, "A preparar mapa e sequência de voo…");
        }
        await bootstrapBairrosBatchOnMap();
    }

    /** Vários ficheiros KML/KMZ (multiseleção) — um ou mais polígonos por ficheiro. */
    window.ingestBairrosKmlFiles = async function (fileList, opts) {
        return ingestKmlFileListAsBatch(fileList, Object.assign({ sourceKind: "files" }, opts || {}));
    };

    window.ingestBairrosKmlFolder = async function (fileList) {
        const files = Array.from(fileList || []).filter((f) =>
            /\.(kml|kmz)$/i.test(f.name)
        );
        if (!files.length) {
            throw new Error("Nenhum ficheiro .kml ou .kmz na pasta seleccionada.");
        }
        const firstPath = files[0].webkitRelativePath || "";
        const batchLabel = firstPath.includes("/")
            ? firstPath.split("/")[0]
            : `${files.length} ficheiro(s)`;
        return ingestKmlFileListAsBatch(files, {
            batchLabel,
            sourceKind: "folder",
        });
    };

    /** KML/KMZ único com vários polígonos (um Placemark = um bairro). */
    window.ingestBairrosMultipolygonKml = async function (file) {
        if (!file) {
            throw new Error("Nenhum ficheiro seleccionado.");
        }
        const api = window.AEROPLAN_BATCH;
        if (
            !api ||
            typeof api.parseKmlFile !== "function" ||
            typeof api.extractBairroJobsFromGeojson !== "function"
        ) {
            throw new Error("Módulo de lote indisponível. Recarregue a página (F5).");
        }
        const specs = await expandKmlFileToBairroSpecs(file, api, {
            sourceKind: "multipolygon",
        });
        if (!specs.length) {
            throw new Error(
                "Nenhum polígono válido no ficheiro. Cada bairro deve ser um Placemark com Polygon ou MultiPolygon."
            );
        }
        const baseName = file.name.replace(/\.(kml|kmz)$/i, "");
        assignBairrosKmlJobs(
            specs,
            baseName + " · " + specs.length + " bairros (KML único)"
        );
        await bootstrapBairrosBatchOnMap();
    };

    window.exportBairrosSingleCombinedPdf = async function () {
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length) {
            alert("Seleccione primeiro a pasta com os KML dos bairros.");
            return;
        }
        if (typeof window.exportPDF !== "function") {
            alert("exportPDF não disponível.");
            return;
        }
        if (!window.PDFLib || !window.PDFLib.PDFDocument) {
            alert(
                "Biblioteca pdf-lib não carregada. Recarregue a página (F5). Se persistir, verifique ligação à Internet (CDN)."
            );
            return;
        }
        const overlay = document.getElementById("export-msg");
        const statusEl = document.getElementById("export-status-text");
        if (overlay) overlay.style.display = "flex";
        window.__aeroplanPdfExporting = true;

        const m = window.__aeroplanMap;
        const mapView = m && m.getCenter ? m.getCenter() : null;
        const mapZoom = m && m.getZoom ? m.getZoom() : null;
        const total = bairrosKmlJobs.length;
        const startIdx = getCascadeStartIndex();
        const order = buildOperationalSequenceIndices(startIdx);

        try {
            if (!(await ensureBairrosBatchPlanned(api, startIdx, statusEl))) {
                return;
            }
            const campSummary = computeCampaignScheduleSummary(startIdx);
            const pdfParts = [];
            let ok = 0;

            if (statusEl) {
                statusEl.innerText = "PDF único · capa e índice…";
            }
            const coverHtml = buildCombinedPdfCoverHtml(
                campSummary,
                order,
                startIdx
            );
            const coverBlob = await htmlFragmentToPdfBlob(
                coverHtml,
                "_capa.pdf"
            );
            if (coverBlob) pdfParts.push(coverBlob);

            for (let s = 0; s < order.length; s++) {
                const job = bairrosKmlJobs[order[s]];
                const seqNum = s + 1;
                if (statusEl) {
                    statusEl.innerText = `PDF único · bairro ${seqNum}/${total}: ${job.nome}…`;
                }
                if (job.status === "error") {
                    continue;
                }
                const gj = job.geojson || (await readJobGeojson(job));
                window.__bairrosCascadeActive = true;
                if (job.scheduleStartIso && window.setPlanningStartDate) {
                    window.setPlanningStartDate(job.scheduleStartIso, { force: true });
                }
                await api.setAoiFromGeojson(gj, job.filename, {
                    skipWeather: true,
                    skipAirspace: true,
                    displayName: job.nome,
                    fitMap: false,
                });
                captureMetricsAfterPlanning(api);
                await new Promise((r) =>
                    requestAnimationFrame(() => requestAnimationFrame(r))
                );
                await new Promise((r) => setTimeout(r, 350));
                const blob = await window.exportPDF(
                    Object.assign(
                        { returnBlob: true },
                        buildJobPdfExportOpts(job, seqNum, total, campSummary)
                    )
                );
                window.__bairrosCascadeActive = false;
                if (blob) {
                    pdfParts.push(blob);
                    ok++;
                }
            }

            if (!ok) {
                alert("Não foi possível gerar o PDF único. Verifique erros na tabela.");
                return;
            }

            if (statusEl) {
                statusEl.innerText = "A unir PDFs (capa + todos os bairros)…";
            }
            const outName =
                "AeroPlan_PlanoVoo_Todos_Bairros_" +
                new Date().toISOString().slice(0, 10) +
                ".pdf";
            const mergedBytes = await mergePdfBlobs(pdfParts);
            downloadPdfBytes(mergedBytes, outName);

            if (ok < total) {
                alert(
                    `PDF único gerado com ${ok} de ${total} bairros. Secções com erro foram omitidas.`
                );
            }
        } catch (e) {
            console.error(e);
            alert(
                "Erro ao gerar PDF único: " + (e && e.message ? e.message : e)
            );
        } finally {
            window.__bairrosCascadeActive = false;
            if (m && mapView && mapZoom != null) {
                m.setView(mapView, mapZoom, { animate: false });
            }
            scheduleRenderBairrosJobsPanel();
            window.__aeroplanPdfExporting = false;
            if (overlay) overlay.style.display = "none";
        }
    };

    window.exportBairrosPdfsZip = async function () {
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length) {
            alert("Seleccione primeiro a pasta com os KML dos bairros.");
            return;
        }
        const ZipLib = window.JSZip;
        if (!ZipLib) {
            alert(
                "Biblioteca JSZip não carregada. Recarregue a página (F5). Se persistir, verifique ligação à Internet (CDN)."
            );
            return;
        }
        const overlay = document.getElementById("export-msg");
        const statusEl = document.getElementById("export-status-text");
        if (overlay) overlay.style.display = "flex";

        const m = window.__aeroplanMap;
        const mapView = m && m.getCenter ? m.getCenter() : null;
        const mapZoom = m && m.getZoom ? m.getZoom() : null;
        const zip = new ZipLib();
        let ok = 0;
        const total = bairrosKmlJobs.length;
        const startIdx = getCascadeStartIndex();
        const order = buildOperationalSequenceIndices(startIdx);

        try {
            if (!(await ensureBairrosBatchPlanned(api, startIdx, statusEl))) {
                if (overlay) overlay.style.display = "none";
                return;
            }

            for (let s = 0; s < order.length; s++) {
                const job = bairrosKmlJobs[order[s]];
                const seqNum = s + 1;
                const pdfName = buildSequentialPdfFilename(job, seqNum, total);
                if (statusEl) {
                    statusEl.innerText = `PDF ${seqNum}/${total}: ${job.nome} (${pdfName})…`;
                }
                if (job.status === "error") {
                    continue;
                }
                const gj = job.geojson || (await readJobGeojson(job));
                window.__bairrosCascadeActive = true;
                if (job.scheduleStartIso && window.setPlanningStartDate) {
                    window.setPlanningStartDate(job.scheduleStartIso, { force: true });
                }
                await api.setAoiFromGeojson(gj, job.filename, {
                    skipWeather: true,
                    skipAirspace: true,
                    displayName: job.nome,
                    fitMap: false,
                });
                captureMetricsAfterPlanning(api);
                if (
                    job.areaKm2 > 0 &&
                    Math.abs((window.stats && window.stats.areaKm2) - job.areaKm2) > 0.08
                ) {
                    console.warn(
                        "PDF «" +
                            job.nome +
                            "»: área no mapa (" +
                            (window.stats && window.stats.areaKm2) +
                            " km²) não coincide com a calculada (" +
                            job.areaKm2 +
                            " km²)."
                    );
                }
                await new Promise((r) =>
                    requestAnimationFrame(() => requestAnimationFrame(r))
                );
                await new Promise((r) => setTimeout(r, 350));
                const campSummary = computeCampaignScheduleSummary(startIdx);
                const blob = await window.exportPDF(
                    Object.assign({ returnBlob: true }, buildJobPdfExportOpts(job, seqNum, total, campSummary))
                );
                window.__bairrosCascadeActive = false;
                if (blob) {
                    zip.file(pdfName, blob);
                    ok++;
                }
            }
            if (!ok) {
                alert("Não foi possível gerar nenhum PDF. Verifique erros na tabela de bairros.");
                return;
            }
            if (ok < total) {
                alert(
                    `Foram gerados ${ok} de ${total} PDFs. Bairros com estado «Erro» na tabela foram omitidos.`
                );
            }
            const out = await zip.generateAsync({ type: "blob" });
            const a = document.createElement("a");
            a.href = URL.createObjectURL(out);
            a.download =
                "AeroPlan_PDFs_Bairros_" + new Date().toISOString().slice(0, 10) + ".zip";
            document.body.appendChild(a);
            a.click();
            a.remove();
        } catch (e) {
            console.error(e);
            alert("Erro ao gerar PDFs: " + (e && e.message ? e.message : e));
        } finally {
            window.__bairrosCascadeActive = false;
            if (m && mapView && mapZoom != null) {
                m.setView(mapView, mapZoom, { animate: false });
            }
            scheduleRenderBairrosJobsPanel();
            if (overlay) overlay.style.display = "none";
        }
    };

    function readLeafletScaleHintMeters() {
        const line = document.querySelector(
            "#map .leaflet-control-scale-line"
        );
        if (!line || !line.textContent) return null;
        const t = line.textContent.trim().replace(/\s+/g, "");
        const km = /([\d.,]+)\s*km/i.exec(t);
        if (km) return parseFloat(km[1].replace(",", ".")) * 1000;
        const m = /([\d.,]+)\s*m/i.exec(t);
        if (m) return parseFloat(m[1].replace(",", "."));
        return null;
    }

    function formatScaleHint(meters) {
        if (meters == null || !isFinite(meters)) return "Escala —";
        if (meters >= 1000) {
            return "Escala ≈ " + (meters / 1000).toFixed(1) + " km";
        }
        return "Escala ≈ " + Math.round(meters) + " m";
    }

    function enableChoroplethExportMapInteraction() {
        const m = window.__aeroplanMap;
        if (!m) return;
        if (m.dragging && m.dragging.enable) m.dragging.enable();
        if (m.touchZoom && m.touchZoom.enable) m.touchZoom.enable();
        if (m.scrollWheelZoom && m.scrollWheelZoom.enable) {
            m.scrollWheelZoom.enable();
        }
        if (m.doubleClickZoom && m.doubleClickZoom.enable) {
            m.doubleClickZoom.enable();
        }
        if (m.boxZoom && m.boxZoom.enable) m.boxZoom.enable();
        if (m.keyboard && m.keyboard.enable) m.keyboard.enable();
    }

    /** Só actualiza rótulos; não repõe o centro (permite arrastar o mapa). */
    function syncChoroplethExportUiFromMap() {
        const sess = choroplethExportSession;
        const slider = document.getElementById("choropleth-export-zoom");
        const zoomVal = document.getElementById("choropleth-export-zoom-val");
        const scaleHint = document.getElementById("choropleth-export-scale-hint");
        const m = window.__aeroplanMap;
        if (!sess || !m) return;
        sess.currentZoom = m.getZoom();
        sess.userCenter = m.getCenter();
        const offset = Math.round(sess.currentZoom - sess.baselineZoom);
        if (slider) {
            slider.value = String(Math.min(6, Math.max(-2, offset)));
        }
        if (zoomVal) {
            zoomVal.textContent =
                "Zoom " +
                sess.currentZoom +
                (offset > 0 ? " (+" + offset + ")" : offset < 0 ? " (" + offset + ")" : "");
        }
        if (scaleHint) {
            scaleHint.textContent = formatScaleHint(readLeafletScaleHintMeters());
        }
        scheduleChoroplethExportRerender();
    }

    function scheduleChoroplethExportRerender() {
        const sess = choroplethExportSession;
        const api = window.AEROPLAN_BATCH;
        if (!sess || !api || typeof api.renderBairrosChoropleth !== "function") {
            return;
        }
        clearTimeout(window.__choroplethExportRerenderTimer);
        window.__choroplethExportRerenderTimer = setTimeout(function () {
            if (!choroplethExportSession) return;
            api.renderBairrosChoropleth(choroplethExportSession.items, {
                exportMode: true,
                startIdx: choroplethExportSession.startIdx,
            });
        }, 120);
    }

    /** Slider: altera zoom mantendo o centro actual (após arrastar). */
    function applyChoroplethExportSliderZoom() {
        const sess = choroplethExportSession;
        const slider = document.getElementById("choropleth-export-zoom");
        const m = window.__aeroplanMap;
        if (!sess || !slider || !m) return;
        const offset = Number(slider.value) || 0;
        const zoom = Math.min(20, Math.max(9, sess.baselineZoom + offset));
        sess.currentZoom = zoom;
        m.setZoom(zoom, { animate: false });
        sess.userCenter = m.getCenter();
        syncChoroplethExportUiFromMap();
        scheduleChoroplethExportRerender();
    }

    async function prepareChoroplethExportMap(api, startIdx, order, legendEl, statusEl) {
        const items = buildChoroplethItemsFromOrder(order);
        const needsPlan = order.some(
            (i) =>
                bairrosKmlJobs[i].status !== "done" ||
                !bairrosKmlJobs[i].scheduleStartIso
        );
        if (needsPlan) {
            if (!(await ensureBairrosBatchPlanned(api, startIdx, statusEl))) {
                return null;
            }
        }
        if (typeof api.ensureCampaignAoiForBatch === "function") {
            await api.ensureCampaignAoiForBatch(bairrosKmlJobs);
        }
        await ensureBairrosRoutePoints();
        if (typeof api.setChoroplethCaptureMode === "function") {
            api.setChoroplethCaptureMode(true, { preview: true });
        }
        const legendShell = document.getElementById("bairros-choropleth-legend");
        const legendBody = document.getElementById("bairros-choropleth-legend-body");
        if (legendShell && legendBody) {
            legendBody.innerHTML = buildChoroplethLegendHtml(order, startIdx, {
                compact: true,
            });
            legendShell.classList.remove("hidden");
            legendShell.setAttribute("aria-hidden", "false");
        }
        if (typeof api.fitMapToChoroplethExtent === "function") {
            api.fitMapToChoroplethExtent(items, {
                bufferKm: 0.15,
                forExport: true,
            });
        } else if (api.fitMapToCampaignExtent) {
            api.fitMapToCampaignExtent();
        }
        await new Promise((r) => setTimeout(r, 350));
        const m = window.__aeroplanMap;
        if (m && m.invalidateSize) {
            m.invalidateSize();
        }
        if (typeof api.renderBairrosChoropleth === "function") {
            syncChoroplethPointCounts(order);
            api.renderBairrosChoropleth(items, {
                exportMode: true,
                startIdx,
            });
        }
        const captureZone = document.getElementById("capture-zone");
        if (
            typeof window.fitBairrosChoroplethLegendForCapture === "function" &&
            captureZone
        ) {
            window.fitBairrosChoroplethLegendForCapture(
                captureZone.clientWidth || 1200,
                captureZone.clientHeight || 800
            );
            if (m && m.invalidateSize) {
                m.invalidateSize();
            }
        }
        if (typeof api.renderBairrosChoropleth === "function") {
            api.renderBairrosChoropleth(items, {
                exportMode: true,
                startIdx,
            });
        }
        return items;
    }

    function detachChoroplethExportMapListeners() {
        const m = window.__aeroplanMap;
        if (!m) return;
        m.off("moveend", syncChoroplethExportUiFromMap);
        m.off("zoomend", syncChoroplethExportUiFromMap);
    }

    function teardownChoroplethExportSession() {
        const api = window.AEROPLAN_BATCH;
        const sess = choroplethExportSession;
        detachChoroplethExportMapListeners();
        choroplethExportSession = null;
        const modal = document.getElementById("choropleth-export-modal");
        if (modal) {
            modal.classList.add("hidden");
            modal.setAttribute("aria-hidden", "true");
        }
        if (api && typeof api.setChoroplethCaptureMode === "function") {
            api.setChoroplethCaptureMode(false);
        }
        if (sess && sess.items && api && typeof api.renderBairrosChoropleth === "function") {
            api.renderBairrosChoropleth(sess.items, {
                startIdx: sess.startIdx,
            });
        }
        const legendEl = document.getElementById("bairros-choropleth-legend");
        if (legendEl) {
            legendEl.classList.add("hidden");
            legendEl.setAttribute("aria-hidden", "true");
        }
        if (typeof window.resetBairrosChoroplethLegendCaptureLayout === "function") {
            window.resetBairrosChoroplethLegendCaptureLayout();
        }
        if (typeof window.__fitBairrosChoroplethOnMap === "function") {
            setTimeout(function () {
                window.__fitBairrosChoroplethOnMap();
            }, 120);
        }
        scheduleRenderBairrosJobsPanel();
    }

    window.resetChoroplethExportFrame = async function () {
        const sess = choroplethExportSession;
        const api = window.AEROPLAN_BATCH;
        if (!sess || !api) return;
        const slider = document.getElementById("choropleth-export-zoom");
        if (slider) slider.value = "1";
        if (typeof api.fitMapToChoroplethExtent === "function") {
            api.fitMapToChoroplethExtent(sess.items, {
                bufferKm: 0.15,
                forExport: true,
            });
        }
        const m = window.__aeroplanMap;
        if (m) {
            sess.baselineZoom = m.getZoom();
            sess.baselineCenter = m.getCenter();
            sess.userCenter = m.getCenter();
            applyChoroplethExportSliderZoom();
        }
        if (api && typeof api.renderBairrosChoropleth === "function") {
            api.renderBairrosChoropleth(sess.items, {
                exportMode: true,
                startIdx: sess.startIdx,
            });
        }
    };

    window.cancelChoroplethExportPreview = function () {
        teardownChoroplethExportSession();
    };

    window.confirmChoroplethExportDownload = async function () {
        const sess = choroplethExportSession;
        const api = window.AEROPLAN_BATCH;
        if (!sess || !api) return;
        const modal = document.getElementById("choropleth-export-modal");
        const overlay = document.getElementById("export-msg");
        const statusEl = document.getElementById("export-status-text");
        if (modal) {
            modal.classList.add("hidden");
            modal.setAttribute("aria-hidden", "true");
        }
        const m = window.__aeroplanMap;
        const center = m ? m.getCenter() : sess.baselineCenter;
        const zoom = m ? m.getZoom() : sess.currentZoom;
        if (overlay) overlay.style.display = "flex";
        if (statusEl) {
            statusEl.innerText =
                "A capturar mapa em alta resolução (2560×1440)…";
        }
        try {
            const fname =
                "AeroPlan_Mapa_Bairros_Ordem_" +
                new Date().toISOString().slice(0, 10) +
                ".png";
            if (typeof api.captureMapImagePng === "function") {
                await api.captureMapImagePng(fname, {
                    width: 2560,
                    height: 1440,
                    scale: 2,
                    center: center,
                    zoom: zoom,
                    compensateResize: true,
                    choroplethItems: sess.items,
                    choroplethStartIdx: sess.startIdx,
                });
            } else {
                alert("Captura de mapa não disponível. Recarregue a página (F5).");
            }
        } catch (e) {
            console.error(e);
            alert(
                "Erro ao gerar mapa: " + (e && e.message ? e.message : e)
            );
        } finally {
            if (overlay) overlay.style.display = "none";
            teardownChoroplethExportSession();
        }
    };

    window.exportBairrosChoroplethMapImage = async function () {
        const api = window.AEROPLAN_BATCH;
        if (!api || !bairrosKmlJobs.length) {
            alert("Seleccione primeiro a pasta com os KML dos bairros.");
            return;
        }
        if (choroplethExportSession) {
            return;
        }
        const startIdx = getCascadeStartIndex();
        const order = buildOperationalSequenceIndices(startIdx);
        const statusEl = document.getElementById("export-status-text");
        const overlay = document.getElementById("export-msg");
        const legendEl = document.getElementById("bairros-choropleth-legend");

        if (overlay) overlay.style.display = "flex";
        if (statusEl) statusEl.innerText = "A preparar mapa coroplético…";

        try {
            const items = await prepareChoroplethExportMap(
                api,
                startIdx,
                order,
                legendEl,
                statusEl
            );
            if (!items) return;

            const m = window.__aeroplanMap;
            choroplethExportSession = {
                items,
                order,
                startIdx,
                baselineZoom: m ? m.getZoom() : 14,
                baselineCenter: m ? m.getCenter() : null,
                currentZoom: m ? m.getZoom() : 14,
            };

            const modal = document.getElementById("choropleth-export-modal");
            const slider = document.getElementById("choropleth-export-zoom");
            if (slider) slider.value = "1";
            if (modal) {
                modal.classList.remove("hidden");
                modal.setAttribute("aria-hidden", "false");
            }
            detachChoroplethExportMapListeners();
            enableChoroplethExportMapInteraction();
            if (m) {
                choroplethExportSession.userCenter = m.getCenter();
                applyChoroplethExportSliderZoom();
                m.on("moveend", syncChoroplethExportUiFromMap);
                m.on("zoomend", syncChoroplethExportUiFromMap);
            }
        } catch (e) {
            console.error(e);
            alert(
                "Erro ao preparar mapa: " + (e && e.message ? e.message : e)
            );
            teardownChoroplethExportSession();
        } finally {
            if (overlay) overlay.style.display = "none";
        }
    };

    document.addEventListener("DOMContentLoaded", function () {
        const choroSlider = document.getElementById("choropleth-export-zoom");
        if (choroSlider) {
            choroSlider.addEventListener("input", applyChoroplethExportSliderZoom);
        }
        document.addEventListener("keydown", function (e) {
            if (e.key === "Escape" && choroplethExportSession) {
                window.cancelChoroplethExportPreview();
            }
        });
        const startSel = document.getElementById("bairros-cascade-start");
        if (startSel) {
            startSel.addEventListener("change", function () {
                window.setBairrosCascadeStart(getCascadeStartIndex());
            });
        }
        const inp = document.getElementById("bairros-folder-input");
        if (inp) {
            inp.addEventListener("change", async function (e) {
                const files = e.target.files;
                if (!files || !files.length) return;
                try {
                    await window.ingestBairrosKmlFolder(files);
                } catch (err) {
                    alert(
                        "Erro ao ler pasta: " +
                            (err && err.message ? err.message : err)
                    );
                }
                e.target.value = "";
            });
        }
        const djiInp = document.getElementById("bairros-dji-pilot2-input");
        if (djiInp) {
            djiInp.addEventListener("change", async function (e) {
                const file = e.target.files && e.target.files[0];
                if (!file) return;
                try {
                    await window.ingestBairrosDjiPilot2Kml(file);
                } catch (err) {
                    alert(
                        "Erro ao ler KML DJI: " +
                            (err && err.message ? err.message : err)
                    );
                }
                e.target.value = "";
            });
        }
        const multiInp = document.getElementById("bairros-multipolygon-input");
        if (multiInp) {
            multiInp.addEventListener("change", async function (e) {
                const files = Array.from(e.target.files || []);
                if (!files.length) return;
                try {
                    if (files.length === 1) {
                        await window.ingestBairrosMultipolygonKml(files[0]);
                    } else {
                        await window.ingestBairrosKmlFiles(files);
                    }
                } catch (err) {
                    alert(
                        "Erro ao ler KML: " +
                            (err && err.message ? err.message : err)
                    );
                }
                e.target.value = "";
            });
        }
    });
})();
