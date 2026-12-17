/* ==========================================================================
   AcousticGuard Command Center — 3-Tab Telemetry & Map Controller
   ========================================================================== */

const STORAGE_KEYS = {
  THEME: "acousticguard_theme",
  API_BASE: "acousticguard_api_base"
};

let API_BASE = "https://acousticguard-ai.onrender.com";
let activeSensorCoords = [20.2961, 85.8245];
let activeLocationName = "NH-16 Highway Stretch";
const beaconDistanceM = 180.0;
const micSpacingM = 2.0;

let apiConnected = false;
let localEvents = [];
let envelopeChart = null;
let classDonutChart = null;
let vehicleAnimTimer = null;
let latestPeaks = { mic1Idx: 6, mic2Idx: 8 };
let activeCorridorPath = [];
let activeBeaconCoords = null;
let routeFetchSeq = 0;
let lastRouteKey = "";
let currentFlashingState = false;

// ==================== 3-TAB NAVIGATION (PRESERVES ALL STATE) ====================
function switchTab(tabId) {
  const validTabs = ["command", "stress", "incidents"];
  const target = validTabs.includes(tabId) ? tabId : "command";

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    const isMatch = btn.dataset.tab === target;
    btn.classList.toggle("active", isMatch);
    btn.setAttribute("aria-selected", isMatch ? "true" : "false");
  });

  document.querySelectorAll(".tab-view").forEach((view) => {
    view.classList.toggle("active", view.id === `tab-${target}`);
  });

  if (target === "command") {
    setTimeout(() => {
      map.invalidateSize();
    }, 60);
  }
}

// ==================== THEME MANAGEMENT (SYSTEM / DARK / LIGHT) ====================
const systemMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

function getStoredThemeChoice() {
  return localStorage.getItem(STORAGE_KEYS.THEME) || "system";
}

function resolveTheme(choice) {
  if (choice === "light" || choice === "dark") return choice;
  return systemMediaQuery.matches ? "dark" : "light";
}

function setThemeMode(choice) {
  localStorage.setItem(STORAGE_KEYS.THEME, choice);
  applyTheme(choice);
}

function applyTheme(choice) {
  const effective = resolveTheme(choice);
  document.documentElement.setAttribute("data-theme", effective);

  document.querySelectorAll(".theme-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themeChoice === choice);
  });

  updateChartThemeColors(effective);
}

systemMediaQuery.addEventListener("change", () => {
  if (getStoredThemeChoice() === "system") {
    applyTheme("system");
  }
});

// ==================== API BASE URL & HEALTH / CLASSES / EVENTS ====================
function normalizeApiBase(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  return trimmed.replace(/\/+$/, "");
}

function initApiBase() {
  const saved = localStorage.getItem(STORAGE_KEYS.API_BASE) || "https://acousticguard-ai.onrender.com";
  API_BASE = normalizeApiBase(saved);
  const input = document.getElementById("apiBaseInput");
  if (input) input.value = API_BASE;
}

function applyApiBaseUrl() {
  const input = document.getElementById("apiBaseInput");
  API_BASE = normalizeApiBase(input ? input.value : "");
  localStorage.setItem(STORAGE_KEYS.API_BASE, API_BASE);
  checkApiHealth(true);
}

function setApiPillState(state, text) {
  const pill = document.getElementById("apiStatusPill");
  const label = document.getElementById("apiStatusText");
  pill.className = `api-pill ${state}`;
  label.textContent = text;
}

async function checkApiHealth(alsoLoadData = false) {
  const healthVal = document.getElementById("backendHealthVal");
  const healthBar = document.getElementById("backendHealthBar");
  const modelBadge = document.getElementById("modelActiveBadge");

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);

    const res = await fetch(`${API_BASE}/health`, { signal: controller.signal });
    clearTimeout(timer);

    const contentType = res.headers.get("content-type") || "";
    if (!res.ok || !contentType.includes("application/json")) {
      throw new Error(`HTTP ${res.status}`);
    }

    const data = await res.json();
    if (data && data.status === "healthy") {
      apiConnected = true;
      setApiPillState("connected", API_BASE ? "CONNECTED (CUSTOM)" : "CONNECTED (FASTAPI)");
      healthVal.textContent = "HEALTHY · 100%";
      healthBar.style.width = "100%";
      healthBar.className = "thin-bar-fill cyan";
      modelBadge.innerHTML = data.model_loaded
        ? `<span class="dot-ok"></span> Random Forest 3-Class`
        : `Model Standby`;

      if (alsoLoadData) {
        await Promise.allSettled([fetchClasses(), fetchEvents()]);
      }
      return true;
    }
    throw new Error("Unexpected /health payload");
  } catch (_) {
    apiConnected = false;
    if (API_BASE) {
      setApiPillState("error", "API UNREACHABLE");
      healthVal.textContent = "OFFLINE";
      healthBar.style.width = "18%";
      healthBar.className = "thin-bar-fill red";
    } else {
      setApiPillState("demo", "DEMO / STANDBY");
      healthVal.textContent = "STANDBY (DEMO)";
      healthBar.style.width = "92%";
      healthBar.className = "thin-bar-fill cyan";
    }
    return false;
  }
}

async function fetchClasses() {
  try {
    const res = await fetch(`${API_BASE}/classes`);
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data.classes)) {
      document.getElementById("classesLoadedTag").textContent = `${data.classes.length} CLASSES`;
    }
  } catch (_) { }
}

async function fetchEvents() {
  try {
    const res = await fetch(`${API_BASE}/events`);
    const contentType = res.headers.get("content-type") || "";
    if (!res.ok || !contentType.includes("application/json")) return;
    const data = await res.json();
    if (Array.isArray(data.events)) {
      localEvents = data.events;
      renderEventsViews(localEvents, data.total_logged, data.overspeed_count);
    }
  } catch (_) { }
}

// ==================== UNIVERSAL LEAFLET MAP LOGIC (UNMODIFIED TILES & COORDS) ====================
function projectGpsAhead(lat, lon, distanceM = 180.0, bearingDeg = 45.0) {
  const R = 6371000.0;
  const lat1 = (lat * Math.PI) / 180;
  const lon1 = (lon * Math.PI) / 180;
  const brng = (bearingDeg * Math.PI) / 180;
  const dDivR = distanceM / R;
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(dDivR) +
    Math.cos(lat1) * Math.sin(dDivR) * Math.cos(brng)
  );
  const lon2 = lon1 + Math.atan2(
    Math.sin(brng) * Math.sin(dDivR) * Math.cos(lat1),
    Math.cos(dDivR) - Math.sin(lat1) * Math.sin(lat2)
  );
  return [
    Number(((lat2 * 180) / Math.PI).toFixed(6)),
    Number(((lon2 * 180) / Math.PI).toFixed(6))
  ];
}

const map = L.map("map", { zoomControl: true }).setView(activeSensorCoords, 16);

// Keyless OpenStreetMap Road Map + Esri Satellite Layer
const streetLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  attribution: "© OpenStreetMap contributors",
  maxZoom: 19,
  className: "muted-road-tiles"
}).addTo(map);

const satelliteLayer = L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  {
    attribution: "Tiles © Esri",
    maxZoom: 19
  }
);

L.control.layers(
  { "Road Map": streetLayer, "Satellite View": satelliteLayer },
  null,
  { position: "topright" }
).addTo(map);

let sensorMarker, beaconMarker, corridorLine, vehicleMarker;

function syncLocationLabels(bearing) {
  const coordStr = `${activeSensorCoords[0].toFixed(6)}, ${activeSensorCoords[1].toFixed(6)}`;
  document.getElementById("gpsCoordsText").textContent = `${coordStr} · Bearing ${Math.round(bearing)}°`;
  document.getElementById("headerCoordsTag").textContent = coordStr;
  document.getElementById("navCoordsLabel").textContent = coordStr;
  document.getElementById("labCoordsText").textContent = `${coordStr} · Mic Spacing ${micSpacingM.toFixed(1)}m`;

  document.getElementById("activeLocationLabel").textContent = activeLocationName;
  document.getElementById("headerRoadTitle").textContent = activeLocationName;
  document.getElementById("navRoadLabel").textContent = activeLocationName;
  document.getElementById("labRoadLabel").textContent = activeLocationName;
}

function getBearingDeg() {
  const raw = parseFloat(document.getElementById("bearingInput").value);
  return Number.isFinite(raw) ? raw : 68;
}

async function fetchSnappedRoadRoute(sensorCoords, rawBeaconCoords) {
  const [sLat, sLon] = sensorCoords;
  const [bLat, bLon] = rawBeaconCoords;
  const url = `https://router.project-osrm.org/route/v1/driving/${sLon},${sLat};${bLon},${bLat}?overview=full&geometries=geojson`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`OSRM HTTP ${res.status}`);
    const data = await res.json();
    const coords = data?.routes?.[0]?.geometry?.coordinates;
    if (Array.isArray(coords) && coords.length >= 2) {
      return coords.map(([lon, lat]) => [Number(lat.toFixed(6)), Number(lon.toFixed(6))]);
    }
    return null;
  } catch (_) {
    clearTimeout(timer);
    return null;
  }
}

function renderCorridorLayers(beaconCoords, pathCoords, isFlashing) {
  if (sensorMarker) map.removeLayer(sensorMarker);
  if (beaconMarker) map.removeLayer(beaconMarker);
  if (corridorLine) map.removeLayer(corridorLine);

  const sensorIcon = L.divIcon({
    className: "",
    html: `<div class="pin-sensor">🎙️</div>`,
    iconSize: [34, 34],
    iconAnchor: [17, 17]
  });
  const beaconIcon = L.divIcon({
    className: "",
    html: `<div class="pin-beacon ${isFlashing ? "flashing" : ""}">⚠️</div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18]
  });

  sensorMarker = L.marker(activeSensorCoords, { icon: sensorIcon })
    .addTo(map)
    .bindPopup(`<b>Dual-Mic Acoustic Sensor</b><br/>${activeLocationName}`);

  beaconMarker = L.marker(beaconCoords, { icon: beaconIcon })
    .addTo(map)
    .bindPopup(`<b>Village Crossing Beacon</b><br/>180m ahead (Road-Snapped)`);

  corridorLine = L.polyline(pathCoords, {
    color: isFlashing ? "#ef4444" : "#38bdf8",
    weight: 5,
    opacity: 0.88,
    dashArray: isFlashing ? null : "8, 8"
  }).addTo(map);
}

async function updateCorridorGraphics(isFlashing = false, refreshRoute = true) {
  currentFlashingState = isFlashing;
  const bearing = getBearingDeg();
  const limit = parseFloat(document.getElementById("speedLimitInput").value) || 40;
  const projectedBeacon = projectGpsAhead(activeSensorCoords[0], activeSensorCoords[1], beaconDistanceM, bearing);
  const routeKey = `${activeSensorCoords[0]},${activeSensorCoords[1]}:${bearing}`;

  document.getElementById("kpiLimitVal").innerHTML = `${limit.toFixed(1)} <small>km/h</small>`;
  syncLocationLabels(bearing);

  // Use existing snapped route if unchanged; otherwise draw immediate fallback and fetch OSRM road route
  if (routeKey === lastRouteKey && activeCorridorPath.length >= 2 && activeBeaconCoords) {
    renderCorridorLayers(activeBeaconCoords, activeCorridorPath, currentFlashingState);
    if (!refreshRoute) return;
  } else {
    activeBeaconCoords = projectedBeacon;
    activeCorridorPath = [activeSensorCoords, projectedBeacon];
    renderCorridorLayers(activeBeaconCoords, activeCorridorPath, currentFlashingState);
  }

  if (!refreshRoute && routeKey === lastRouteKey) return;

  const seq = ++routeFetchSeq;
  const snappedPath = await fetchSnappedRoadRoute(activeSensorCoords, projectedBeacon);
  if (seq !== routeFetchSeq) return;

  if (snappedPath && snappedPath.length >= 2) {
    activeSensorCoords = [...snappedPath[0]];
    activeCorridorPath = snappedPath;
    activeBeaconCoords = [...snappedPath[snappedPath.length - 1]];
    lastRouteKey = `${activeSensorCoords[0]},${activeSensorCoords[1]}:${bearing}`;
    syncLocationLabels(bearing);
    renderCorridorLayers(activeBeaconCoords, activeCorridorPath, currentFlashingState);
  } else {
    activeCorridorPath = [activeSensorCoords, projectedBeacon];
    activeBeaconCoords = projectedBeacon;
    lastRouteKey = routeKey;
    renderCorridorLayers(activeBeaconCoords, activeCorridorPath, currentFlashingState);
  }
}

map.on("click", async (e) => {
  activeSensorCoords = [
    Number(e.latlng.lat.toFixed(6)),
    Number(e.latlng.lng.toFixed(6))
  ];
  activeLocationName = `Road Node (${activeSensorCoords[0].toFixed(4)}, ${activeSensorCoords[1].toFixed(4)})`;
  updateCorridorGraphics(false, true);

  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${activeSensorCoords[0]}&lon=${activeSensorCoords[1]}`
    );
    const geo = await res.json();
    if (geo && geo.address) {
      const road =
        geo.address.road ||
        geo.address.highway ||
        geo.address.suburb ||
        geo.address.village ||
        geo.address.town ||
        geo.address.city;
      const state = geo.address.state || "";
      if (road) {
        activeLocationName = state ? `${road}, ${state}` : road;
        syncLocationLabels(getBearingDeg());
      }
    }
  } catch (_) { }
});

async function searchMapLocation() {
  const q = document.getElementById("mapSearchInput").value.trim();
  if (!q) return;
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`
    );
    const results = await res.json();
    if (results && results.length > 0) {
      activeSensorCoords = [
        Number(parseFloat(results[0].lat).toFixed(6)),
        Number(parseFloat(results[0].lon).toFixed(6))
      ];
      activeLocationName = results[0].display_name.split(",").slice(0, 2).join(",");
      map.setView(activeSensorCoords, 16);
      updateCorridorGraphics(false, true);
    } else {
      alert("Location not found. Try a broader city or highway name.");
    }
  } catch (err) {
    alert("Search failed: " + err.message);
  }
}

function useMyGPS() {
  if (!navigator.geolocation) return alert("Geolocation not supported.");
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      activeSensorCoords = [
        Number(pos.coords.latitude.toFixed(6)),
        Number(pos.coords.longitude.toFixed(6))
      ];
      activeLocationName = "Live GPS Deployment";
      map.setView(activeSensorCoords, 17);
      updateCorridorGraphics(false, true);
    },
    () => alert("Unable to fetch GPS location.")
  );
}

function recenterMap() {
  map.setView(activeSensorCoords, 16);
}

function interpolateAlongPath(path, t) {
  if (!path || path.length === 0) return activeSensorCoords;
  if (path.length === 1 || t <= 0) return path[0];
  if (t >= 1) return path[path.length - 1];

  const segLengths = [];
  let totalLen = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const dLat = path[i + 1][0] - path[i][0];
    const dLon = path[i + 1][1] - path[i][1];
    const len = Math.hypot(dLat, dLon);
    segLengths.push(len);
    totalLen += len;
  }
  if (totalLen === 0) return path[path.length - 1];

  let target = t * totalLen;
  for (let i = 0; i < segLengths.length; i++) {
    if (target <= segLengths[i] || i === segLengths.length - 1) {
      const localT = segLengths[i] > 0 ? target / segLengths[i] : 0;
      return [
        path[i][0] + (path[i + 1][0] - path[i][0]) * localT,
        path[i][1] + (path[i + 1][1] - path[i][1]) * localT
      ];
    }
    target -= segLengths[i];
  }
  return path[path.length - 1];
}

function animateVehicle(speedKmph, isOverspeed) {
  if (vehicleAnimTimer) {
    clearInterval(vehicleAnimTimer);
    vehicleAnimTimer = null;
  }
  if (vehicleMarker) map.removeLayer(vehicleMarker);

  const bearing = getBearingDeg();
  const fallbackBeacon = projectGpsAhead(activeSensorCoords[0], activeSensorCoords[1], beaconDistanceM, bearing);
  const path = activeCorridorPath.length >= 2
    ? activeCorridorPath
    : [activeSensorCoords, activeBeaconCoords || fallbackBeacon];

  const vIcon = L.divIcon({
    className: "",
    html: `<div style="background:${isOverspeed ? "#ef4444" : "#10b981"}; color:white; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:700; border:2px solid white; white-space:nowrap; box-shadow:0 2px 10px rgba(0,0,0,0.45);">${Math.round(speedKmph)} km/h</div>`,
    iconAnchor: [26, 12]
  });

  vehicleMarker = L.marker(path[0], { icon: vIcon }).addTo(map);
  let step = 0;
  vehicleAnimTimer = setInterval(() => {
    step++;
    const t = step / 40;
    vehicleMarker.setLatLng(interpolateAlongPath(path, t));
    if (step >= 40) {
      clearInterval(vehicleAnimTimer);
      vehicleAnimTimer = null;
    }
  }, 55);
}

// ==================== CHARTS: DUAL-MIC WAVEFORM + CLASSIFICATION DONUT ====================
const tdoaWindowPlugin = {
  id: "tdoaWindowHighlight",
  beforeDatasetsDraw(chart) {
    const { ctx, chartArea, scales } = chart;
    if (!chartArea || !scales.x) return;
    const x1 = scales.x.getPixelForValue(latestPeaks.mic1Idx);
    const x2 = scales.x.getPixelForValue(latestPeaks.mic2Idx);
    if (!Number.isFinite(x1) || !Number.isFinite(x2)) return;

    const left = Math.min(x1, x2);
    const width = Math.max(4, Math.abs(x2 - x1));
    ctx.save();
    ctx.fillStyle = "rgba(56, 189, 248, 0.16)";
    ctx.fillRect(left, chartArea.top, width, chartArea.bottom - chartArea.top);
    ctx.strokeStyle = "rgba(56, 189, 248, 0.65)";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(x1, chartArea.top);
    ctx.lineTo(x1, chartArea.bottom);
    ctx.moveTo(x2, chartArea.top);
    ctx.lineTo(x2, chartArea.bottom);
    ctx.stroke();
    ctx.restore();
  }
};

function initCharts() {
  const wfCtx = document.getElementById("envelopeChart").getContext("2d");
  envelopeChart = new Chart(wfCtx, {
    type: "line",
    plugins: [tdoaWindowPlugin],
    data: {
      labels: Array.from({ length: 16 }, (_, i) => (i * 0.05).toFixed(2) + "s"),
      datasets: [
        {
          label: "Mic 1 (Entry)",
          data: [0.09, 0.11, 0.15, 0.26, 0.52, 0.84, 0.96, 0.72, 0.44, 0.24, 0.15, 0.11, 0.09, 0.08, 0.08, 0.08],
          borderColor: "#38bdf8",
          backgroundColor: "rgba(56, 189, 248, 0.16)",
          fill: true,
          borderWidth: 2,
          tension: 0.35,
          pointRadius: 0
        },
        {
          label: "Mic 2 (+2.0m)",
          data: [0.08, 0.09, 0.11, 0.14, 0.24, 0.48, 0.81, 0.94, 0.74, 0.45, 0.25, 0.16, 0.11, 0.09, 0.08, 0.08],
          borderColor: "#f59e0b",
          backgroundColor: "rgba(245, 158, 11, 0.12)",
          fill: true,
          borderWidth: 2,
          tension: 0.35,
          pointRadius: 0
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 300 },
      plugins: {
        legend: { display: false },
        tooltip: { mode: "index", intersect: false }
      },
      scales: {
        x: {
          ticks: { color: "#758ca6", font: { size: 9, family: "JetBrains Mono" }, maxTicksLimit: 6 },
          grid: { color: "rgba(148, 163, 184, 0.08)" }
        },
        y: {
          display: false,
          min: 0
        }
      }
    }
  });

  const donutCtx = document.getElementById("classDonutChart").getContext("2d");
  classDonutChart = new Chart(donutCtx, {
    type: "doughnut",
    data: {
      labels: ["Heavy Vehicle", "Car", "Motorcycle"],
      datasets: [
        {
          data: [87.0, 9.5, 3.5],
          backgroundColor: ["#f59e0b", "#38bdf8", "#a855f7"],
          borderWidth: 0,
          hoverOffset: 3
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "70%",
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (ctx) => `${ctx.label}: ${ctx.parsed.toFixed(1)}%`
          }
        }
      }
    }
  });
}

function updateChartThemeColors(effectiveTheme) {
  if (!envelopeChart) return;
  const isLight = effectiveTheme === "light";
  envelopeChart.options.scales.x.ticks.color = isLight ? "#64748b" : "#758ca6";
  envelopeChart.options.scales.x.grid.color = isLight
    ? "rgba(15, 23, 42, 0.07)"
    : "rgba(148, 163, 184, 0.08)";
  envelopeChart.update("none");
}

// ==================== MEL-SPECTROGRAM HEATMAP RENDERER ====================
function thermalColor(norm) {
  const v = Math.max(0, Math.min(1, norm));
  if (v < 0.25) {
    const t = v / 0.25;
    return [8, Math.round(25 + t * 65), Math.round(45 + t * 110)];
  }
  if (v < 0.55) {
    const t = (v - 0.25) / 0.3;
    return [Math.round(8 + t * 48), Math.round(90 + t * 100), Math.round(155 + t * 90)];
  }
  if (v < 0.8) {
    const t = (v - 0.55) / 0.25;
    return [Math.round(56 + t * 189), Math.round(190 - t * 32), Math.round(245 - t * 234)];
  }
  const t = (v - 0.8) / 0.2;
  return [Math.round(245 - t * 6), Math.round(158 - t * 90), Math.round(11 + t * 57)];
}

function renderSpectrogramPreview(matrix, sourceDesc = "Latest Pass-By Acoustic Signature") {
  const canvas = document.getElementById("spectrogramCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");

  let grid = matrix;
  if (!Array.isArray(grid) || !grid.length || !Array.isArray(grid[0])) {
    const rows = 32;
    const cols = 64;
    grid = Array.from({ length: rows }, (_, r) =>
      Array.from({ length: cols }, (_, c) => {
        const passPeak = Math.exp(-Math.pow((c - 30) / 13, 2));
        const lowBand = Math.exp(-r / 12);
        return -1.4 + passPeak * lowBand * 3.1 + Math.sin(r * 0.4 + c * 0.2) * 0.18;
      })
    );
  }

  const rows = grid.length;
  const cols = grid[0].length;
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const val = Number(grid[r][c]);
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
    }
  }
  const span = maxVal - minVal || 1;

  canvas.width = cols;
  canvas.height = rows;
  const img = ctx.createImageData(cols, rows);
  for (let r = 0; r < rows; r++) {
    const srcRow = rows - 1 - r;
    for (let c = 0; c < cols; c++) {
      const norm = (Number(grid[srcRow][c]) - minVal) / span;
      const [R, G, B] = thermalColor(norm);
      const idx = (r * cols + c) * 4;
      img.data[idx] = R;
      img.data[idx + 1] = G;
      img.data[idx + 2] = B;
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  document.getElementById("spectroMetaTag").textContent = `${rows}×${cols} Mel Bands`;
  const srcLabel = document.getElementById("spectroSourceLabel");
  if (srcLabel) srcLabel.textContent = `Source: ${sourceDesc} (spectrogram_preview)`;
}

// ==================== DASHBOARD TELEMETRY UPDATER ====================
function buildFallbackProbs(vehicleType, confidence) {
  const conf = Number(confidence) || 0.85;
  const rem = Math.max(0, 1 - conf);
  const probs = { car: 0, heavy_vehicle: 0, motorcycle: 0 };
  if (vehicleType === "heavy_vehicle") {
    probs.heavy_vehicle = conf;
    probs.car = rem * 0.72;
    probs.motorcycle = rem * 0.28;
  } else if (vehicleType === "motorcycle") {
    probs.motorcycle = conf;
    probs.car = rem * 0.7;
    probs.heavy_vehicle = rem * 0.3;
  } else {
    probs.car = conf;
    probs.heavy_vehicle = rem * 0.74;
    probs.motorcycle = rem * 0.26;
  }
  return probs;
}

function updateClassificationPanel(cls, spectroSource = "Latest Pass-By Acoustic Signature") {
  const vType = cls.vehicle_type || "car";
  const confPct = Math.round((cls.confidence || 0) * 100);
  const probs = cls.probabilities || buildFallbackProbs(vType, cls.confidence);

  const avatars = { heavy_vehicle: "🚚", car: "🚗", motorcycle: "🏍️" };
  document.getElementById("vehicleAvatar").textContent = avatars[vType] || "🚗";
  document.getElementById("vehicleClassText").textContent = vType.replace("_", " ");
  document.getElementById("topConfidenceBadge").textContent = `${confPct}% CONF`;
  document.getElementById("donutCenterPct").textContent = `${confPct}%`;

  const pHeavy = (probs.heavy_vehicle || 0) * 100;
  const pCar = (probs.car || 0) * 100;
  const pMoto = (probs.motorcycle || 0) * 100;

  document.getElementById("probHeavyText").textContent = `${pHeavy.toFixed(1)}%`;
  document.getElementById("probCarText").textContent = `${pCar.toFixed(1)}%`;
  document.getElementById("probMotoText").textContent = `${pMoto.toFixed(1)}%`;

  if (classDonutChart) {
    classDonutChart.data.datasets[0].data = [pHeavy, pCar, pMoto];
    classDonutChart.update();
  }

  renderSpectrogramPreview(cls.spectrogram_preview, spectroSource);
}

function updateDashboardUI(data, logLocally = true) {
  const cls = data.classification || {};
  const spd = data.speed_estimation || {};
  const risk = data.risk_assessment || {};
  const limit = parseFloat(document.getElementById("speedLimitInput").value) || 40;
  const beacon = risk.village_beacon || {
    triggered: spd.speed_kmph > limit,
    eta_seconds: Number((beaconDistanceM / Math.max((spd.speed_kmph || 40) / 3.6, 0.1)).toFixed(1)),
    alert_message: "CLEAR: Traffic within safe speed threshold"
  };
  const isOver = Boolean(beacon.triggered);
  const vType = cls.vehicle_type || "car";

  updateClassificationPanel(cls, `${vType.replace("_", " ")} pass-by`);

  // Center KPI Strip
  const speedNum = Number(spd.speed_kmph || 0);
  const deltaKmph = speedNum - limit;
  const speedValEl = document.getElementById("kpiSpeedVal");
  const speedDeltaEl = document.getElementById("kpiSpeedDelta");
  speedValEl.innerHTML = `${speedNum.toFixed(1)} <small>km/h</small>`;
  speedValEl.className = `kpi-value mono ${isOver ? "red" : "emerald"}`;
  speedDeltaEl.textContent = deltaKmph > 0 ? `+${deltaKmph.toFixed(1)} over` : `${deltaKmph.toFixed(1)} safe`;
  speedDeltaEl.className = `kpi-sub mono ${isOver ? "danger" : "safe"}`;

  document.getElementById("kpiLimitVal").innerHTML = `${limit.toFixed(1)} <small>km/h</small>`;

  const dtSec = Number(spd.time_difference_seconds || 0);
  document.getElementById("kpiTdoaVal").innerHTML = `${dtSec.toFixed(4)} <small>s</small>`;
  document.getElementById("kpiEtaVal").innerHTML = `${beacon.eta_seconds} <small>s</small>`;

  const mult = Number(risk.vehicle_mass_multiplier || 1.0);
  document.getElementById("kpiMassVal").textContent = `${mult.toFixed(2)}x`;
  document.getElementById("kpiMassClass").textContent = vType.replace("_", " ");

  const corrConf = spd.correlation_confidence != null ? Number(spd.correlation_confidence) : 0.88;
  const corrEl = document.getElementById("kpiCorrVal");
  corrEl.textContent = corrConf.toFixed(3);
  corrEl.className = `kpi-value mono ${corrConf >= 0.35 ? "emerald" : "red"}`;
  document.getElementById("kpiCorrStatus").textContent = corrConf >= 0.35 ? "Strong Lock" : "Low Lock";

  // Left System Status: Signal Reliability & SNR
  const snr = Number(spd.energy_quality_ratio || 4.9);
  const reliable = spd.reliability_status === "RELIABLE";
  const relBadge = document.getElementById("signalReliabilityBadge");
  relBadge.textContent = spd.reliability_status || "RELIABLE";
  relBadge.className = `reliability-pill ${reliable ? "reliable" : "degraded"}`;
  document.getElementById("snrValueText").textContent = `SNR ${snr.toFixed(2)}`;
  const snrBar = document.getElementById("snrQualityBar");
  snrBar.style.width = `${Math.min(100, Math.max(12, (snr / 6.5) * 100))}%`;
  snrBar.className = `thin-bar-fill ${reliable ? "amber" : "red"}`;

  // Bottom Strip: Mass Risk & 180m Crossing Beacon
  const numericScore = Math.min(10, Math.max(1.2, (speedNum / limit) * 4.5 * mult)).toFixed(1);
  document.getElementById("riskScoreText").innerHTML = `${numericScore} <small>/ 10</small>`;
  document.getElementById("riskFillBar").style.width = `${Math.min(100, Number(numericScore) * 10)}%`;

  const riskLevel = (risk.risk_level || (isOver ? "HIGH" : "NORMAL")).toUpperCase();
  const riskBadge = document.getElementById("riskLevelBadge");
  riskBadge.textContent = riskLevel;
  riskBadge.className = `risk-level-badge ${riskLevel.toLowerCase()}`;
  const effExcess = Number(risk.effective_risk_excess_kmph ?? deltaKmph * mult);
  document.getElementById("riskEffectiveExcess").textContent =
    `${effExcess >= 0 ? "+" : ""}${effExcess.toFixed(1)} eff. km/h`;

  const beaconCard = document.getElementById("beaconStripCard");
  beaconCard.className = `panel-card strip-beacon ${isOver ? "alert" : "clear"}`;
  document.getElementById("beaconStateTag").textContent = isOver ? "TRIGGERED" : "CLEAR";
  document.getElementById("beaconPulseIcon").textContent = isOver ? "⚠" : "✓";
  document.getElementById("beaconText").textContent = beacon.alert_message;

  // Dual-Mic Envelope Chart
  document.getElementById("lagBadge").textContent = `Δt: ${dtSec.toFixed(3)}s · ${speedNum.toFixed(1)} km/h`;
  document.getElementById("waveformPeakDelta").textContent = `Lag Window: ${dtSec.toFixed(4)} s`;

  if (spd.envelopes_preview && envelopeChart) {
    const m1 = spd.envelopes_preview.mic1 || [];
    const m2 = spd.envelopes_preview.mic2 || [];
    const step = Number(spd.envelopes_preview.time_step_sec || 0.05);

    let max1 = -Infinity;
    let max2 = -Infinity;
    let i1 = 0;
    let i2 = 0;
    m1.forEach((v, idx) => { if (v > max1) { max1 = v; i1 = idx; } });
    m2.forEach((v, idx) => { if (v > max2) { max2 = v; i2 = idx; } });
    latestPeaks = { mic1Idx: i1, mic2Idx: i2 };

    envelopeChart.data.labels = m1.map((_, i) => (i * step).toFixed(2) + "s");
    envelopeChart.data.datasets[0].data = m1;
    envelopeChart.data.datasets[1].data = m2;
    envelopeChart.update();
  }

  // Update Map & Animate Vehicle
  updateCorridorGraphics(isOver, false);
  animateVehicle(speedNum, isOver);

  // Event Log & Recent Passes
  if (logLocally) {
    const record = data.logged_event || {
      timestamp: new Date().toLocaleTimeString([], { hour12: false }),
      location_name: activeLocationName,
      sensor_coords: [...activeSensorCoords],
      vehicle_type: vType,
      confidence: cls.confidence || 0.85,
      speed_kmph: speedNum,
      speed_limit_kmph: limit,
      overspeed: isOver,
      risk_level: riskLevel,
      eta_seconds: beacon.eta_seconds
    };
    localEvents.unshift(record);
    localEvents = localEvents.slice(0, 50);
    renderEventsViews(localEvents);
  }
}

function getBeaconBadge(ev) {
  const risk = (ev.risk_level || "NORMAL").toUpperCase();
  const isOver = Boolean(ev.overspeed);
  if (isOver && risk === "HIGH") {
    return { cls: "red", text: `TRIGGERED (${ev.eta_seconds ?? "--"}s)` };
  }
  if (isOver) {
    return { cls: "amber", text: `WARNING (${ev.eta_seconds ?? "--"}s)` };
  }
  return { cls: "green", text: "CLEAR" };
}

function renderEventsViews(events, totalOverride = null, overspeedOverride = null) {
  const total = totalOverride != null ? totalOverride : events.length;
  const highCount = events.filter((e) => (e.risk_level || "").toUpperCase() === "HIGH").length;
  const medCount = events.filter((e) => (e.risk_level || "").toUpperCase() === "MEDIUM").length;
  const overTotal = overspeedOverride != null
    ? overspeedOverride
    : events.filter((e) => Boolean(e.overspeed)).length;

  // Command Center & Header Badges
  document.getElementById("highAlertCount").textContent = highCount;
  document.getElementById("mediumAlertCount").textContent = medCount;
  document.getElementById("totalLoggedCount").textContent = total;
  document.getElementById("overspeedBellCount").textContent = overTotal;
  document.getElementById("tabLogCount").textContent = total;
  document.getElementById("eventsCountTag").textContent = `${total} LOGGED`;

  // Incident Log Tab Summary Bar
  document.getElementById("logTabTotal").textContent = total;
  document.getElementById("logTabOverspeed").textContent = overTotal;
  document.getElementById("logTabHigh").textContent = highCount;
  document.getElementById("logTabMedium").textContent = medCount;

  // 1. Compact Recent Passes Preview (Last 4 in Command Center Right Column)
  const recentList = document.getElementById("recentPassesList");
  if (!events || events.length === 0) {
    recentList.innerHTML = `<div class="recent-empty">No passes logged yet. Upload dual-mic audio or click <strong>Simulate Pass</strong>.</div>`;
  } else {
    recentList.innerHTML = events
      .slice(0, 4)
      .map((ev) => {
        const risk = (ev.risk_level || "NORMAL").toUpperCase();
        const badge = getBeaconBadge(ev);
        const itemRiskCls = risk === "HIGH" ? "high" : risk === "MEDIUM" ? "medium" : "";
        const vName = (ev.vehicle_type || "car").replace("_", " ");
        return `
          <div class="recent-pass-item ${itemRiskCls}">
            <div class="rp-top">
              <span style="text-transform:capitalize;">${escapeHtml(vName)} · <span class="mono">${Number(ev.speed_kmph || 0).toFixed(1)} km/h</span></span>
              <span class="beacon-badge ${badge.cls}">${escapeHtml(badge.text)}</span>
            </div>
            <div class="rp-bot">
              <span>${escapeHtml(ev.location_name || "Corridor")}</span>
              <span class="mono">${escapeHtml(ev.timestamp || "--:--:--")} · ${escapeHtml(risk)}</span>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // 2. Full Incident Log Table (Tab 3)
  const tbody = document.getElementById("eventsTableBody");
  if (!events || events.length === 0) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="9">No passes analyzed yet. Upload audio in Command Center or click Simulate Pass.</td></tr>`;
    return;
  }

  tbody.innerHTML = events
    .map((ev) => {
      const risk = (ev.risk_level || "NORMAL").toUpperCase();
      const badge = getBeaconBadge(ev);
      const vName = (ev.vehicle_type || "car").replace("_", " ");
      const confPct = ev.confidence != null ? `${Math.round(Number(ev.confidence) * 100)}%` : "--";
      const spdStr = `${Number(ev.speed_kmph || 0).toFixed(1)} / ${Number(ev.speed_limit_kmph || 40).toFixed(1)} km/h`;
      const coords = Array.isArray(ev.sensor_coords) && ev.sensor_coords.length === 2
        ? `${Number(ev.sensor_coords[0]).toFixed(5)}, ${Number(ev.sensor_coords[1]).toFixed(5)}`
        : `${activeSensorCoords[0].toFixed(5)}, ${activeSensorCoords[1].toFixed(5)}`;
      const riskColorCls = risk === "HIGH" ? "red" : risk === "MEDIUM" ? "amber" : "emerald";

      return `
        <tr>
          <td class="mono">${escapeHtml(ev.timestamp || "--:--:--")}</td>
          <td>${escapeHtml(ev.location_name || "Corridor")}</td>
          <td class="mono">${escapeHtml(coords)}</td>
          <td style="text-transform:capitalize;">${escapeHtml(vName)}</td>
          <td class="mono">${escapeHtml(confPct)}</td>
          <td class="mono">${escapeHtml(spdStr)}</td>
          <td class="mono ${riskColorCls}" style="font-weight:700;">${escapeHtml(risk)}</td>
          <td class="mono">${escapeHtml(ev.eta_seconds != null ? ev.eta_seconds + " s" : "--")}</td>
          <td><span class="beacon-badge ${badge.cls}">${escapeHtml(badge.text)}</span></td>
        </tr>
      `;
    })
    .join("");
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ==================== API ACTION HANDLERS ====================
function handleFilePicked(input, labelId) {
  const label = document.getElementById(labelId);
  if (input.files && input.files[0]) {
    label.textContent = input.files[0].name;
  }
}

// Primary Dual-Mic Corridor Analysis (POST /analyze-corridor)
async function analyzeAudioPair() {
  const f1 = document.getElementById("mic1File").files[0];
  const f2 = document.getElementById("mic2File").files[0];
  const statusEl = document.getElementById("analysisStatusMsg");
  const btn = document.getElementById("analyzeDualBtn");

  if (!f1 || !f2) {
    if (f1 && !f2) {
      statusEl.textContent = "Only Mic 1 selected — select Mic 2 or use Single-Mic Classify.";
    } else {
      alert("Please select both Mic 1 and Mic 2 audio files (or click 'Simulate Pass').");
    }
    return;
  }

  const formData = new FormData();
  formData.append("mic1", f1);
  formData.append("mic2", f2);
  formData.append("location_name", activeLocationName);
  formData.append("sensor_lat", activeSensorCoords[0].toString());
  formData.append("sensor_lon", activeSensorCoords[1].toString());
  formData.append("bearing_deg", document.getElementById("bearingInput").value);
  formData.append("distance_m", micSpacingM.toString());
  formData.append("speed_limit_kmph", document.getElementById("speedLimitInput").value);
  formData.append("beacon_distance_m", beaconDistanceM.toString());

  btn.disabled = true;
  statusEl.textContent = "Analyzing dual-mic corridor...";
  try {
    const res = await fetch(`${API_BASE}/analyze-corridor`, { method: "POST", body: formData });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    const data = await res.json();
    updateDashboardUI(data, false);
    await fetchEvents();
    if (!localEvents.length && data.logged_event) {
      localEvents.unshift(data.logged_event);
      renderEventsViews(localEvents);
    }
    statusEl.textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    statusEl.textContent = `Error: ${e.message}`;
    alert("Dual-Mic Analysis Error: " + e.message);
  } finally {
    btn.disabled = false;
  }
}

// Single-Mic Vehicle Classification (POST /predict-audio)
async function classifySingleMic() {
  const f1 = document.getElementById("mic1File").files[0];
  const statusEl = document.getElementById("analysisStatusMsg");
  if (!f1) {
    alert("Select a Mic 1 audio file first to run Single-Mic Classification (/predict-audio).");
    return;
  }
  const formData = new FormData();
  formData.append("file", f1);
  statusEl.textContent = "Classifying single mic...";
  try {
    const res = await fetch(`${API_BASE}/predict-audio`, { method: "POST", body: formData });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data.classification) {
      updateClassificationPanel(data.classification, "Single-Mic Upload (/predict-audio)");
      statusEl.textContent = `Single-Mic: ${data.classification.vehicle_type} (${data.risk_status})`;
    }
  } catch (e) {
    statusEl.textContent = `Error: ${e.message}`;
    alert("Single-Mic Classify Error: " + e.message);
  }
}

// Strict API helpers matching /estimate-speed & /analyze-pair
async function estimateSpeedOnly(mic1File, mic2File, distanceM = 2.0) {
  const formData = new FormData();
  formData.append("mic1", mic1File);
  formData.append("mic2", mic2File);
  formData.append("distance_m", distanceM.toString());
  const res = await fetch(`${API_BASE}/estimate-speed`, { method: "POST", body: formData });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function analyzePairOnly(mic1File, mic2File, limitKmph = 40.0) {
  const formData = new FormData();
  formData.append("mic1", mic1File);
  formData.append("mic2", mic2File);
  formData.append("distance_m", micSpacingM.toString());
  formData.append("speed_limit_kmph", limitKmph.toString());
  formData.append("beacon_distance_m", beaconDistanceM.toString());
  const res = await fetch(`${API_BASE}/analyze-pair`, { method: "POST", body: formData });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Simulated Pass-By Demo
function runSimulatedDemo() {
  const limit = parseFloat(document.getElementById("speedLimitInput").value) || 40;
  const scenarios = [
    {
      type: "heavy_vehicle",
      conf: 0.87,
      probs: { heavy_vehicle: 0.87, car: 0.095, motorcycle: 0.035 },
      speed: 78.4,
      dt: 0.092,
      mult: 1.4,
      snr: 4.9,
      corr: 0.892
    },
    {
      type: "car",
      conf: 0.93,
      probs: { car: 0.93, heavy_vehicle: 0.05, motorcycle: 0.02 },
      speed: 34.5,
      dt: 0.209,
      mult: 1.15,
      snr: 5.4,
      corr: 0.921
    },
    {
      type: "car",
      conf: 0.89,
      probs: { car: 0.89, heavy_vehicle: 0.08, motorcycle: 0.03 },
      speed: 62.8,
      dt: 0.115,
      mult: 1.15,
      snr: 4.4,
      corr: 0.854
    },
    {
      type: "motorcycle",
      conf: 0.82,
      probs: { motorcycle: 0.82, car: 0.14, heavy_vehicle: 0.04 },
      speed: 81.0,
      dt: 0.089,
      mult: 1.0,
      snr: 3.9,
      corr: 0.785
    }
  ];

  const pick = scenarios[Math.floor(Math.random() * scenarios.length)];
  const isOver = pick.speed > limit;
  const rawExcess = pick.speed - limit;
  const effExcess = rawExcess * pick.mult;
  const eta = Number((beaconDistanceM / (pick.speed / 3.6)).toFixed(1));
  const shift = Math.max(1, Math.round(pick.dt * 20));
  const baseCurve = [0.08, 0.1, 0.14, 0.26, 0.54, 0.88, 0.96, 0.72, 0.41, 0.22, 0.14, 0.1, 0.09, 0.08, 0.08, 0.08];
  const m2Curve = Array(shift).fill(0.08).concat(baseCurve).slice(0, baseCurve.length);

  let riskLevel = "NORMAL";
  if (rawExcess > 0) {
    if (effExcess <= 12) riskLevel = "LOW";
    else if (effExcess <= 25) riskLevel = "MEDIUM";
    else riskLevel = "HIGH";
  }

  document.getElementById("analysisStatusMsg").textContent = `Simulated ${pick.type.replace("_", " ")} pass`;

  updateDashboardUI(
    {
      classification: {
        vehicle_type: pick.type,
        confidence: pick.conf,
        probabilities: pick.probs,
        spectrogram_preview: null
      },
      speed_estimation: {
        speed_kmph: pick.speed,
        time_difference_seconds: pick.dt,
        reliability_status: "RELIABLE",
        energy_quality_ratio: pick.snr,
        correlation_confidence: pick.corr,
        envelopes_preview: { mic1: baseCurve, mic2: m2Curve, time_step_sec: 0.05 }
      },
      risk_assessment: {
        vehicle_mass_multiplier: pick.mult,
        effective_risk_excess_kmph: effExcess,
        risk_level: riskLevel,
        village_beacon: {
          triggered: isOver,
          eta_seconds: eta,
          alert_message: isOver
            ? `WARNING: Overspeeding ${pick.type.replace("_", " ")} approaching crossing in ${eta}s (${Math.round(pick.speed)} km/h)`
            : "CLEAR: Traffic within safe speed threshold"
        }
      }
    },
    true
  );
}

// ==================== HONEST STRESS-TEST LAB (POST /stress-test) ====================
function updateNoiseLabel(val) {
  const num = parseFloat(val);
  const tag = num > 0.12 ? " (Heavy Storm)" : num >= 0.07 ? " (Moderate Rain)" : " (Normal/Rain)";
  document.getElementById("noiseValLabel").textContent = `${num.toFixed(2)}${tag}`;
}

async function runStressTest() {
  const f = document.getElementById("stressFile").files[0];
  const noise = parseFloat(document.getElementById("noiseSlider").value);
  const badge = document.getElementById("stressStatusBadge");
  const flagsBox = document.getElementById("stressFlagsBox");
  const btn = document.getElementById("runStressBtn");

  if (!f) {
    const degraded = noise > 0.12;
    const est = degraded ? 51.2 : (75.0 - noise * 24).toFixed(1);
    const err = Math.abs(75.0 - Number(est)).toFixed(1);
    const pct = ((Number(err) / 75.0) * 100).toFixed(1);

    document.getElementById("srTruth").textContent = "75.0 km/h";
    document.getElementById("srEstimated").textContent = `${est} km/h`;
    document.getElementById("srClassInfo").textContent = "Preview Benchmark";
    const errEl = document.getElementById("srError");
    errEl.textContent = `±${err} km/h`;
    errEl.className = `mono ${degraded ? "red" : "emerald"}`;
    document.getElementById("srPctError").textContent = `${pct}% error`;

    badge.textContent = degraded ? "DEGRADED" : "PREVIEW";
    flagsBox.innerHTML = degraded
      ? `<span class="flag-warn">▲ LOW_SNR_NOISE_FLOOR (Heavy rain/wind masking · ${pct}% error)</span>`
      : `<span class="flag-ok">● RELIABLE · ${pct}% error (Upload audio for live /stress-test)</span>`;
    return;
  }

  const formData = new FormData();
  formData.append("file", f);
  formData.append("simulated_speed_kmph", "75.0");
  formData.append("distance_m", micSpacingM.toString());
  formData.append("noise_level", noise.toString());

  btn.disabled = true;
  badge.textContent = "RUNNING...";
  try {
    const res = await fetch(`${API_BASE}/stress-test`, { method: "POST", body: formData });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${res.status}`);
    }
    const d = await res.json();
    const isReliable = d.reliability_status === "RELIABLE";

    document.getElementById("srTruth").textContent = `${d.ground_truth_speed_kmph} km/h`;
    document.getElementById("srEstimated").textContent = `${d.estimated_speed_kmph} km/h`;
    const clsName = d.classification?.vehicle_type ? d.classification.vehicle_type.replace("_", " ") : "Audio sample";
    const clsConf = d.classification?.confidence != null ? `${Math.round(d.classification.confidence * 100)}%` : "";
    document.getElementById("srClassInfo").textContent = `${clsName} ${clsConf}`.trim();

    const errEl = document.getElementById("srError");
    errEl.textContent = `±${d.absolute_error_kmph} km/h`;
    errEl.className = `mono ${isReliable ? "emerald" : "red"}`;
    document.getElementById("srPctError").textContent = `${d.percentage_error}% error (σ=${d.injected_noise_std})`;

    if (d.classification?.spectrogram_preview) {
      renderSpectrogramPreview(d.classification.spectrogram_preview, `Stress-Test Upload (σ=${d.injected_noise_std})`);
    }

    badge.textContent = d.reliability_status;
    if (Array.isArray(d.failure_flags) && d.failure_flags.length > 0) {
      flagsBox.innerHTML = `<span class="flag-warn">▲ ${escapeHtml(d.failure_flags.join(" · "))}</span>`;
    } else {
      flagsBox.innerHTML = `<span class="flag-ok">● RELIABLE · ${d.percentage_error}% error (std ${d.injected_noise_std})</span>`;
    }
  } catch (e) {
    badge.textContent = "ERROR";
    flagsBox.innerHTML = `<span class="flag-warn">▲ ${escapeHtml(e.message)}</span>`;
  } finally {
    btn.disabled = false;
  }
}

// ==================== INITIALIZATION ====================
document.addEventListener("DOMContentLoaded", () => {
  initApiBase();
  initCharts();
  applyTheme(getStoredThemeChoice());
  updateCorridorGraphics(false);
  renderSpectrogramPreview(null);
  checkApiHealth(true);

  setInterval(() => {
    checkApiHealth(apiConnected);
  }, 15000);
});
