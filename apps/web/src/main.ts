// SPDX-License-Identifier: Apache-2.0
// MicroPixel Web Simulator main entrypoint (frameworkless TypeScript + DOM).

import {
  DEFAULT_BOARD_ID,
  KeyCode,
  KeyPhase,
  SensorKind,
  SysUiActivePage,
  TouchPhase,
  findPackageCoverAsset,
  getBoardProfile,
  listBoardProfiles,
  loadAppBuffer,
  type AbiTraceEntry,
  type AppDiagnostic,
  type BoardProfile,
  type HostSnapshot,
  type LoadedAppPackage,
  type LogEntry,
} from "@micropixel/sim-core";
import { CanvasPresenter } from "./shell/canvas-presenter.js";
import { HostRouter } from "./shell/host-router.js";
import {
  ORIENTATION_PRESETS,
  accelToEuler,
  applyStageDrag,
  eulerToMatrix,
  matrixToAccel,
  matrixToCssTransform,
  matrixToEuler,
  parseImuTrajectory,
  relativeGyro,
  type ImuSample,
  type Mat3,
} from "./shell/imu-trajectory.js";
import {
  DEFAULT_SYSTEM_SETTINGS,
  clearInstalledApps,
  clearKvSnapshot,
  clearSystemSettings,
  deleteInstalledApp,
  listInstalledApps,
  loadSystemSettings,
  saveInstalledApp,
  saveSystemSettings,
  type PersistedSystemSettings,
  type StoredInstalledApp,
} from "./shell/storage-idb.js";
import { SysUiController, type SysUiCatalogApp } from "./shell/sysui-controller.js";
import "./ui/styles.css";

interface SkinConfig {
  boardId: string;
  name: string;
  image: string;
  imageWidth: number;
  imageHeight: number;
  screenRect: [number, number, number, number];
  screenRadiusPx: number;
  hotspots: Array<{
    id: string;
    kind: string;
    label: string;
    rect: [number, number, number, number];
    longPressMs?: number;
  }>;
}

interface BuiltinAppCatalogItem {
  id: string;
  appId?: string;
  title: string;
  version?: string;
  packageUrl: string;
  coverUrl?: string;
  sizeBytes?: number;
}

interface AppCatalogEntry {
  id: string;
  appId: string;
  title: string;
  version: string;
  sizeBytes: number;
  externalStorage: boolean;
  packageUrl?: string;
  coverUrl?: string;
  storedApp?: StoredInstalledApp;
}

const APP_BADGE_META: Record<string, { icon: string; tag: string; accent: string }> = {
  blocks: { icon: "▦", tag: "Game", accent: "#f59e0b" },
  snake: { icon: "◈", tag: "Game", accent: "#84cc16" },
  "jump-jump": { icon: "▲", tag: "Game", accent: "#06b6d4" },
  "maze-evil": { icon: "⬡", tag: "3D", accent: "#ef4444" },
  "tomb-explorer": { icon: "❖", tag: "3D", accent: "#a855f7" },
  "gravity-balls": { icon: "◉", tag: "IMU", accent: "#3b82f6" },
  tilt: { icon: "◎", tag: "IMU", accent: "#14b8a6" },
  "sdk-demo": { icon: "✦", tag: "Demo", accent: "#6366f1" },
  "chinese-demo": { icon: "文", tag: "i18n", accent: "#ec4899" },
  "font-benchmark": { icon: "Aa", tag: "Bench", accent: "#f97316" },
  "polygon-benchmark": { icon: "△", tag: "Bench", accent: "#10b981" },
};

const params = new URLSearchParams(location.search);
const isEmbed = params.get("embed") === "1";
if (isEmbed) document.body.classList.add("embed-mode");

let currentBoard: BoardProfile = getBoardProfile(params.get("board") ?? DEFAULT_BOARD_ID);
let currentPkg: LoadedAppPackage | null = null;
let currentCatalogId: string | null = null;
let builtinCatalogItems: BuiltinAppCatalogItem[] = [];
let installedUserApps: StoredInstalledApp[] = [];
let hiddenBuiltinAppIds = new Set<string>();
let catalogItems: AppCatalogEntry[] = [];
let settingsLoaded = false;
let saveSettingsTimer = 0;
let screenOn = true;
let brightness = DEFAULT_SYSTEM_SETTINGS.brightness;
let volumePercent = DEFAULT_SYSTEM_SETTINGS.volumePercent;
let mutedState = DEFAULT_SYSTEM_SETTINGS.muted;
let batteryPercent = 85;
let batteryCharging = true;
let wifiEnabled = DEFAULT_SYSTEM_SETTINGS.wifiEnabled;
let autoSleepEnabled = DEFAULT_SYSTEM_SETTINGS.autoSleepEnabled;
let autoSleepMinutes = DEFAULT_SYSTEM_SETTINGS.autoSleepMinutes;
let lastUserActivityMs = performance.now();
let sleepingSuspendedGuest = false;
let rebooting = false;
let perfOverlayEnabled = DEFAULT_SYSTEM_SETTINGS.perfOverlayEnabled;
let sysuiThemeMode = DEFAULT_SYSTEM_SETTINGS.themeMode;
let defaultCjkFontBytes: Uint8Array | null = null;
let customFontUploaded = false;
let suspended = false;
let runningCatalogIndex = -1;
let savedGuestFrameForStatus: ImageData | null = null;
let savedSuspendedGuestFrame: ImageData | null = null;
let devtoolsCollapsed = true;
let activeTab: "console" | "trace" | "graphics" | "quotas" = "console";
let logFilterSource: "all" | "host" | "app" = "all";
const logs: LogEntry[] = [];
const traces: AbiTraceEntry[] = [];
let latestSnapshot: HostSnapshot | null = null;
let latestGpio: Array<{ lineNumber: number; mode: number; value: number; pwmDuty: number }> = [];

const root = document.getElementById("app")!;
root.innerHTML = `
  <header class="toolbar">
    <span class="brand">MicroPixel Sim</span>
    <select id="board-select" title="Board Profile"></select>
    <select id="app-select" title="Built-in Apps"><option value="">-- Built-in Apps --</option></select>
    <label class="btn" title="Open .wasm or .mpxsim">
      Open App
      <input id="file-app" type="file" accept=".wasm,.mpxsim,.zip" hidden />
    </label>
    <label class="btn" title="Load optional CJK .ttf/.cbin font pack">
      CJK Font
      <input id="file-font" type="file" accept=".ttf,.cbin" hidden />
    </label>
    <select id="locale-select" title="System Locale">
      <option value="en">en</option>
      <option value="zh-CN">zh-CN</option>
      <option value="zh-TW">zh-TW</option>
      <option value="ja-JP">ja-JP</option>
      <option value="ko-KR">ko-KR</option>
    </select>
    <button id="btn-home" title="Return to App Hall (suspends running app on D1001)">Home</button>
    <button id="btn-control" title="Toggle D1001 Control Center (or swipe down from top edge)" hidden>Control</button>
    <button id="btn-suspend">Suspend</button>
    <button id="btn-reset">Reset</button>
    <button id="btn-screenshot">PNG</button>
    <button id="btn-record">Rec 60fps</button>
    <button id="btn-mute">Mute</button>
    <button id="btn-peripherals" class="active">Peripherals</button>
    <span id="mode-badge" class="badge">init</span>
    <span id="status-badge" class="badge">idle</span>
  </header>
  <main class="workspace">
    <section id="stage" class="stage">
      <div id="device-shell" class="device-shell"></div>
    </section>
    <aside id="side-panel" class="side-panel"></aside>
  </main>
  <section id="devtools" class="devtools collapsed">
    <div class="devtools-header">
      <button id="btn-devtools-toggle" class="btn-sm">▲ DevTools</button>
      <button class="tab active" data-tab="console">Console</button>
      <button class="tab" data-tab="trace">ABI Trace</button>
      <button class="tab" data-tab="graphics">Graphics & Perf</button>
      <button class="tab" data-tab="quotas">Quotas & Diag</button>
      <span id="fps-pill" class="badge" style="margin-left:auto;">0 FPS</span>
    </div>
    <div id="devtools-body" class="devtools-body"></div>
  </section>
`;

const boardSelect = document.getElementById("board-select") as HTMLSelectElement;
const appSelect = document.getElementById("app-select") as HTMLSelectElement;
const fileApp = document.getElementById("file-app") as HTMLInputElement;
const fileFont = document.getElementById("file-font") as HTMLInputElement;
const localeSelect = document.getElementById("locale-select") as HTMLSelectElement;
const btnHome = document.getElementById("btn-home") as HTMLButtonElement;
const btnControl = document.getElementById("btn-control") as HTMLButtonElement;
const btnSuspend = document.getElementById("btn-suspend") as HTMLButtonElement;
const btnReset = document.getElementById("btn-reset") as HTMLButtonElement;
const btnScreenshot = document.getElementById("btn-screenshot") as HTMLButtonElement;
const btnRecord = document.getElementById("btn-record") as HTMLButtonElement;
const btnMute = document.getElementById("btn-mute") as HTMLButtonElement;
const btnPeripherals = document.getElementById("btn-peripherals") as HTMLButtonElement;
const modeBadge = document.getElementById("mode-badge") as HTMLSpanElement;
const statusBadge = document.getElementById("status-badge") as HTMLSpanElement;
const stage = document.getElementById("stage") as HTMLElement;
const deviceShell = document.getElementById("device-shell") as HTMLElement;
const sidePanel = document.getElementById("side-panel") as HTMLElement;
const devtools = document.getElementById("devtools") as HTMLElement;
const devtoolsBody = document.getElementById("devtools-body") as HTMLElement;
const btnDevtoolsToggle = document.getElementById("btn-devtools-toggle") as HTMLButtonElement;
const fpsPill = document.getElementById("fps-pill") as HTMLSpanElement;

for (const b of listBoardProfiles()) {
  if (!b.display) continue;
  const opt = document.createElement("option");
  opt.value = b.id;
  opt.textContent = `${b.name} (${b.display.width}×${b.display.height})`;
  if (b.id === currentBoard.id) opt.selected = true;
  boardSelect.appendChild(opt);
}

const mainCanvas = document.createElement("canvas");
const overlayCanvas = document.createElement("canvas");
overlayCanvas.className = "overlay-canvas";
const dimLayer = document.createElement("div");
dimLayer.className = "dim-layer";
const launcherEl = document.createElement("div");
launcherEl.className = "app-launcher";
if (currentBoard.id === "reterminal-d1001") {
  launcherEl.classList.add("hidden");
}
for (const evName of ["pointerdown", "pointermove", "pointerup", "pointercancel"] as const) {
  launcherEl.addEventListener(evName, (ev) => ev.stopPropagation());
}
const presenter = new CanvasPresenter(mainCanvas, overlayCanvas, dimLayer);

function collectSystemSettings(): PersistedSystemSettings {
  return {
    locale: localeSelect.value || DEFAULT_SYSTEM_SETTINGS.locale,
    themeMode: sysuiThemeMode,
    brightness,
    volumePercent,
    muted: mutedState,
    wifiEnabled,
    autoSleepEnabled,
    autoSleepMinutes,
    perfOverlayEnabled,
    hiddenBuiltinAppIds: Array.from(hiddenBuiltinAppIds),
  };
}

function persistSystemSettings(immediate = false): void {
  if (!settingsLoaded) return;
  if (immediate) {
    clearTimeout(saveSettingsTimer);
    saveSettingsTimer = 0;
    void saveSystemSettings(collectSystemSettings());
    return;
  }
  if (saveSettingsTimer !== 0) clearTimeout(saveSettingsTimer);
  saveSettingsTimer = window.setTimeout(() => {
    saveSettingsTimer = 0;
    void saveSystemSettings(collectSystemSettings());
  }, 120);
}

function rebuildCatalogItems(): void {
  const builtins: AppCatalogEntry[] = builtinCatalogItems
    .filter((item) => !hiddenBuiltinAppIds.has(item.id))
    .map((item) => ({
      id: item.id,
      appId: item.appId ?? `micropixel.${item.id}`,
      title: item.title,
      version: item.version ?? "0.1.0",
      sizeBytes: item.sizeBytes ?? 256 * 1024,
      externalStorage: false,
      packageUrl: item.packageUrl,
      coverUrl: item.coverUrl,
    }));
  const userApps: AppCatalogEntry[] = installedUserApps.map((app) => ({
    id: app.id,
    appId: app.appId,
    title: app.title,
    version: app.version,
    sizeBytes: app.sizeBytes,
    externalStorage: true,
    storedApp: app,
  }));
  catalogItems = [...builtins, ...userApps];
  if (currentCatalogId) {
    runningCatalogIndex = catalogItems.findIndex((a) => a.id === currentCatalogId);
  } else {
    runningCatalogIndex = -1;
  }
}

function renderAppSelect(): void {
  const prevValue = currentCatalogId ?? appSelect.value;
  appSelect.innerHTML = `<option value="">-- Apps (${catalogItems.length}) --</option>`;
  const userEntries = catalogItems.filter((a) => a.externalStorage);
  const builtinEntries = catalogItems.filter((a) => !a.externalStorage);

  const appendGroup = (label: string, entries: AppCatalogEntry[]) => {
    if (entries.length === 0) return;
    const grp = document.createElement("optgroup");
    grp.label = label;
    for (const item of entries) {
      const opt = document.createElement("option");
      opt.value = item.id;
      opt.textContent = item.title;
      grp.appendChild(opt);
    }
    appSelect.appendChild(grp);
  };

  if (userEntries.length > 0) {
    appendGroup(`Installed Apps (${userEntries.length})`, userEntries);
    appendGroup(`Built-in Apps (${builtinEntries.length})`, builtinEntries);
  } else {
    for (const item of builtinEntries) {
      const opt = document.createElement("option");
      opt.value = item.id;
      opt.textContent = item.title;
      appSelect.appendChild(opt);
    }
  }

  if (prevValue && catalogItems.some((a) => a.id === prevValue)) {
    appSelect.value = prevValue;
  } else {
    appSelect.value = "";
  }
}

function syncUrlParams(): void {
  if (location.protocol === "file:") return;
  const next = new URLSearchParams(location.search);
  next.set("board", currentBoard.id);
  const activeEntry = currentCatalogId ? catalogItems.find((a) => a.id === currentCatalogId) : undefined;
  if (activeEntry && !activeEntry.externalStorage) {
    next.set("app", activeEntry.id);
  } else {
    next.delete("app");
  }
  const qs = next.toString();
  const targetUrl = `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`;
  history.replaceState(null, "", targetUrl);
}

function setLauncherVisible(visible: boolean): void {
  // On D1001 with real LVGL 9.6 SysUI active, the native LVGL App Hall owns the screen instead of HTML overlay.
  if (sysui.isActive()) {
    launcherEl.classList.add("hidden");
    return;
  }
  launcherEl.classList.toggle("hidden", !visible);
}

function renderLauncher(): void {
  const disp = currentBoard.display;
  const isCircle = disp?.shape === "circle";
  const isCompact = disp ? disp.width <= 360 || disp.height <= 360 : false;
  launcherEl.classList.toggle("circle-layout", Boolean(isCircle));
  launcherEl.classList.toggle("compact-layout", isCompact);

  launcherEl.innerHTML = `
    <div class="launcher-header">
      <div class="launcher-title">MicroPixel</div>
      <div class="launcher-sub">${escapeHtml(currentBoard.name)} · ${disp ? `${disp.width}×${disp.height}` : "Headless"}</div>
    </div>
    <div class="launcher-grid">
      ${catalogItems
        .map((item) => {
          const meta = APP_BADGE_META[item.id] ?? {
            icon: item.title.trim().charAt(0).toUpperCase() || "◆",
            tag: item.externalStorage ? "User" : "App",
            accent: item.externalStorage ? "#0ea5e9" : "#0f766e",
          };
          return `
            <div class="launcher-card-wrap">
              <button class="launcher-card" data-app-id="${escapeHtml(item.id)}" type="button">
                <span class="launcher-icon" style="--card-accent:${meta.accent}">${escapeHtml(meta.icon)}</span>
                <span class="launcher-card-title">${escapeHtml(item.title)}</span>
                <span class="launcher-card-tag">${escapeHtml(meta.tag)}</span>
              </button>
              ${
                item.externalStorage
                  ? `<button class="launcher-uninstall" data-uninstall-id="${escapeHtml(item.id)}" type="button" title="Uninstall ${escapeHtml(item.title)}">×</button>`
                  : ""
              }
            </div>
          `;
        })
        .join("")}
    </div>
    <div class="launcher-footer">Click an app to launch · Drop .wasm / .mpxsim to install</div>
  `;

  launcherEl.querySelectorAll<HTMLButtonElement>("[data-app-id]").forEach((btn) => {
    btn.onclick = () => {
      const item = catalogItems.find((a) => a.id === btn.dataset.appId);
      if (item) void launchCatalogItem(item);
    };
  });
  launcherEl.querySelectorAll<HTMLButtonElement>("[data-uninstall-id]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const idx = catalogItems.findIndex((a) => a.id === btn.dataset.uninstallId);
      if (idx >= 0) void uninstallCatalogApp(idx, true);
    };
  });
}

let currentSkin: SkinConfig | null = null;
let currentViewportEl: HTMLElement | null = null;
let devtoolsRenderTimer = 0;
let devtoolsRenderPending = false;
let layoutRaf = 0;

function scheduleDevtoolsRender(): void {
  if (devtoolsCollapsed) return;
  devtoolsRenderPending = true;
  if (devtoolsRenderTimer !== 0) return;
  devtoolsRenderTimer = window.setTimeout(() => {
    devtoolsRenderTimer = 0;
    if (devtoolsRenderPending && !devtoolsCollapsed) {
      devtoolsRenderPending = false;
      renderDevtools();
    }
  }, 100);
}

function scheduleLayoutBoardShell(): void {
  if (layoutRaf !== 0) return;
  layoutRaf = requestAnimationFrame(() => {
    layoutRaf = 0;
    layoutBoardShell();
  });
}

function layoutBoardShell(): void {
  const disp = currentBoard.display;
  if (!disp) return;
  const availW = Math.max(180, stage.clientWidth - 44);
  const availH = Math.max(180, stage.clientHeight - 44);

  if (currentSkin && currentViewportEl) {
    const scale = Math.min(availW / currentSkin.imageWidth, availH / currentSkin.imageHeight, 1);
    deviceShell.style.width = `${Math.round(currentSkin.imageWidth * scale)}px`;
    deviceShell.style.height = `${Math.round(currentSkin.imageHeight * scale)}px`;
    currentViewportEl.style.borderRadius = `${Math.round(currentSkin.screenRadiusPx * scale)}px`;
    return;
  }
  if (currentViewportEl) {
    const scale = Math.min((availW - 44) / disp.width, (availH - 80) / disp.height, 1.5);
    currentViewportEl.style.width = `${Math.round(disp.width * scale)}px`;
    currentViewportEl.style.height = `${Math.round(disp.height * scale)}px`;
    currentViewportEl.style.borderRadius =
      disp.shape === "circle" ? "50%" : `${Math.round(disp.cornerRadiusPx * scale)}px`;
  }
}

const router = new HostRouter(currentBoard, presenter, {
  onModeDetected(mode) {
    modeBadge.textContent = mode === "sab" ? "SAB + Atomics" : mode === "jspi" ? "JSPI Fallback" : "Unsupported";
    modeBadge.className = `badge ${mode === "sab" ? "ok" : mode === "jspi" ? "warn" : "err"}`;
  },
  onSnapshot(snap, gpio) {
    latestSnapshot = snap;
    latestGpio = gpio;
    statusBadge.textContent = snap.lifecycle;
    statusBadge.className = `badge ${snap.lifecycle === "running" ? "ok" : snap.lifecycle === "failed" ? "err" : ""}`;
    fpsPill.textContent = `${snap.graphics.fps} FPS · ${snap.graphics.frameCount}f`;
    const frameUs = snap.graphics.lastFrameUs;
    const linearMemKib = Math.round(snap.quotas.linearMemoryBytes / 1024);
    const guestCore =
      snap.graphics.fps > 0 || frameUs > 0 ? Math.min(99, Math.max(1, Math.round((frameUs * 100) / 16667))) : 0;
    const sysCore = snap.graphics.fps > 0 ? Math.min(45, 4 + Math.floor(guestCore / 5)) : 2;
    const cpuTotal = Math.floor((sysCore + guestCore) / 2);
    sysui.setPerfMetrics(snap.graphics.fps, frameUs, linearMemKib, snap.graphics.frameCount);
    presenter.setPerfHud({
      visible: perfOverlayEnabled && (!sysui.isActive() || !sysui.isShowingUi()),
      fps: snap.graphics.fps,
      frameUs,
      cpuTotal,
      cpuCore0: sysCore,
      cpuCore1: guestCore,
      themeMode: sysuiThemeMode,
    });
    if (!devtoolsCollapsed && (activeTab === "graphics" || activeTab === "quotas")) {
      scheduleDevtoolsRender();
    }
  },
  onLog(entry) {
    logs.push(entry);
    if (logs.length > 1500) logs.shift();
    if (!devtoolsCollapsed && activeTab === "console") scheduleDevtoolsRender();
  },
  onTrace(entries) {
    traces.push(...entries);
    if (traces.length > 600) traces.splice(0, traces.length - 600);
    if (!devtoolsCollapsed && activeTab === "trace") scheduleDevtoolsRender();
  },
  onHaptics(strengthPerMille, durationMs) {
    const px = Math.max(1, (strengthPerMille / 1000) * 4);
    deviceShell.style.setProperty("--amp", `${px.toFixed(1)}px`);
    deviceShell.classList.add("shaking");
    if (navigator.vibrate) navigator.vibrate(durationMs);
    window.setTimeout(() => deviceShell.classList.remove("shaking"), durationMs);
  },
  onExit(exitCode, diagnostic: AppDiagnostic | null) {
    if (runningCatalogIndex >= 0) {
      sysui.restoreDefaultCover(runningCatalogIndex);
      sysui.setRunningApp(-1);
    }
    runningCatalogIndex = -1;
    currentCatalogId = null;
    suspended = false;
    btnSuspend.textContent = "Suspend";
    btnSuspend.classList.remove("active");
    if (diagnostic) {
      statusBadge.textContent = `err: ${diagnostic.code}`;
      statusBadge.className = "badge err";
    } else {
      statusBadge.textContent = `exit ${exitCode}`;
      statusBadge.className = "badge";
    }
    scheduleDevtoolsRender();
  },
});

const sysui = new SysUiController(presenter, {
  onLaunchApp(appIndex) {
    if (appIndex < 0 || appIndex >= catalogItems.length) return;
    if (appIndex === runningCatalogIndex && router.hasActiveWorker() && currentPkg) {
      // Instant resume of suspended Guest Worker with zero state or monotonic-clock loss!
      if (savedSuspendedGuestFrame) {
        presenter.putFullImageData(savedSuspendedGuestFrame);
        savedSuspendedGuestFrame = null;
      }
      router.setPresenterPaused(false);
      router.sendCmd({ type: "resume" });
      suspended = false;
      btnSuspend.textContent = "Suspend";
      btnSuspend.classList.remove("active");
      statusBadge.textContent = "running";
      statusBadge.className = "badge ok";
      btnControl.classList.remove("active");
      presenter.setPerfHud({ visible: perfOverlayEnabled });
      syncUrlParams();
      return;
    }
    if (runningCatalogIndex >= 0 && runningCatalogIndex !== appIndex) {
      sysui.restoreDefaultCover(runningCatalogIndex);
    }
    savedSuspendedGuestFrame = null;
    savedGuestFrameForStatus = null;
    void launchCatalogItem(catalogItems[appIndex]);
  },
  onStopApp(appIndex) {
    if (appIndex === runningCatalogIndex) {
      router.terminate();
      router.setPresenterPaused(false);
      savedSuspendedGuestFrame = null;
      savedGuestFrameForStatus = null;
      sysui.restoreDefaultCover(appIndex);
      sysui.setRunningApp(-1);
      runningCatalogIndex = -1;
      currentPkg = null;
      currentCatalogId = null;
      suspended = false;
      btnSuspend.textContent = "Suspend";
      btnSuspend.classList.remove("active");
      appSelect.value = "";
      statusBadge.textContent = "hall";
      statusBadge.className = "badge";
      fpsPill.textContent = "0 FPS";
      syncUrlParams();
    }
  },
  onSuspendToHall() {
    suspendCurrentAppToHall();
  },
  onOpenStatusLayer(overForeground) {
    btnControl.classList.add("active");
    presenter.setPerfHud({ visible: false });
    if (overForeground) {
      savedGuestFrameForStatus = presenter.captureFullImageData();
      router.setPresenterPaused(true);
      if (router.hasActiveWorker() && !suspended) {
        router.sendCmd({ type: "suspend" });
      }
    }
  },
  onCloseStatusLayer(returnToForeground) {
    btnControl.classList.remove("active");
    if (returnToForeground) {
      if (savedGuestFrameForStatus) {
        presenter.putFullImageData(savedGuestFrameForStatus);
        savedGuestFrameForStatus = null;
      }
      router.setPresenterPaused(false);
      if (router.hasActiveWorker() && !suspended) {
        router.sendCmd({ type: "resume" });
      }
      presenter.setPerfHud({ visible: perfOverlayEnabled });
    }
  },
  onSetBrightness(percent) {
    brightness = percent;
    presenter.setBrightness(brightness, screenOn);
    const rng = sidePanel.querySelector("#rng-bright") as HTMLInputElement | null;
    const val = sidePanel.querySelector("#val-bright") as HTMLElement | null;
    if (rng) rng.value = String(percent);
    if (val) val.textContent = `${percent}%`;
    persistSystemSettings();
  },
  onSetVolume(percent) {
    volumePercent = percent;
    router.setVolume(percent, mutedState);
    const rng = sidePanel.querySelector("#rng-vol") as HTMLInputElement | null;
    const val = sidePanel.querySelector("#val-vol") as HTMLElement | null;
    if (rng) rng.value = String(percent);
    if (val) val.textContent = `${percent}%`;
    persistSystemSettings();
  },
  onSetLocale(tag) {
    localeSelect.value = tag;
    router.setLocale(tag);
    persistSystemSettings(true);
  },
  onSetTheme(themeMode) {
    sysuiThemeMode = themeMode;
    presenter.setPerfHud({ themeMode });
    persistSystemSettings(true);
  },
  onSetPerfOverlay(enabled) {
    perfOverlayEnabled = enabled;
    presenter.setPerfHud({
      visible: enabled && (!sysui.isActive() || !sysui.isShowingUi()),
      themeMode: sysuiThemeMode,
    });
    persistSystemSettings(true);
  },
  onSetWifi(enabled) {
    wifiEnabled = enabled;
    const chk = sidePanel.querySelector("#pwr-wifi") as HTMLInputElement | null;
    if (chk) chk.checked = enabled;
    persistSystemSettings(true);
  },
  onSetAutoSleep(enabled, timeoutMinutes) {
    autoSleepEnabled = enabled;
    if (timeoutMinutes > 0) autoSleepMinutes = timeoutMinutes;
    lastUserActivityMs = performance.now();
    const chk = sidePanel.querySelector("#pwr-autosleep") as HTMLInputElement | null;
    const sel = sidePanel.querySelector("#pwr-autosleep-min") as HTMLSelectElement | null;
    if (chk) chk.checked = enabled;
    if (sel) {
      sel.value = String(autoSleepMinutes);
      sel.disabled = !enabled;
    }
    persistSystemSettings(true);
  },
  onUninstallApp(appIndex) {
    void uninstallCatalogApp(appIndex, false);
  },
  onFormatExternalStorage() {
    void formatExternalStorageApps();
  },
  onPowerOff() {
    enterSleep("Power Off");
  },
});

function noteUserActivity(): void {
  lastUserActivityMs = performance.now();
}

function updatePowerStateBadge(): void {
  const pill = sidePanel.querySelector("#pwr-state-pill") as HTMLElement | null;
  if (pill) {
    pill.textContent = rebooting ? "Rebooting" : screenOn ? "Awake" : "Sleeping";
    pill.className = `badge ${rebooting ? "warn" : screenOn ? "ok" : ""}`;
  }
}

function enterSleep(reason: string): void {
  if (!screenOn || rebooting) return;
  screenOn = false;
  sleepingSuspendedGuest = false;
  if (router.hasActiveWorker() && !suspended) {
    router.sendCmd({ type: "suspend" });
    sleepingSuspendedGuest = true;
  }
  presenter.setPerfHud({ visible: false });
  presenter.setBrightness(0, false);
  dimLayer.classList.add("sleeping");
  dimLayer.innerHTML = `<span class="sleep-hint">Sleeping (${escapeHtml(reason)}) · Press green Power Key to wake</span>`;
  statusBadge.textContent = "sleep";
  statusBadge.className = "badge";
  updatePowerStateBadge();
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: "",
    message: `D1001 entered sleep (${reason}) — press the green Power Key on the bezel to wake.`,
  });
  scheduleDevtoolsRender();
}

function wakeScreen(): void {
  if (screenOn || rebooting) return;
  screenOn = true;
  noteUserActivity();
  dimLayer.classList.remove("sleeping");
  dimLayer.innerHTML = "";
  presenter.setBrightness(brightness, true);
  if (sleepingSuspendedGuest && router.hasActiveWorker() && !suspended) {
    router.sendCmd({ type: "resume" });
    sleepingSuspendedGuest = false;
    statusBadge.textContent = "running";
    statusBadge.className = "badge ok";
    presenter.setPerfHud({ visible: perfOverlayEnabled && (!sysui.isActive() || !sysui.isShowingUi()), themeMode: sysuiThemeMode });
  } else if (suspended) {
    statusBadge.textContent = "suspended";
    statusBadge.className = "badge warn";
  } else if (sysui.isActive()) {
    statusBadge.textContent = "hall";
    statusBadge.className = "badge";
  }
  updatePowerStateBadge();
}

function rebootD1001(): void {
  if (rebooting) return;
  rebooting = true;
  screenOn = false;
  sleepingSuspendedGuest = false;
  updatePowerStateBadge();
  dimLayer.classList.remove("sleeping");
  dimLayer.classList.add("rebooting");
  dimLayer.innerHTML = `<span class="sleep-hint">Rebooting Seeed reTerminal D1001…</span>`;
  presenter.setPerfHud({ visible: false });
  presenter.setBrightness(0, false);
  statusBadge.textContent = "rebooting";
  statusBadge.className = "badge warn";

  // Terminate active/suspended Guest and reset Hall cleanly
  returnHome();

  window.setTimeout(() => {
    rebooting = false;
    screenOn = true;
    noteUserActivity();
    dimLayer.classList.remove("rebooting");
    dimLayer.innerHTML = "";
    presenter.setBrightness(brightness, true);
    if (sysui.isActive()) {
      sysui.setStatusState({
        batteryPercent,
        charging: batteryCharging,
        brightnessPercent: brightness,
        volumePercent,
        wifiConnected: wifiEnabled,
      });
      sysui.setWifiEnabled(wifiEnabled, wifiEnabled);
      sysui.setAutoSleep(autoSleepEnabled, autoSleepMinutes);
      sysui.enterHall();
      statusBadge.textContent = "hall";
      statusBadge.className = "badge";
    }
    updatePowerStateBadge();
    logs.push({
      sequence: logs.length + 1,
      timestampUs: 0,
      level: 2,
      source: "host",
      appId: "",
      message: "D1001 rebooted via 1s Power Key long press.",
    });
    scheduleDevtoolsRender();
  }, 320);
}

function buildSysUiCatalogApps(): SysUiCatalogApp[] {
  return catalogItems.map((item) => {
    const meta = APP_BADGE_META[item.id] ?? {
      icon: item.title.trim().charAt(0).toUpperCase() || "◆",
      tag: item.externalStorage ? "User" : "App",
      accent: item.externalStorage ? "#0ea5e9" : "#0f766e",
    };
    return {
      id: item.id,
      appId: item.appId,
      title: item.title,
      version: item.version,
      sizeKib: Math.max(1, Math.round(item.sizeBytes / 1024)),
      externalStorage: item.externalStorage,
      packageUrl: item.packageUrl,
      coverUrl: item.coverUrl,
      coverBytes: item.storedApp?.coverBytes,
      coverMime: item.storedApp?.coverMime,
      icon: meta.icon,
      tag: meta.tag,
      accent: meta.accent,
    };
  });
}

function renderStorageCard(): void {
  const card = sidePanel.querySelector("#storage-apps-card") as HTMLElement | null;
  if (!card) return;
  const userCount = installedUserApps.length;
  const userKib = installedUserApps.reduce((acc, a) => acc + Math.max(1, Math.round(a.sizeBytes / 1024)), 0);
  const hiddenCount = hiddenBuiltinAppIds.size;

  card.innerHTML = `
    <h4>Storage &amp; Installed Apps <span id="storage-apps-badge" class="badge ${userCount > 0 ? "ok" : ""}">${userCount} user · ${userKib} KiB</span></h4>
    <div id="installed-apps-list" class="installed-apps-list">
      ${
        userCount === 0
          ? `<div class="storage-empty">Drop or open any <code>.mpxsim</code> / <code>.wasm</code> file to install it persistently into App Hall.</div>`
          : installedUserApps
              .map(
                (app) => `
          <div class="installed-app-row" data-user-app-id="${escapeHtml(app.id)}">
            <div class="installed-app-meta">
              <div class="installed-app-title">${escapeHtml(app.title)}</div>
              <div class="installed-app-sub">${escapeHtml(app.appId)} · v${escapeHtml(app.version)} · ${Math.max(1, Math.round(app.sizeBytes / 1024))} KiB</div>
            </div>
            <button class="btn-sm" data-launch-user-app="${escapeHtml(app.id)}" type="button" title="Launch ${escapeHtml(app.title)}">Run</button>
            <button class="btn-sm danger" data-remove-user-app="${escapeHtml(app.id)}" type="button" title="Uninstall ${escapeHtml(app.title)}">×</button>
          </div>
        `,
              )
              .join("")
      }
    </div>
    <div class="row" style="margin-top:6px;margin-bottom:0;gap:6px;">
      ${
        hiddenCount > 0
          ? `<button id="btn-restore-builtins" class="btn-sm" style="flex:1;" type="button">Restore Built-ins (${hiddenCount})</button>`
          : ""
      }
      <button id="btn-reset-settings" class="btn-sm" style="flex:1;" type="button" title="Reset persisted theme, language, brightness, volume, and power settings">Reset Settings</button>
    </div>
  `;

  card.querySelectorAll<HTMLButtonElement>("[data-launch-user-app]").forEach((btn) => {
    btn.onclick = () => {
      const entry = catalogItems.find((a) => a.id === btn.dataset.launchUserApp);
      if (entry) void launchCatalogItem(entry);
    };
  });
  card.querySelectorAll<HTMLButtonElement>("[data-remove-user-app]").forEach((btn) => {
    btn.onclick = () => {
      const idx = catalogItems.findIndex((a) => a.id === btn.dataset.removeUserApp);
      if (idx >= 0) void uninstallCatalogApp(idx, true);
    };
  });
  const btnRestore = card.querySelector("#btn-restore-builtins") as HTMLButtonElement | null;
  if (btnRestore) {
    btnRestore.onclick = () => {
      void restoreHiddenBuiltinApps();
    };
  }
  const btnResetSettings = card.querySelector("#btn-reset-settings") as HTMLButtonElement | null;
  if (btnResetSettings) {
    btnResetSettings.onclick = () => {
      void resetSystemSettingsToDefaults();
    };
  }
}

function refreshCatalogEverywhere(syncSysUi = true): void {
  rebuildCatalogItems();
  renderAppSelect();
  renderLauncher();
  renderStorageCard();
  if (syncSysUi && sysui.isReady()) {
    sysui.setApps(buildSysUiCatalogApps());
    sysui.setRunningApp(runningCatalogIndex);
  }
}

async function installAndLaunchAppFile(bytes: Uint8Array, fileName: string): Promise<void> {
  const pkg = loadAppBuffer(bytes, fileName);
  const cover = findPackageCoverAsset(pkg);
  const id = `user:${pkg.appId}`;
  const existing = installedUserApps.find((a) => a.id === id);
  const record: StoredInstalledApp = {
    id,
    appId: pkg.appId,
    title: pkg.title,
    version: pkg.version,
    fileName,
    sizeBytes: bytes.byteLength,
    installedAt: existing?.installedAt ?? Date.now(),
    packageBytes: new Uint8Array(bytes),
    coverBytes: cover ? new Uint8Array(cover.bytes) : undefined,
    coverMime: cover ? (cover.format === "jpeg" ? "image/jpeg" : "image/png") : undefined,
  };

  await saveInstalledApp(record);
  const nextList = installedUserApps.filter((a) => a.id !== id);
  nextList.push(record);
  nextList.sort((a, b) => a.installedAt - b.installedAt || a.title.localeCompare(b.title));
  installedUserApps = nextList;

  refreshCatalogEverywhere(true);

  const entry = catalogItems.find((a) => a.id === id);
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: pkg.appId,
    message: `Installed ${pkg.title} (${Math.max(1, Math.round(bytes.byteLength / 1024))} KiB) to Extension Storage.`,
  });
  scheduleDevtoolsRender();

  if (entry) {
    await launchCatalogItem(entry, pkg);
  }
}

function stopActiveGuestSessionQuietly(): void {
  router.terminate();
  router.setPresenterPaused(false);
  if (runningCatalogIndex >= 0) {
    sysui.restoreDefaultCover(runningCatalogIndex);
    sysui.setRunningApp(-1);
  }
  runningCatalogIndex = -1;
  savedSuspendedGuestFrame = null;
  savedGuestFrameForStatus = null;
  currentPkg = null;
  currentCatalogId = null;
  suspended = false;
  btnSuspend.textContent = "Suspend";
  btnSuspend.classList.remove("active");
  btnControl.classList.remove("active");
  presenter.setPerfHud({ visible: false });
  appSelect.value = "";
  fpsPill.textContent = "0 FPS";
  statusBadge.textContent = sysui.isActive() ? "hall" : "idle";
  statusBadge.className = "badge";
}

async function uninstallCatalogApp(appIndex: number, fromExternalUi: boolean): Promise<void> {
  const entry = catalogItems[appIndex];
  if (!entry) return;

  const isTargetRunning =
    currentCatalogId === entry.id ||
    runningCatalogIndex === appIndex ||
    (currentPkg !== null && currentPkg.appId === entry.appId);
  if (isTargetRunning) {
    if (fromExternalUi && (!sysui.isActive() || !sysui.isShowingUi())) {
      returnHome();
    } else {
      stopActiveGuestSessionQuietly();
    }
  }

  if (entry.externalStorage) {
    installedUserApps = installedUserApps.filter((a) => a.id !== entry.id);
    await deleteInstalledApp(entry.id);
  } else {
    hiddenBuiltinAppIds.add(entry.id);
    clearTimeout(saveSettingsTimer);
    saveSettingsTimer = 0;
    await saveSystemSettings(collectSystemSettings());
  }
  await clearKvSnapshot(currentBoard.id, entry.appId);
  refreshCatalogEverywhere(true);
  syncUrlParams();
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: entry.appId,
    message: `Uninstalled ${entry.title} (${entry.appId}) and cleared saved app data.`,
  });
  scheduleDevtoolsRender();
}

async function formatExternalStorageApps(): Promise<void> {
  const runningEntry = runningCatalogIndex >= 0 ? catalogItems[runningCatalogIndex] : undefined;
  if (runningEntry?.externalStorage) {
    stopActiveGuestSessionQuietly();
  }
  const removed = [...installedUserApps];
  installedUserApps = [];
  await clearInstalledApps();
  for (const app of removed) {
    await clearKvSnapshot(currentBoard.id, app.appId);
  }
  refreshCatalogEverywhere(true);
  syncUrlParams();
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: "",
    message: `Formatted Extension Storage (${removed.length} user app${removed.length === 1 ? "" : "s"} removed).`,
  });
  scheduleDevtoolsRender();
}

async function restoreHiddenBuiltinApps(): Promise<void> {
  hiddenBuiltinAppIds.clear();
  clearTimeout(saveSettingsTimer);
  saveSettingsTimer = 0;
  await saveSystemSettings(collectSystemSettings());
  refreshCatalogEverywhere(true);
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: "",
    message: "Restored all built-in apps to System Storage.",
  });
  scheduleDevtoolsRender();
}

function applySystemSettingsToUi(settings: PersistedSystemSettings): void {
  localeSelect.value = settings.locale;
  sysuiThemeMode = settings.themeMode;
  brightness = settings.brightness;
  volumePercent = settings.volumePercent;
  mutedState = settings.muted;
  wifiEnabled = settings.wifiEnabled;
  autoSleepEnabled = settings.autoSleepEnabled;
  autoSleepMinutes = settings.autoSleepMinutes;
  perfOverlayEnabled = settings.perfOverlayEnabled;
  hiddenBuiltinAppIds = new Set(settings.hiddenBuiltinAppIds);

  btnMute.classList.toggle("active", mutedState);
  btnMute.textContent = mutedState ? "Unmute" : "Mute";
  router.setLocale(settings.locale);
  router.setVolume(volumePercent, mutedState);
  presenter.setBrightness(brightness, screenOn);
  presenter.setPerfHud({
    visible: perfOverlayEnabled && (!sysui.isActive() || !sysui.isShowingUi()),
    themeMode: sysuiThemeMode,
  });

  const rngBright = sidePanel.querySelector("#rng-bright") as HTMLInputElement | null;
  const valBright = sidePanel.querySelector("#val-bright") as HTMLElement | null;
  if (rngBright) rngBright.value = String(brightness);
  if (valBright) valBright.textContent = `${brightness}%`;

  const rngVol = sidePanel.querySelector("#rng-vol") as HTMLInputElement | null;
  const valVol = sidePanel.querySelector("#val-vol") as HTMLElement | null;
  if (rngVol) rngVol.value = String(volumePercent);
  if (valVol) valVol.textContent = `${volumePercent}%`;

  const pwrWifi = sidePanel.querySelector("#pwr-wifi") as HTMLInputElement | null;
  if (pwrWifi) pwrWifi.checked = wifiEnabled;

  const pwrAutoSleep = sidePanel.querySelector("#pwr-autosleep") as HTMLInputElement | null;
  const pwrAutoSleepMin = sidePanel.querySelector("#pwr-autosleep-min") as HTMLSelectElement | null;
  if (pwrAutoSleep) pwrAutoSleep.checked = autoSleepEnabled;
  if (pwrAutoSleepMin) {
    pwrAutoSleepMin.value = String(autoSleepMinutes);
    pwrAutoSleepMin.disabled = !autoSleepEnabled;
  }

  if (sysui.isReady()) {
    sysui.setTheme(sysuiThemeMode);
    sysui.setLocale(settings.locale);
    sysui.setStatusState({
      batteryPercent,
      charging: batteryCharging,
      brightnessPercent: brightness,
      volumePercent,
      wifiConnected: wifiEnabled,
    });
    sysui.setWifiEnabled(wifiEnabled, wifiEnabled);
    sysui.setAutoSleep(autoSleepEnabled, autoSleepMinutes);
    sysui.setPerfOverlay(perfOverlayEnabled);
  }
}

async function resetSystemSettingsToDefaults(): Promise<void> {
  await clearSystemSettings();
  applySystemSettingsToUi({ ...DEFAULT_SYSTEM_SETTINGS, hiddenBuiltinAppIds: [] });
  refreshCatalogEverywhere(true);
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: "",
    message: "Reset persisted system settings and restored built-in apps to defaults.",
  });
  scheduleDevtoolsRender();
}

async function ensureDefaultCjkFont(): Promise<void> {
  if (customFontUploaded) return;
  if (!defaultCjkFontBytes) {
    try {
      const resp = await fetch("./artifacts/fonts/sysui-cjk-subset.ttf");
      if (!resp.ok) return;
      defaultCjkFontBytes = new Uint8Array(await resp.arrayBuffer());
    } catch {
      return;
    }
  }
  if (customFontUploaded || !defaultCjkFontBytes) return;
  router.setLanguageFontTtf(defaultCjkFontBytes);
  sysui.installLanguageTtf(defaultCjkFontBytes);
}

async function syncBoardSysUi(startInHall: boolean): Promise<void> {
  if (currentBoard.id === "reterminal-d1001") {
    const ok = await sysui.load();
    if (ok) {
      btnControl.hidden = false;
      sysui.setTheme(sysuiThemeMode);
      sysui.setApps(buildSysUiCatalogApps());
      sysui.setStatusState({
        batteryPercent,
        charging: batteryCharging,
        brightnessPercent: brightness,
        volumePercent,
        wifiConnected: wifiEnabled,
      });
      sysui.setWifiEnabled(wifiEnabled, wifiEnabled);
      sysui.setAutoSleep(autoSleepEnabled, autoSleepMinutes);
      sysui.setLocale(localeSelect.value);
      sysui.setPerfOverlay(perfOverlayEnabled);
      sysui.setRunningApp(runningCatalogIndex);
      sysui.activate(startInHall);
      if (defaultCjkFontBytes && !customFontUploaded) {
        sysui.installLanguageTtf(defaultCjkFontBytes);
      } else {
        void ensureDefaultCjkFont();
      }
      presenter.setPerfHud({ visible: perfOverlayEnabled && !startInHall, themeMode: sysuiThemeMode });
      setLauncherVisible(false);
      if (startInHall && !router.hasActiveWorker()) {
        statusBadge.textContent = "hall";
        statusBadge.className = "badge";
      }
      return;
    }
  }
  btnControl.hidden = true;
  btnControl.classList.remove("active");
  sysui.deactivate();
  setLauncherVisible(startInHall);
}

function suspendCurrentAppToHall(): void {
  if (!sysui.isActive()) {
    returnHome();
    return;
  }
  savedGuestFrameForStatus = null;
  btnControl.classList.remove("active");
  presenter.setPerfHud({ visible: false });
  if (router.hasActiveWorker() && currentPkg) {
    // Capture live Guest display snapshot BEFORE LVGL Hall overwrites mainCanvas
    savedSuspendedGuestFrame = presenter.captureFullImageData();
    const thumbRgba = presenter.captureThumbnailRgba(200);
    router.setPresenterPaused(true);
    router.sendCmd({ type: "suspend" });
    suspended = true;
    btnSuspend.textContent = "Resume";
    btnSuspend.classList.add("active");
    if (runningCatalogIndex >= 0) {
      sysui.setAppSnapshotCover(runningCatalogIndex, thumbRgba, 200);
      sysui.setRunningApp(runningCatalogIndex);
    }
    statusBadge.textContent = "paused";
    statusBadge.className = "badge warn";
  } else {
    sysui.setRunningApp(-1);
    statusBadge.textContent = "hall";
    statusBadge.className = "badge";
  }
  sysui.enterHall();
}

// ---- Pointer -> Touch coordinate mapping ----
function bindScreenPointerEvents(viewport: HTMLElement): void {
  const toLogical = (ev: PointerEvent) => {
    const rect = viewport.getBoundingClientRect();
    const disp = currentBoard.display!;
    const x = Math.max(0, Math.min(disp.width - 1, Math.round(((ev.clientX - rect.left) / rect.width) * disp.width)));
    const y = Math.max(0, Math.min(disp.height - 1, Math.round(((ev.clientY - rect.top) / rect.height) * disp.height)));
    const pressure = ev.pressure > 0 ? Math.round(ev.pressure * 1000) : 500;
    return { x, y, pressure };
  };
  const activePointers = new Set<number>();

  const dispatchPointer = (phase: number, id: number, x: number, y: number, pressure: number) => {
    if (!screenOn || rebooting) return;
    noteUserActivity();
    if (sysui.isActive()) {
      const consumed = sysui.handleTouch(phase, id, x, y);
      if (consumed) return;
    }
    router.injectTouch(phase, id, x, y, pressure);
  };

  viewport.oncontextmenu = (ev) => ev.preventDefault();
  viewport.onpointerdown = (ev) => {
    ev.preventDefault();
    viewport.setPointerCapture(ev.pointerId);
    activePointers.add(ev.pointerId);
    const { x, y, pressure } = toLogical(ev);
    dispatchPointer(TouchPhase.MICROPIXEL_TOUCH_DOWN, ev.pointerId, x, y, pressure);
  };
  viewport.onpointermove = (ev) => {
    if (!activePointers.has(ev.pointerId)) return;
    const { x, y, pressure } = toLogical(ev);
    dispatchPointer(TouchPhase.MICROPIXEL_TOUCH_MOVE, ev.pointerId, x, y, pressure);
  };
  const finish = (ev: PointerEvent, phase: number) => {
    if (!activePointers.has(ev.pointerId)) return;
    activePointers.delete(ev.pointerId);
    const { x, y } = toLogical(ev);
    dispatchPointer(phase, ev.pointerId, x, y, 0);
  };
  viewport.onpointerup = (ev) => finish(ev, TouchPhase.MICROPIXEL_TOUCH_UP);
  viewport.onpointercancel = (ev) => finish(ev, TouchPhase.MICROPIXEL_TOUCH_CANCEL);
}

// ---- Render Board Shell (ONLY on init or board switch — never clears running Canvas on resize/DevTools toggle) ----
async function renderBoardShell(): Promise<void> {
  const disp = currentBoard.display;
  if (!disp) return;
  deviceShell.innerHTML = "";
  currentSkin = null;
  currentViewportEl = null;

  if (currentBoard.skin) {
    try {
      const resp = await fetch(`./${currentBoard.skin}`);
      if (resp.ok) {
        const skin = (await resp.json()) as SkinConfig;
        currentSkin = skin;

        const img = document.createElement("img");
        img.src = skin.image;
        img.alt = skin.name;
        img.className = "skin-img";
        deviceShell.appendChild(img);

        const [sx, sy, sw, sh] = skin.screenRect;
        const viewport = document.createElement("div");
        viewport.className = "screen-viewport";
        viewport.style.left = `${(sx / skin.imageWidth) * 100}%`;
        viewport.style.top = `${(sy / skin.imageHeight) * 100}%`;
        viewport.style.width = `${(sw / skin.imageWidth) * 100}%`;
        viewport.style.height = `${(sh / skin.imageHeight) * 100}%`;
        viewport.append(mainCanvas, overlayCanvas, dimLayer, launcherEl);
        bindScreenPointerEvents(viewport);
        deviceShell.appendChild(viewport);
        currentViewportEl = viewport;

        for (const hs of skin.hotspots) {
          const btn = document.createElement("button");
          btn.className = "hotspot-btn";
          btn.dataset.hotspot = hs.id;
          btn.title = hs.label;
          btn.style.left = `${(hs.rect[0] / skin.imageWidth) * 100}%`;
          btn.style.top = `${(hs.rect[1] / skin.imageHeight) * 100}%`;
          btn.style.width = `${(hs.rect[2] / skin.imageWidth) * 100}%`;
          btn.style.height = `${(hs.rect[3] / skin.imageHeight) * 100}%`;
          let downAt = 0;
          let longTimer = 0;
          let longPressFired = false;
          const longMs = hs.longPressMs ?? 1000;
          const cancelPress = () => {
            clearTimeout(longTimer);
            longTimer = 0;
            btn.classList.remove("pressing");
          };
          btn.onpointerdown = (ev) => {
            ev.preventDefault();
            btn.setPointerCapture(ev.pointerId);
            downAt = performance.now();
            longPressFired = false;
            btn.classList.add("pressing");
            clearTimeout(longTimer);
            longTimer = window.setTimeout(() => {
              longPressFired = true;
              btn.classList.remove("pressing");
              if (currentBoard.id === "reterminal-d1001" && sysui.isActive()) {
                rebootD1001();
              } else if (currentPkg) {
                void router.launchApp(currentPkg);
              }
            }, longMs);
          };
          btn.onpointerup = () => {
            cancelPress();
            if (!longPressFired && downAt > 0 && performance.now() - downAt < longMs) {
              if (screenOn) {
                enterSleep("Power Key");
              } else {
                wakeScreen();
              }
            }
            downAt = 0;
          };
          btn.onpointercancel = () => {
            cancelPress();
            downAt = 0;
          };
          deviceShell.appendChild(btn);
        }
        layoutBoardShell();
        renderLauncher();
        presenter.configure(disp.width, disp.height, disp.safeInset);
        presenter.setBrightness(brightness, screenOn);
        return;
      }
    } catch {
      // Fallback to generic bezel below
    }
  }

  // Generic data-driven CSS bezel for all other boards (including Watcher circle & Mosaico rounded)
  deviceShell.style.width = "auto";
  deviceShell.style.height = "auto";

  const bezel = document.createElement("div");
  bezel.className = "generic-bezel";
  if (disp.shape === "circle") {
    bezel.style.borderRadius = "50%";
    bezel.style.padding = "24px";
  }

  const viewport = document.createElement("div");
  viewport.className = "screen-viewport";
  viewport.style.position = "relative";
  viewport.append(mainCanvas, overlayCanvas, dimLayer, launcherEl);
  bindScreenPointerEvents(viewport);
  bezel.appendChild(viewport);
  currentViewportEl = viewport;

  if (currentBoard.input.knob) {
    const knob = document.createElement("div");
    knob.className = "watcher-knob";
    knob.innerHTML = `
      <button class="btn-sm" id="knob-ccw">↺ CCW</button>
      <button class="btn-sm" id="knob-press">● Press</button>
      <button class="btn-sm" id="knob-cw">↻ CW</button>
    `;
    bezel.appendChild(knob);
    knob.querySelector("#knob-ccw")!.addEventListener("click", () => {
      router.injectKey(KeyCode.MICROPIXEL_KEY_UP, KeyPhase.MICROPIXEL_KEY_DOWN_PHASE);
      router.injectKey(KeyCode.MICROPIXEL_KEY_UP, KeyPhase.MICROPIXEL_KEY_UP_PHASE);
    });
    knob.querySelector("#knob-cw")!.addEventListener("click", () => {
      router.injectKey(KeyCode.MICROPIXEL_KEY_DOWN, KeyPhase.MICROPIXEL_KEY_DOWN_PHASE);
      router.injectKey(KeyCode.MICROPIXEL_KEY_DOWN, KeyPhase.MICROPIXEL_KEY_UP_PHASE);
    });
    knob.querySelector("#knob-press")!.addEventListener("click", () => {
      router.injectKey(KeyCode.MICROPIXEL_KEY_CONFIRM, KeyPhase.MICROPIXEL_KEY_DOWN_PHASE);
      router.injectKey(KeyCode.MICROPIXEL_KEY_CONFIRM, KeyPhase.MICROPIXEL_KEY_UP_PHASE);
    });
  }

  const label = document.createElement("div");
  label.className = "bezel-label";
  label.textContent = `${currentBoard.name} · ${disp.width}×${disp.height}`;
  bezel.appendChild(label);
  deviceShell.appendChild(bezel);
  layoutBoardShell();
  renderLauncher();
  presenter.configure(disp.width, disp.height, disp.safeInset);
  presenter.setBrightness(brightness, screenOn);
}

// ---- Render Virtual Peripherals Panel ----
let imuMotionTimer = 0;
let emitCurrentImuState: (() => void) | null = null;

function stopImuMotion(): void {
  if (imuMotionTimer !== 0) {
    window.clearInterval(imuMotionTimer);
    imuMotionTimer = 0;
  }
}

function renderPeripheralsPanel(): void {
  stopImuMotion();
  emitCurrentImuState = null;
  const p = currentBoard.peripherals;
  const imuBadge =
    currentBoard.id === "reterminal-d1001"
      ? "LSM6DS3TR-C 6DoF"
      : p.imu === "6dof"
        ? "6DoF"
        : p.imu || "N/A";
  const displayMeta = currentBoard.display
    ? `${currentBoard.display.width}×${currentBoard.display.height}`
    : "Headless";
  const audioMeta = currentBoard.audio.codec ? ` · ${currentBoard.audio.codec}` : "";

  sidePanel.innerHTML = `
    <div class="card">
      <h4>Display & Audio <span>${displayMeta}${audioMeta}</span></h4>
      <div class="row"><span>Backlight</span><input id="rng-bright" type="range" min="0" max="100" value="${brightness}" /><span id="val-bright">${brightness}%</span></div>
      <div class="row"><span>Volume</span><input id="rng-vol" type="range" min="0" max="100" value="${volumePercent}" /><span id="val-vol">${volumePercent}%</span></div>
      <div class="row">
        <label><input id="chk-safe" type="checkbox" ${presenter.showSafeInset ? "checked" : ""}/> Safe Inset</label>
        <label><input id="chk-dirty" type="checkbox" ${presenter.showDirtyHeatmap ? "checked" : ""}/> Dirty Rects</label>
      </div>
    </div>

    <div class="card">
      <h4>Keys & D-Pad</h4>
      <div class="btn-grid">
        <button class="btn-sm" data-key="${KeyCode.MICROPIXEL_KEY_BACK}">Back</button>
        <button class="btn-sm" data-key="${KeyCode.MICROPIXEL_KEY_UP}">▲ Up</button>
        <button class="btn-sm" data-key="${KeyCode.MICROPIXEL_KEY_MENU}">Menu</button>
        <button class="btn-sm" data-key="${KeyCode.MICROPIXEL_KEY_LEFT}">◀ Left</button>
        <button class="btn-sm" data-key="${KeyCode.MICROPIXEL_KEY_CONFIRM}">● OK</button>
        <button class="btn-sm" data-key="${KeyCode.MICROPIXEL_KEY_RIGHT}">▶ Right</button>
        <button class="btn-sm" data-key="${KeyCode.MICROPIXEL_KEY_GAMEPAD_WEST}">X</button>
        <button class="btn-sm" data-key="${KeyCode.MICROPIXEL_KEY_DOWN}">▼ Down</button>
        <button class="btn-sm" data-key="${KeyCode.MICROPIXEL_KEY_GAMEPAD_SOUTH}">A</button>
      </div>
    </div>

    ${
      p.imu
        ? `<div class="card">
      <h4>Orientation / IMU <span>${imuBadge}</span></h4>
      <div class="imu-orient-head">
        <label for="imu-preset">Orientation</label>
        <select id="imu-preset">
          ${ORIENTATION_PRESETS.map((pr) => `<option value="${pr.id}">${pr.label}</option>`).join("")}
          <option value="custom">Custom</option>
        </select>
      </div>
      <div class="imu-orient-body">
        <div class="imu-euler-col">
          <div class="imu-euler-row">
            <input id="imu-alpha" class="imu-euler-input" type="number" step="1" value="0" />
            <span class="imu-euler-label">α (alpha)</span>
          </div>
          <div class="imu-euler-row">
            <input id="imu-beta" class="imu-euler-input" type="number" step="1" value="0" />
            <span class="imu-euler-label">β (beta)</span>
          </div>
          <div class="imu-euler-row">
            <input id="imu-gamma" class="imu-euler-input" type="number" step="1" value="0" />
            <span class="imu-euler-label">γ (gamma)</span>
          </div>
          <button id="imu-reset" class="imu-reset-btn" type="button">Reset</button>
        </div>
        <div class="imu-stage-wrap">
          <div id="imu-stage" class="imu-stage" title="Drag to rotate in 3D · Shift+drag to roll · Double-click to reset">
            <div class="imu-stage-camera">
              <div id="imu-device-3d" class="imu-device-3d">
                <div class="imu-face imu-face-front">
                  <div class="imu-face-screen">
                    <svg class="imu-axes-svg" viewBox="-24 -24 48 48" aria-hidden="true">
                      <line x1="0" y1="0" x2="17" y2="0" stroke="#ef4444" stroke-width="2" stroke-linecap="round" />
                      <polygon points="19,0 14,-3 14,3" fill="#ef4444" />
                      <text x="15" y="10" font-size="8" font-weight="700" fill="#dc2626">X</text>
                      <line x1="0" y1="0" x2="0" y2="-17" stroke="#16a34a" stroke-width="2" stroke-linecap="round" />
                      <polygon points="0,-19 -3,-14 3,-14" fill="#16a34a" />
                      <text x="4" y="-12" font-size="8" font-weight="700" fill="#15803d">Y</text>
                      <circle cx="0" cy="0" r="3.4" fill="#2563eb" stroke="#ffffff" stroke-width="1" />
                      <text x="-13" y="11" font-size="7.5" font-weight="700" fill="#1d4ed8">Z</text>
                    </svg>
                  </div>
                </div>
                <div class="imu-face imu-face-back">
                  <span class="imu-back-title">D1001</span>
                  <span class="imu-back-sub">LSM6DS3</span>
                </div>
                <div class="imu-face imu-side-left"></div>
                <div class="imu-face imu-side-right"></div>
                <div class="imu-face imu-side-top"></div>
                <div class="imu-face imu-side-bottom"></div>
              </div>
            </div>
            <span id="imu-g-badge" class="imu-g-badge">1.00g</span>
          </div>
          <div class="imu-stage-hint">Drag 3D · Shift+drag roll</div>
        </div>
      </div>
      <div class="imu-accel-box">
        <div class="imu-accel-header">
          <span class="imu-accel-title">Acceleration (m/s²)</span>
          <div class="imu-seg" role="group" aria-label="Acceleration mode">
            <button id="imu-mode-raw" class="active" type="button" title="Directly set total sensor (ax, ay, az) and sync 3D tilt">Total XYZ</button>
            <button id="imu-mode-linear" type="button" title="Superimpose dynamic linear acceleration on top of fixed 3D gravity">+ Linear</button>
          </div>
        </div>
        <div class="imu-accel-grid">
          <div class="imu-sliders-col">
            <div class="imu-axis-row">
              <span class="imu-axis-tag ax">aX</span>
              <input id="imu-ax-rng" type="range" min="-20" max="20" step="0.1" value="0" />
              <input id="imu-ax-num" class="imu-axis-num" type="number" step="0.1" min="-40" max="40" value="0" />
            </div>
            <div class="imu-axis-row">
              <span class="imu-axis-tag ay">aY</span>
              <input id="imu-ay-rng" type="range" min="-20" max="20" step="0.1" value="0" />
              <input id="imu-ay-num" class="imu-axis-num" type="number" step="0.1" min="-40" max="40" value="0" />
            </div>
            <div class="imu-axis-row">
              <span class="imu-axis-tag az">aZ</span>
              <input id="imu-az-rng" type="range" min="-20" max="20" step="0.1" value="9.8" />
              <input id="imu-az-num" class="imu-axis-num" type="number" step="0.1" min="-40" max="40" value="9.8" />
            </div>
          </div>
          <div class="imu-push-wrap">
            <div id="imu-push-pad" class="imu-push-pad" title="Drag to tilt D1001 in 3D (screen-intuitive XY tilt)">
              <svg class="imu-push-vec" viewBox="0 0 82 82" aria-hidden="true">
                <line id="imu-push-line" x1="41" y1="41" x2="41" y2="41" stroke="#0f766e" stroke-width="2" stroke-linecap="round" />
              </svg>
              <div id="imu-push-puck" class="imu-push-puck"></div>
            </div>
            <label class="imu-spring-label"><input id="imu-spring" type="checkbox" checked /> Spring</label>
          </div>
        </div>
      </div>
      <div id="imu-readout" class="imu-readout">A:  0.00,  0.00, +9.81 m/s²<br/>G:  0.00,  0.00,  0.00 rad/s</div>
      <div class="imu-actions-4">
        <button id="imu-zero-g" class="btn-sm" title="Hold for 0g free-fall weightlessness">0g Hold</button>
        <button id="imu-shake" class="btn-sm">Shake</button>
        <button id="imu-fig8" class="btn-sm">Fig-8</button>
        <label class="btn-sm" style="text-align:center;">
          CSV
          <input id="imu-traj-file" type="file" accept=".csv,.json,.txt" hidden />
        </label>
      </div>
      <div class="row" style="margin-top:6px;margin-bottom:0;">
        <span style="font-size:10.5px;">+X right, +Y up, +Z out</span>
        <span id="imu-traj-status" class="badge">idle</span>
      </div>
    </div>`
        : ""
    }

    ${
      p.power
        ? `<div class="card">
      <h4>Power &amp; Connectivity <span id="pwr-state-pill" class="badge ${screenOn ? "ok" : ""}">${screenOn ? "Awake" : "Sleeping"}</span></h4>
      <div class="row"><span>Battery</span><input id="pwr-pct" type="range" min="0" max="100" value="${batteryPercent}" /><span id="pwr-val">${batteryPercent}%</span></div>
      <div class="row">
        <label><input id="pwr-usb" type="checkbox" ${batteryCharging ? "checked" : ""} /> USB Charging</label>
        ${currentBoard.id === "reterminal-d1001" ? `<label><input id="pwr-wifi" type="checkbox" ${wifiEnabled ? "checked" : ""} /> Wi-Fi</label>` : ""}
      </div>
      ${
        currentBoard.id === "reterminal-d1001"
          ? `<div class="row">
        <label><input id="pwr-autosleep" type="checkbox" ${autoSleepEnabled ? "checked" : ""} /> Auto-Sleep</label>
        <select id="pwr-autosleep-min" ${autoSleepEnabled ? "" : "disabled"} style="font-size:11px;padding:2px 6px;">
          ${[1, 2, 5, 10, 15, 30]
            .map((m) => `<option value="${m}" ${m === autoSleepMinutes ? "selected" : ""}>${m} min</option>`)
            .join("")}
        </select>
      </div>
      <div class="row" style="margin-bottom:0;gap:6px;">
        <button id="btn-pwr-sleep" class="btn-sm" style="flex:1;" type="button" title="Short-press green Power Key">Sleep / Wake</button>
        <button id="btn-pwr-reboot" class="btn-sm" style="flex:1;" type="button" title="Long-press green Power Key (1s)">Reboot (1s)</button>
      </div>`
          : ""
      }
    </div>`
        : ""
    }

    ${
      p.gpioPins.length > 0
        ? `<div class="card">
      <h4>Whitelisted GPIO <span>${p.gpioPins.length} pins</span></h4>
      <div id="gpio-list" class="btn-grid">
        ${p.gpioPins.map((pin) => `<button class="btn-sm" data-gpio="${pin}">GPIO ${pin}</button>`).join("")}
      </div>
    </div>`
        : ""
    }

    <div id="storage-apps-card" class="card"></div>
  `;

  const rngBright = sidePanel.querySelector("#rng-bright") as HTMLInputElement;
  rngBright.oninput = () => {
    brightness = Number(rngBright.value);
    (sidePanel.querySelector("#val-bright") as HTMLElement).textContent = `${brightness}%`;
    presenter.setBrightness(brightness, screenOn);
    sysui.setStatusState({ brightnessPercent: brightness });
    persistSystemSettings();
  };
  const rngVol = sidePanel.querySelector("#rng-vol") as HTMLInputElement;
  rngVol.value = String(volumePercent);
  (sidePanel.querySelector("#val-vol") as HTMLElement).textContent = `${volumePercent}%`;
  rngVol.oninput = () => {
    volumePercent = Number(rngVol.value);
    (sidePanel.querySelector("#val-vol") as HTMLElement).textContent = `${volumePercent}%`;
    router.setVolume(volumePercent, mutedState);
    sysui.setStatusState({ volumePercent });
    persistSystemSettings();
  };
  (sidePanel.querySelector("#chk-safe") as HTMLInputElement).onchange = (ev) => {
    presenter.showSafeInset = (ev.target as HTMLInputElement).checked;
    presenter.redrawOverlay();
  };
  (sidePanel.querySelector("#chk-dirty") as HTMLInputElement).onchange = (ev) => {
    presenter.showDirtyHeatmap = (ev.target as HTMLInputElement).checked;
    presenter.redrawOverlay();
  };

  sidePanel.querySelectorAll<HTMLButtonElement>("[data-key]").forEach((btn) => {
    const code = Number(btn.dataset.key);
    btn.onpointerdown = () => router.injectKey(code, KeyPhase.MICROPIXEL_KEY_DOWN_PHASE);
    btn.onpointerup = () => router.injectKey(code, KeyPhase.MICROPIXEL_KEY_UP_PHASE);
  });

  if (p.imu) {
    const presetSelect = sidePanel.querySelector("#imu-preset") as HTMLSelectElement;
    const alphaInput = sidePanel.querySelector("#imu-alpha") as HTMLInputElement;
    const betaInput = sidePanel.querySelector("#imu-beta") as HTMLInputElement;
    const gammaInput = sidePanel.querySelector("#imu-gamma") as HTMLInputElement;
    const btnResetOrient = sidePanel.querySelector("#imu-reset") as HTMLButtonElement;
    const stageEl = sidePanel.querySelector("#imu-stage") as HTMLElement;
    const device3dEl = sidePanel.querySelector("#imu-device-3d") as HTMLElement;
    const gBadge = sidePanel.querySelector("#imu-g-badge") as HTMLElement;
    const btnModeLinear = sidePanel.querySelector("#imu-mode-linear") as HTMLButtonElement;
    const btnModeRaw = sidePanel.querySelector("#imu-mode-raw") as HTMLButtonElement;
    const axRng = sidePanel.querySelector("#imu-ax-rng") as HTMLInputElement;
    const ayRng = sidePanel.querySelector("#imu-ay-rng") as HTMLInputElement;
    const azRng = sidePanel.querySelector("#imu-az-rng") as HTMLInputElement;
    const axNum = sidePanel.querySelector("#imu-ax-num") as HTMLInputElement;
    const ayNum = sidePanel.querySelector("#imu-ay-num") as HTMLInputElement;
    const azNum = sidePanel.querySelector("#imu-az-num") as HTMLInputElement;
    const pushPad = sidePanel.querySelector("#imu-push-pad") as HTMLElement;
    const pushPuck = sidePanel.querySelector("#imu-push-puck") as HTMLElement;
    const pushLine = sidePanel.querySelector("#imu-push-line") as unknown as SVGLineElement;
    const springChk = sidePanel.querySelector("#imu-spring") as HTMLInputElement;
    const readout = sidePanel.querySelector("#imu-readout") as HTMLElement;
    const btnZeroG = sidePanel.querySelector("#imu-zero-g") as HTMLButtonElement;
    const btnFig8 = sidePanel.querySelector("#imu-fig8") as HTMLButtonElement;
    const trajFile = sidePanel.querySelector("#imu-traj-file") as HTMLInputElement;
    const trajStatus = sidePanel.querySelector("#imu-traj-status") as HTMLElement;

    let currentMat: Mat3 = eulerToMatrix(0, 0, 0);
    let accelMode: "linear" | "raw" = "raw";
    let linearAccel: [number, number, number] = [0, 0, 0];
    let rawAccel: [number, number, number] = [0, 0, 9.80665];
    let zeroGHeld = false;
    let lastEmitMs = performance.now();
    let gyroDecayTimer = 0;

    const MAX_JOYSTICK_TILT_RAD = (80 * Math.PI) / 180;

    const fmtSigned = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}`;
    const fmtOne = (v: number) => {
      const r = Math.round(v * 10) / 10;
      return Object.is(r, -0) ? "0" : String(r);
    };

    const computeOutputAccel = (): [number, number, number] => {
      if (zeroGHeld) return [0, 0, 0];
      if (accelMode === "raw") return [rawAccel[0], rawAccel[1], rawAccel[2]];
      const g = matrixToAccel(currentMat);
      return [g[0] + linearAccel[0], g[1] + linearAccel[1], g[2] + linearAccel[2]];
    };

    const renderDeviceTransform = () => {
      // Visually jolt the 3D D1001 model when linear acceleration is overlaid or total |a| exceeds 1g
      let jx = 0;
      let jy = 0;
      if (!zeroGHeld) {
        if (accelMode === "linear") {
          jx = Math.max(-14, Math.min(14, -linearAccel[0] * 0.7));
          jy = Math.max(-14, Math.min(14, linearAccel[1] * 0.7));
        } else {
          const mag = Math.hypot(rawAccel[0], rawAccel[1], rawAccel[2]);
          if (mag > 10.6) {
            const excess = Math.min(12, (mag - 9.80665) * 0.7);
            jx = (-rawAccel[0] / mag) * excess;
            jy = (rawAccel[1] / mag) * excess;
          }
        }
      }
      const prefix = Math.abs(jx) > 0.1 || Math.abs(jy) > 0.1 ? `translate3d(${jx.toFixed(1)}px,${jy.toFixed(1)}px,0) ` : "";
      device3dEl.style.transform = `${prefix}${matrixToCssTransform(currentMat)}`;
    };

    const syncAccelInputs = (skipNum?: HTMLInputElement) => {
      const src = accelMode === "linear" ? linearAccel : rawAccel;
      const clampSlider = (v: number) => String(Math.max(-20, Math.min(20, v)));
      axRng.value = clampSlider(src[0]);
      ayRng.value = clampSlider(src[1]);
      azRng.value = clampSlider(src[2]);
      if (skipNum !== axNum) axNum.value = fmtOne(src[0]);
      if (skipNum !== ayNum) ayNum.value = fmtOne(src[1]);
      if (skipNum !== azNum) azNum.value = fmtOne(src[2]);

      // Sync circular XY Tilt joystick puck to current 3D gravity vector (-ax = screen right, +ay = screen down)
      const gVec = matrixToAccel(currentMat);
      const gMag = Math.hypot(gVec[0], gVec[1], gVec[2]) || 1;
      const ux = gVec[0] / gMag;
      const uy = gVec[1] / gMag;
      const uz = gVec[2] / gMag;
      const sinT = Math.hypot(ux, uy);
      let cx = 0;
      let cy = 0;
      if (sinT > 1e-4) {
        const theta = Math.atan2(sinT, Math.max(0, uz));
        const r = Math.min(1, theta / MAX_JOYSTICK_TILT_RAD);
        cx = (-ux / sinT) * r;
        cy = (uy / sinT) * r;
      }
      const px = 41 + cx * 32;
      const py = 41 + cy * 32;
      pushPuck.style.left = `${px}px`;
      pushPuck.style.top = `${py}px`;
      pushLine.setAttribute("x2", px.toFixed(1));
      pushLine.setAttribute("y2", py.toFixed(1));
    };

    const renderReadout = (a: [number, number, number], g: [number, number, number]) => {
      const gMag = Math.hypot(a[0], a[1], a[2]) / 9.80665;
      gBadge.textContent = `${gMag.toFixed(2)}g`;
      readout.innerHTML = `A: ${fmtSigned(a[0])}, ${fmtSigned(a[1])}, ${fmtSigned(a[2])} m/s²<br/>G: ${fmtSigned(g[0])}, ${fmtSigned(g[1])}, ${fmtSigned(g[2])} rad/s`;
    };

    const emitSensors = (gyro: [number, number, number], decayGyro = false) => {
      const accel = computeOutputAccel();
      renderDeviceTransform();
      renderReadout(accel, gyro);
      router.sendCmd({ type: "sensor", kind: SensorKind.MICROPIXEL_SENSOR_ACCELERATION, values: [accel[0], accel[1], accel[2], 0] });
      if (p.imu === "6dof") {
        router.sendCmd({ type: "sensor", kind: SensorKind.MICROPIXEL_SENSOR_ANGULAR_VELOCITY, values: [gyro[0], gyro[1], gyro[2], 0] });
        clearTimeout(gyroDecayTimer);
        if (decayGyro && (Math.abs(gyro[0]) > 0.01 || Math.abs(gyro[1]) > 0.01 || Math.abs(gyro[2]) > 0.01)) {
          gyroDecayTimer = window.setTimeout(() => {
            renderReadout(computeOutputAccel(), [0, 0, 0]);
            router.sendCmd({ type: "sensor", kind: SensorKind.MICROPIXEL_SENSOR_ANGULAR_VELOCITY, values: [0, 0, 0, 0] });
          }, 90);
        }
      }
    };

    const applyMatrix = (
      nextMat: Mat3,
      opts?: { presetId?: string; skipInputSync?: HTMLInputElement; skipAccelNum?: HTMLInputElement; zeroGyro?: boolean; keepRaw?: boolean },
    ) => {
      const now = performance.now();
      const dtSec = Math.max(0.016, (now - lastEmitMs) / 1000);
      const gyro: [number, number, number] = opts?.zeroGyro ? [0, 0, 0] : relativeGyro(currentMat, nextMat, dtSec);
      currentMat = nextMat;
      lastEmitMs = now;

      const euler = matrixToEuler(currentMat);
      if (opts?.skipInputSync !== alphaInput) alphaInput.value = fmtOne(euler.alpha);
      if (opts?.skipInputSync !== betaInput) betaInput.value = fmtOne(euler.beta);
      if (opts?.skipInputSync !== gammaInput) gammaInput.value = fmtOne(euler.gamma);
      if (opts?.presetId) {
        presetSelect.value = opts.presetId;
      } else {
        const matched = ORIENTATION_PRESETS.find(
          (pr) =>
            Math.abs(pr.alpha - euler.alpha) < 0.6 &&
            Math.abs(pr.beta - euler.beta) < 0.6 &&
            Math.abs(pr.gamma - euler.gamma) < 0.6,
        );
        presetSelect.value = matched ? matched.id : "custom";
      }

      if (accelMode === "raw" && !opts?.keepRaw) {
        const g = matrixToAccel(currentMat);
        rawAccel = [g[0], g[1], g[2]];
      }
      syncAccelInputs(opts?.skipAccelNum);
      emitSensors(gyro, !opts?.zeroGyro);
    };

    const setAccelMode = (mode: "linear" | "raw") => {
      if (accelMode === mode) return;
      if (mode === "raw") {
        rawAccel = computeOutputAccel();
      } else {
        linearAccel = [0, 0, 0];
      }
      accelMode = mode;
      btnModeLinear.classList.toggle("active", mode === "linear");
      btnModeRaw.classList.toggle("active", mode === "raw");
      syncAccelInputs();
      emitSensors([0, 0, 0]);
    };

    const applyAccelValues = (ax: number, ay: number, az: number, skipNum?: HTMLInputElement) => {
      if (accelMode === "linear") {
        linearAccel = [ax, ay, az];
        syncAccelInputs(skipNum);
        emitSensors([0, 0, 0]);
      } else {
        rawAccel = [ax, ay, az];
        syncAccelInputs(skipNum);
        // Reflect direction of raw acceleration vector on the 3D D1001 model!
        const dir = accelToEuler(ax, ay, az);
        if (dir) {
          applyMatrix(eulerToMatrix(dir.alpha, dir.beta, dir.gamma), { zeroGyro: true, keepRaw: true, skipAccelNum: skipNum });
        } else {
          emitSensors([0, 0, 0]);
        }
      }
    };

    const stopActiveImuPreset = () => {
      stopImuMotion();
      btnFig8.classList.remove("active");
      trajStatus.textContent = "idle";
      trajStatus.className = "badge";
    };

    // Initialize 3D view at Display up (0, 0, 0) matching tabletop resting state
    emitCurrentImuState = () => {
      const accel = computeOutputAccel();
      router.sendCmd({ type: "sensor", kind: SensorKind.MICROPIXEL_SENSOR_ACCELERATION, values: [accel[0], accel[1], accel[2], 0] });
    };
    applyMatrix(eulerToMatrix(0, 0, 0), { presetId: "display-up", zeroGyro: true });
    syncAccelInputs();

    btnModeLinear.onclick = () => setAccelMode("linear");
    btnModeRaw.onclick = () => setAccelMode("raw");

    const onAxisSlider = () => {
      stopActiveImuPreset();
      applyAccelValues(Number(axRng.value), Number(ayRng.value), Number(azRng.value));
    };
    axRng.oninput = onAxisSlider;
    ayRng.oninput = onAxisSlider;
    azRng.oninput = onAxisSlider;

    const onAxisNumber = (src: HTMLInputElement) => {
      stopActiveImuPreset();
      const x = Number(axNum.value);
      const y = Number(ayNum.value);
      const z = Number(azNum.value);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
      applyAccelValues(x, y, z, src);
    };
    axNum.oninput = () => onAxisNumber(axNum);
    ayNum.oninput = () => onAxisNumber(ayNum);
    azNum.oninput = () => onAxisNumber(azNum);

    // Circular XY Tilt Joystick: smoothly tilts the 3D D1001 device in screen-intuitive directions
    // (drag right -> tilts right edge down -> balls go right; drag down -> tilts bottom edge down -> balls go down)
    let pushDragging = false;
    const updateFromPushPad = (ev: PointerEvent) => {
      const rect = pushPad.getBoundingClientRect();
      const nx = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((ev.clientY - rect.top) / rect.height) * 2 - 1;
      const rawLen = Math.hypot(nx, ny);
      const r = Math.min(1, rawLen);
      if (r < 1e-4) {
        applyMatrix(eulerToMatrix(0, 0, 0), { presetId: "display-up" });
        return;
      }
      const cx = (nx / rawLen) * r;
      const cy = (ny / rawLen) * r;
      const theta = r * MAX_JOYSTICK_TILT_RAD;
      const sinT = Math.sin(theta);
      const ux = -(cx / r) * sinT;
      const uy = (cy / r) * sinT;
      const uz = Math.cos(theta);
      const dir = accelToEuler(ux, uy, uz);
      if (dir) {
        applyMatrix(eulerToMatrix(dir.alpha, dir.beta, dir.gamma));
      }
    };
    pushPad.onpointerdown = (ev) => {
      ev.preventDefault();
      stopActiveImuPreset();
      pushPad.setPointerCapture(ev.pointerId);
      pushDragging = true;
      updateFromPushPad(ev);
    };
    pushPad.onpointermove = (ev) => {
      if (pushDragging) updateFromPushPad(ev);
    };
    const releasePushPad = () => {
      if (!pushDragging) return;
      pushDragging = false;
      if (springChk.checked) {
        applyMatrix(eulerToMatrix(0, 0, 0), { presetId: "display-up" });
      }
    };
    pushPad.onpointerup = releasePushPad;
    pushPad.onpointercancel = releasePushPad;

    presetSelect.onchange = () => {
      stopActiveImuPreset();
      linearAccel = [0, 0, 0];
      const pr = ORIENTATION_PRESETS.find((x) => x.id === presetSelect.value);
      if (pr) {
        applyMatrix(eulerToMatrix(pr.alpha, pr.beta, pr.gamma), { presetId: pr.id, zeroGyro: true });
        syncAccelInputs();
      }
    };

    const onEulerInput = (source: HTMLInputElement) => {
      stopActiveImuPreset();
      const a = Number(alphaInput.value);
      const b = Number(betaInput.value);
      const g = Number(gammaInput.value);
      if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(g)) return;
      applyMatrix(eulerToMatrix(a, b, g), { skipInputSync: source });
    };
    alphaInput.oninput = () => onEulerInput(alphaInput);
    betaInput.oninput = () => onEulerInput(betaInput);
    gammaInput.oninput = () => onEulerInput(gammaInput);

    btnResetOrient.onclick = () => {
      stopActiveImuPreset();
      zeroGHeld = false;
      btnZeroG.classList.remove("active");
      linearAccel = [0, 0, 0];
      if (accelMode !== "raw") {
        accelMode = "raw";
        btnModeRaw.classList.add("active");
        btnModeLinear.classList.remove("active");
      }
      const pr = ORIENTATION_PRESETS.find((x) => x.id === presetSelect.value) ?? ORIENTATION_PRESETS[0];
      applyMatrix(eulerToMatrix(pr.alpha, pr.beta, pr.gamma), { presetId: pr.id, zeroGyro: true });
      syncAccelInputs();
    };

    let stageDragging = false;
    let lastClientX = 0;
    let lastClientY = 0;
    stageEl.onpointerdown = (ev) => {
      ev.preventDefault();
      stopActiveImuPreset();
      stageEl.setPointerCapture(ev.pointerId);
      stageDragging = true;
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
    };
    stageEl.onpointermove = (ev) => {
      if (!stageDragging) return;
      const dx = ev.clientX - lastClientX;
      const dy = ev.clientY - lastClientY;
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      const sens = 0.014;
      const nextMat = ev.shiftKey
        ? applyStageDrag(currentMat, 0, 0, dx * sens)
        : applyStageDrag(currentMat, -dy * sens, dx * sens, 0);
      applyMatrix(nextMat);
    };
    stageEl.onpointerup = () => {
      stageDragging = false;
    };
    stageEl.onpointercancel = () => {
      stageDragging = false;
    };
    stageEl.ondblclick = () => btnResetOrient.click();

    // Hold for 0g weightless free-fall
    const startZeroG = (ev: PointerEvent) => {
      ev.preventDefault();
      stopActiveImuPreset();
      btnZeroG.setPointerCapture(ev.pointerId);
      zeroGHeld = true;
      btnZeroG.classList.add("active");
      emitSensors([0, 0, 0]);
    };
    const endZeroG = () => {
      if (!zeroGHeld) return;
      zeroGHeld = false;
      btnZeroG.classList.remove("active");
      emitSensors([0, 0, 0]);
    };
    btnZeroG.onpointerdown = startZeroG;
    btnZeroG.onpointerup = endZeroG;
    btnZeroG.onpointercancel = endZeroG;

    btnFig8.onclick = () => {
      if (btnFig8.classList.contains("active")) {
        stopActiveImuPreset();
        return;
      }
      stopActiveImuPreset();
      btnFig8.classList.add("active");
      trajStatus.textContent = "figure-8";
      trajStatus.className = "badge ok";
      const baseEuler = matrixToEuler(currentMat);
      const t0 = performance.now();
      imuMotionTimer = window.setInterval(() => {
        const sec = (performance.now() - t0) / 1000;
        const dGamma = Math.sin(sec * 2.1) * 38;
        const dBeta = Math.sin(sec * 4.2) * 26;
        const nextMat = eulerToMatrix(baseEuler.alpha, baseEuler.beta + dBeta, Math.max(-89, Math.min(89, baseEuler.gamma + dGamma)));
        applyMatrix(nextMat);
      }, 25);
    };

    (sidePanel.querySelector("#imu-shake") as HTMLButtonElement).onclick = () => {
      stopActiveImuPreset();
      const prevMode = accelMode;
      if (accelMode !== "linear") setAccelMode("linear");
      const t0 = performance.now();
      const durationMs = 380;
      trajStatus.textContent = "shake";
      trajStatus.className = "badge ok";
      imuMotionTimer = window.setInterval(() => {
        const elapsed = performance.now() - t0;
        if (elapsed >= durationMs) {
          stopActiveImuPreset();
          linearAccel = [0, 0, 0];
          if (prevMode === "raw") {
            setAccelMode("raw");
          } else {
            syncAccelInputs();
            emitSensors([0, 0, 0]);
          }
          return;
        }
        const env = 1 - elapsed / durationMs;
        const ph = (elapsed / 1000) * Math.PI * 2 * 11;
        linearAccel = [Math.sin(ph) * 19 * env, Math.cos(ph * 1.3) * 15 * env, Math.sin(ph * 0.8) * 12 * env];
        syncAccelInputs();
        emitSensors([Math.cos(ph) * 2.8 * env, -Math.sin(ph) * 2.2 * env, Math.sin(ph * 1.5) * 1.8 * env]);
      }, 16);
    };

    trajFile.onchange = async () => {
      const f = trajFile.files?.[0];
      if (!f) return;
      stopActiveImuPreset();
      let samples: ImuSample[] = [];
      try {
        samples = parseImuTrajectory(await f.text());
      } catch {
        trajStatus.textContent = "parse err";
        trajStatus.className = "badge err";
        return;
      }
      if (samples.length === 0) {
        trajStatus.textContent = "0 rows";
        trajStatus.className = "badge warn";
        return;
      }
      const baseTime = samples[0].timeMs;
      const startedAt = performance.now();
      let idx = 0;
      trajStatus.textContent = `0/${samples.length}`;
      trajStatus.className = "badge ok";
      imuMotionTimer = window.setInterval(() => {
        const elapsed = performance.now() - startedAt;
        while (idx + 1 < samples.length && samples[idx + 1].timeMs - baseTime <= elapsed) {
          idx++;
        }
        const s = samples[idx];
        const g: [number, number, number] = s.gyro ?? [0, 0, 0];
        renderReadout(s.accel, g);
        router.sendCmd({ type: "sensor", kind: SensorKind.MICROPIXEL_SENSOR_ACCELERATION, values: [s.accel[0], s.accel[1], s.accel[2], 0] });
        if (s.gyro && p.imu === "6dof") {
          router.sendCmd({
            type: "sensor",
            kind: SensorKind.MICROPIXEL_SENSOR_ANGULAR_VELOCITY,
            values: [s.gyro[0], s.gyro[1], s.gyro[2], 0],
          });
        }
        trajStatus.textContent = `${idx + 1}/${samples.length}`;
        if (idx >= samples.length - 1) {
          stopImuMotion();
          trajStatus.textContent = "done";
          trajStatus.className = "badge";
        }
      }, 20);
    };
  }

  const pwrPct = sidePanel.querySelector("#pwr-pct") as HTMLInputElement | null;
  const pwrUsb = sidePanel.querySelector("#pwr-usb") as HTMLInputElement | null;
  if (pwrPct && pwrUsb) {
    pwrPct.value = String(batteryPercent);
    pwrUsb.checked = batteryCharging;
    (sidePanel.querySelector("#pwr-val") as HTMLElement).textContent = `${batteryPercent}%`;
    const emitPower = () => {
      batteryPercent = Number(pwrPct.value);
      batteryCharging = pwrUsb.checked;
      (sidePanel.querySelector("#pwr-val") as HTMLElement).textContent = `${batteryPercent}%`;
      router.sendCmd({ type: "power", batteryPercent, usbConnected: batteryCharging });
      sysui.setStatusState({ batteryPercent, charging: batteryCharging });
    };
    pwrPct.oninput = emitPower;
    pwrUsb.onchange = emitPower;
  }

  const pwrWifi = sidePanel.querySelector("#pwr-wifi") as HTMLInputElement | null;
  if (pwrWifi) {
    pwrWifi.checked = wifiEnabled;
    pwrWifi.onchange = () => {
      wifiEnabled = pwrWifi.checked;
      sysui.setWifiEnabled(wifiEnabled, wifiEnabled);
      sysui.setStatusState({ wifiConnected: wifiEnabled });
      persistSystemSettings(true);
    };
  }

  const pwrAutoSleep = sidePanel.querySelector("#pwr-autosleep") as HTMLInputElement | null;
  const pwrAutoSleepMin = sidePanel.querySelector("#pwr-autosleep-min") as HTMLSelectElement | null;
  if (pwrAutoSleep && pwrAutoSleepMin) {
    pwrAutoSleep.checked = autoSleepEnabled;
    pwrAutoSleepMin.value = String(autoSleepMinutes);
    pwrAutoSleepMin.disabled = !autoSleepEnabled;
    const syncAutoSleep = () => {
      autoSleepEnabled = pwrAutoSleep.checked;
      autoSleepMinutes = Number(pwrAutoSleepMin.value) || 5;
      pwrAutoSleepMin.disabled = !autoSleepEnabled;
      noteUserActivity();
      sysui.setAutoSleep(autoSleepEnabled, autoSleepMinutes);
      persistSystemSettings(true);
    };
    pwrAutoSleep.onchange = syncAutoSleep;
    pwrAutoSleepMin.onchange = syncAutoSleep;
  }

  const btnPwrSleep = sidePanel.querySelector("#btn-pwr-sleep") as HTMLButtonElement | null;
  if (btnPwrSleep) {
    btnPwrSleep.onclick = () => {
      if (screenOn) {
        enterSleep("Power Key");
      } else {
        wakeScreen();
      }
    };
  }
  const btnPwrReboot = sidePanel.querySelector("#btn-pwr-reboot") as HTMLButtonElement | null;
  if (btnPwrReboot) {
    btnPwrReboot.onclick = () => rebootD1001();
  }

  const gpioLevels = new Map<number, 0 | 1>();
  sidePanel.querySelectorAll<HTMLButtonElement>("[data-gpio]").forEach((btn) => {
    const pin = Number(btn.dataset.gpio);
    btn.onclick = () => {
      const next: 0 | 1 = gpioLevels.get(pin) === 1 ? 0 : 1;
      gpioLevels.set(pin, next);
      btn.style.borderColor = next === 1 ? "var(--green)" : "var(--border)";
      router.sendCmd({ type: "gpio", lineNumber: pin, level: next });
    };
  });

  renderStorageCard();
}

// ---- Render DevTools Drawer (zero overhead when collapsed) ----
function renderDevtools(): void {
  if (devtoolsCollapsed) return;
  if (activeTab === "console") {
    const filtered = logs.filter((l) => logFilterSource === "all" || l.source === logFilterSource);
    devtoolsBody.innerHTML = `
      <div class="row" style="margin-bottom:6px;">
        <div>
          <button class="btn-sm" id="flt-all">All</button>
          <button class="btn-sm" id="flt-app">App</button>
          <button class="btn-sm" id="flt-host">Host</button>
          <button class="btn-sm" id="flt-clear">Clear</button>
        </div>
        <span class="badge">${filtered.length} entries</span>
      </div>
      <div>${filtered
        .slice(-200)
        .map(
          (l) =>
            `<div class="log-line lvl-${l.level}">[${l.sequence}] [${l.source}] ${(l.timestampUs / 1000).toFixed(1)}ms ${escapeHtml(l.message)}</div>`,
        )
        .join("")}</div>
    `;
    devtoolsBody.querySelector("#flt-all")!.addEventListener("click", () => { logFilterSource = "all"; renderDevtools(); });
    devtoolsBody.querySelector("#flt-app")!.addEventListener("click", () => { logFilterSource = "app"; renderDevtools(); });
    devtoolsBody.querySelector("#flt-host")!.addEventListener("click", () => { logFilterSource = "host"; renderDevtools(); });
    devtoolsBody.querySelector("#flt-clear")!.addEventListener("click", () => { logs.length = 0; renderDevtools(); });
    return;
  }
  if (activeTab === "trace") {
    devtoolsBody.innerHTML = traces
      .slice(-150)
      .map(
        (t) =>
          `<div class="log-line">[#${t.sequence}] ${(t.timestampUs / 1000).toFixed(2)}ms ${t.kind} svc=${t.serviceId} op=${t.methodOrEvent} st=${t.status}</div>`,
      )
      .join("") || `<div class="badge">Trace sampling active — interact with app to record ABI calls.</div>`;
    return;
  }
  if (activeTab === "graphics") {
    const g = latestSnapshot?.graphics;
    devtoolsBody.innerHTML = `
      <div class="quota-grid">
        <div class="quota-item"><strong>Mode</strong><div>${g?.mode ?? "none"}</div></div>
        <div class="quota-item"><strong>FPS</strong><div>${g?.fps ?? 0}</div></div>
        <div class="quota-item"><strong>Frames Presented</strong><div>${g?.frameCount ?? 0}</div></div>
        <div class="quota-item"><strong>Last Frame Cost</strong><div>${g ? (g.lastFrameUs / 1000).toFixed(2) : "0"} ms</div></div>
        <div class="quota-item"><strong>Last Damage Regions</strong><div>${g?.lastDamageCount ?? 0}</div></div>
      </div>
    `;
    return;
  }
  const q = latestSnapshot?.quotas;
  const d = latestSnapshot?.lastAppDiagnostic;
  devtoolsBody.innerHTML = `
    <div class="quota-grid">
      <div class="quota-item"><strong>Linear Memory</strong><div>${q ? `${(q.linearMemoryBytes / 1024).toFixed(0)} / ${(q.linearMemoryMaxBytes / 1024).toFixed(0)} KiB` : "-"}</div></div>
      <div class="quota-item"><strong>KV Storage</strong><div>${q ? `${q.kvUsedBytes} / ${q.kvMaxBytes} B (${q.kvKeyCount}/${q.kvMaxKeys} keys)` : "-"}</div></div>
      <div class="quota-item"><strong>Textures</strong><div>${q ? `${q.textureCount} / ${q.textureMaxCount}` : "-"}</div></div>
      <div class="quota-item"><strong>Watchdog Peak</strong><div>${q ? `${q.watchdogPeakMs} / ${q.watchdogLimitMs} ms` : "-"}</div></div>
    </div>
    ${d ? `<div class="card" style="margin-top:8px;border-color:var(--err);"><strong>Last AppDiagnostic (${d.phase} / ${d.code})</strong><div>${escapeHtml(d.detail)}</div></div>` : ""}
    ${latestGpio.length > 0 ? `<div style="margin-top:8px;">GPIO: ${latestGpio.map((x) => `P${x.lineNumber}=${x.value}`).join(" · ")}</div>` : ""}
  `;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// ---- Wire Controls ----
async function launchLoadedPackage(
  pkg: LoadedAppPackage,
  catalogId: string | null = null,
  catalogIndex = -1,
): Promise<void> {
  currentPkg = pkg;
  currentCatalogId = catalogId;
  if (runningCatalogIndex >= 0 && runningCatalogIndex !== catalogIndex) {
    sysui.restoreDefaultCover(runningCatalogIndex);
  }
  runningCatalogIndex = catalogIndex;
  savedSuspendedGuestFrame = null;
  savedGuestFrameForStatus = null;
  suspended = false;
  btnSuspend.textContent = "Suspend";
  btnSuspend.classList.remove("active");
  btnControl.classList.remove("active");
  setLauncherVisible(false);
  if (sysui.isActive()) {
    if (runningCatalogIndex >= 0) {
      void sysui.applyCoverFromPackage(runningCatalogIndex, currentPkg);
    }
    sysui.setRunningApp(runningCatalogIndex);
    sysui.enterForeground();
  }
  presenter.setPerfHud({ visible: perfOverlayEnabled, themeMode: sysuiThemeMode });
  router.setPresenterPaused(false);
  syncUrlParams();
  await router.launchApp(currentPkg);
  emitCurrentImuState?.();
}

async function loadAndRunUrl(
  url: string,
  label: string,
  catalogId: string | null = null,
  catalogIndex = -1,
): Promise<void> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to load ${url}: HTTP ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const pkg = loadAppBuffer(bytes, label);
  await launchLoadedPackage(pkg, catalogId, catalogIndex);
}

async function launchCatalogItem(item: AppCatalogEntry, preloadedPkg?: LoadedAppPackage): Promise<void> {
  const hint = item.packageUrl ?? item.appId;
  const needsImu = hint.includes("gravity-balls") || hint.includes("tilt");
  const isFontBench = hint.includes("font-benchmark");
  const needsClaw4 =
    (needsImu && !currentBoard.peripherals.imu) ||
    (isFontBench && currentBoard.display && currentBoard.display.width === 800 && currentBoard.display.height === 1280);
  if (needsClaw4) {
    currentBoard = getBoardProfile("metalio-claw4");
    boardSelect.value = currentBoard.id;
    router.setBoard(currentBoard);
    await renderBoardShell();
    renderPeripheralsPanel();
    await syncBoardSysUi(false);
    logs.push({
      sequence: logs.length + 1,
      timestampUs: 0,
      level: 2,
      source: "host",
      appId: "",
      message: `${item.title} requires ${needsImu ? "IMU" : "a supported display profile"}; auto-switched board to ${currentBoard.name}.`,
    });
    scheduleDevtoolsRender();
  }
  appSelect.value = item.id;
  const idx = catalogItems.findIndex((a) => a.id === item.id);
  if (preloadedPkg) {
    await launchLoadedPackage(preloadedPkg, item.id, idx);
    return;
  }
  if (item.storedApp) {
    const pkg = loadAppBuffer(item.storedApp.packageBytes, item.storedApp.fileName);
    await launchLoadedPackage(pkg, item.id, idx);
    return;
  }
  if (item.packageUrl) {
    await loadAndRunUrl(item.packageUrl, `${item.id}.mpxsim`, item.id, idx);
  }
}

function returnHome(): void {
  router.terminate();
  router.setPresenterPaused(false);
  if (runningCatalogIndex >= 0) {
    sysui.restoreDefaultCover(runningCatalogIndex);
    sysui.setRunningApp(-1);
  }
  runningCatalogIndex = -1;
  savedSuspendedGuestFrame = null;
  savedGuestFrameForStatus = null;
  currentPkg = null;
  currentCatalogId = null;
  suspended = false;
  btnSuspend.textContent = "Suspend";
  btnSuspend.classList.remove("active");
  btnControl.classList.remove("active");
  presenter.setPerfHud({ visible: false });
  appSelect.value = "";
  statusBadge.textContent = sysui.isActive() ? "hall" : "idle";
  statusBadge.className = "badge";
  fpsPill.textContent = "0 FPS";
  if (sysui.isActive()) {
    sysui.enterHall();
  } else {
    renderLauncher();
    setLauncherVisible(true);
  }
  syncUrlParams();
}

boardSelect.onchange = async () => {
  currentBoard = getBoardProfile(boardSelect.value);
  router.setBoard(currentBoard);
  await renderBoardShell();
  renderPeripheralsPanel();
  syncUrlParams();
  if (currentPkg) {
    await syncBoardSysUi(false);
    setLauncherVisible(false);
    router.setPresenterPaused(false);
    await router.launchApp(currentPkg);
  } else {
    await syncBoardSysUi(true);
  }
};

appSelect.onchange = async () => {
  if (!appSelect.value) {
    returnHome();
    return;
  }
  const match = catalogItems.find((a) => a.id === appSelect.value || a.packageUrl === appSelect.value);
  if (match) {
    await launchCatalogItem(match);
  }
};

btnHome.onclick = () => {
  if (sysui.isActive()) {
    if (!sysui.isShowingUi()) {
      suspendCurrentAppToHall();
    } else if (sysui.isStatusLayerOpen() || sysui.getActivePage() !== SysUiActivePage.HALL) {
      btnControl.classList.remove("active");
      sysui.enterHall();
    }
    return;
  }
  returnHome();
};

btnControl.onclick = () => {
  if (sysui.isActive()) {
    sysui.toggleStatusLayer();
  }
};

fileApp.onchange = async () => {
  const f = fileApp.files?.[0];
  fileApp.value = "";
  if (!f) return;
  try {
    const bytes = new Uint8Array(await f.arrayBuffer());
    await installAndLaunchAppFile(bytes, f.name);
  } catch (err) {
    logs.push({
      sequence: logs.length + 1,
      timestampUs: 0,
      level: 4,
      source: "host",
      appId: "",
      message: `Failed to install ${f.name}: ${err instanceof Error ? err.message : String(err)}`,
    });
    statusBadge.textContent = "install err";
    statusBadge.className = "badge err";
    scheduleDevtoolsRender();
  }
};

fileFont.onchange = async () => {
  const f = fileFont.files?.[0];
  if (!f) return;
  const fontBytes = new Uint8Array(await f.arrayBuffer());
  customFontUploaded = true;
  router.setLanguageFontTtf(fontBytes);
  sysui.installLanguageTtf(fontBytes);
  if (currentPkg && !sysui.isShowingUi()) await router.launchApp(currentPkg);
};

localeSelect.onchange = async () => {
  router.setLocale(localeSelect.value);
  sysui.setLocale(localeSelect.value);
  persistSystemSettings(true);
  if (currentPkg && !sysui.isShowingUi()) await router.launchApp(currentPkg);
};

btnSuspend.onclick = () => {
  if (sysui.isActive() && sysui.isShowingUi() && runningCatalogIndex >= 0 && router.hasActiveWorker() && currentPkg) {
    // Clicking Resume while paused in Hall resumes directly into Foreground
    if (savedSuspendedGuestFrame) {
      presenter.putFullImageData(savedSuspendedGuestFrame);
      savedSuspendedGuestFrame = null;
    }
    sysui.enterForeground();
    presenter.setPerfHud({ visible: perfOverlayEnabled, themeMode: sysuiThemeMode });
    router.setPresenterPaused(false);
    router.sendCmd({ type: "resume" });
    suspended = false;
    btnSuspend.textContent = "Suspend";
    btnSuspend.classList.remove("active");
    statusBadge.textContent = "running";
    statusBadge.className = "badge ok";
    return;
  }
  suspended = !suspended;
  btnSuspend.textContent = suspended ? "Resume" : "Suspend";
  btnSuspend.classList.toggle("active", suspended);
  router.sendCmd({ type: suspended ? "suspend" : "resume" });
};

btnReset.onclick = async () => {
  suspended = false;
  btnSuspend.textContent = "Suspend";
  btnSuspend.classList.remove("active");
  savedSuspendedGuestFrame = null;
  savedGuestFrameForStatus = null;
  if (currentPkg) {
    if (sysui.isActive()) {
      sysui.enterForeground();
    }
    router.setPresenterPaused(false);
    await router.launchApp(currentPkg);
  }
};

btnScreenshot.onclick = async () => {
  const shot = await presenter.capturePngWithHash();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(shot.blob);
  a.download = `micropixel-${currentBoard.id}-${shot.sha256.slice(0, 8)}.png`;
  a.click();
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: "",
    message: `Screenshot saved (${shot.width}x${shot.height}) SHA-256: ${shot.sha256}`,
  });
  if (!devtoolsCollapsed && activeTab === "console") renderDevtools();
};

btnRecord.onclick = async () => {
  if (!presenter.isRecording()) {
    presenter.startRecording();
    btnRecord.textContent = "■ Stop Rec";
    btnRecord.classList.add("recording");
  } else {
    const out = await presenter.stopRecording();
    btnRecord.textContent = "Rec 60fps";
    btnRecord.classList.remove("recording");
    if (out) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(out.blob);
      a.download = `micropixel-${currentBoard.id}-${Date.now()}.${out.ext}`;
      a.click();
    }
  }
};

btnMute.onclick = () => {
  mutedState = btnMute.classList.toggle("active");
  btnMute.textContent = mutedState ? "Unmute" : "Mute";
  router.setVolume(volumePercent, mutedState);
  persistSystemSettings(true);
};

btnPeripherals.onclick = () => {
  const hidden = sidePanel.classList.toggle("hidden");
  btnPeripherals.classList.toggle("active", !hidden);
  scheduleLayoutBoardShell();
};

btnDevtoolsToggle.onclick = () => {
  devtoolsCollapsed = !devtoolsCollapsed;
  devtools.classList.toggle("collapsed", devtoolsCollapsed);
  btnDevtoolsToggle.textContent = devtoolsCollapsed ? "▲ DevTools" : "▼ DevTools";
  router.setTraceEnabled(!devtoolsCollapsed && activeTab === "trace");
  if (devtoolsCollapsed) {
    clearTimeout(devtoolsRenderTimer);
    devtoolsRenderTimer = 0;
    devtoolsRenderPending = false;
  } else {
    router.sendCmd({ type: "request-snapshot" });
    renderDevtools();
  }
  scheduleLayoutBoardShell();
};

devtools.querySelectorAll<HTMLButtonElement>(".tab").forEach((btn) => {
  btn.onclick = () => {
    activeTab = btn.dataset.tab as typeof activeTab;
    devtools.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
    if (devtoolsCollapsed) {
      btnDevtoolsToggle.click();
    } else {
      router.setTraceEnabled(activeTab === "trace");
      renderDevtools();
    }
  };
});

// Keyboard -> standard MicroPixel semantic key mapping
const keyMap: Record<string, number> = {
  ArrowUp: KeyCode.MICROPIXEL_KEY_UP,
  ArrowDown: KeyCode.MICROPIXEL_KEY_DOWN,
  ArrowLeft: KeyCode.MICROPIXEL_KEY_LEFT,
  ArrowRight: KeyCode.MICROPIXEL_KEY_RIGHT,
  Enter: KeyCode.MICROPIXEL_KEY_CONFIRM,
  " ": KeyCode.MICROPIXEL_KEY_CONFIRM,
  Escape: KeyCode.MICROPIXEL_KEY_BACK,
  Backspace: KeyCode.MICROPIXEL_KEY_BACK,
  m: KeyCode.MICROPIXEL_KEY_MENU,
  z: KeyCode.MICROPIXEL_KEY_GAMEPAD_SOUTH,
  x: KeyCode.MICROPIXEL_KEY_GAMEPAD_EAST,
  a: KeyCode.MICROPIXEL_KEY_GAMEPAD_WEST,
  s: KeyCode.MICROPIXEL_KEY_GAMEPAD_NORTH,
};
window.addEventListener("keydown", (ev) => {
  if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLSelectElement) return;
  if (!screenOn || rebooting) return;
  noteUserActivity();
  if (sysui.isActive() && sysui.isShowingUi() && (ev.key === "Escape" || ev.key === "Backspace")) {
    ev.preventDefault();
    sysui.back();
    return;
  }
  const code = keyMap[ev.key];
  if (code !== undefined) {
    ev.preventDefault();
    router.injectKey(code, ev.repeat ? KeyPhase.MICROPIXEL_KEY_REPEAT_PHASE : KeyPhase.MICROPIXEL_KEY_DOWN_PHASE, ev.repeat ? 1 : 0);
  }
});
window.addEventListener("keyup", (ev) => {
  const code = keyMap[ev.key];
  if (code !== undefined) {
    router.injectKey(code, KeyPhase.MICROPIXEL_KEY_UP_PHASE);
  }
});

// Drag & Drop (.wasm, .mpxsim, CJK .ttf/.cbin)
stage.ondragover = (ev) => {
  ev.preventDefault();
  stage.classList.add("drag-over");
};
stage.ondragleave = () => stage.classList.remove("drag-over");
stage.ondrop = async (ev) => {
  ev.preventDefault();
  stage.classList.remove("drag-over");
  const file = ev.dataTransfer?.files?.[0];
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (file.name.endsWith(".ttf") || file.name.endsWith(".cbin")) {
    customFontUploaded = true;
    router.setLanguageFontTtf(bytes);
    sysui.installLanguageTtf(bytes);
    if (currentPkg && !sysui.isShowingUi()) await router.launchApp(currentPkg);
    return;
  }
  try {
    await installAndLaunchAppFile(bytes, file.name);
  } catch (err) {
    logs.push({
      sequence: logs.length + 1,
      timestampUs: 0,
      level: 4,
      source: "host",
      appId: "",
      message: `Failed to install ${file.name}: ${err instanceof Error ? err.message : String(err)}`,
    });
    statusBadge.textContent = "install err";
    statusBadge.className = "badge err";
    scheduleDevtoolsRender();
  }
};

window.addEventListener("resize", () => scheduleLayoutBoardShell());
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => scheduleLayoutBoardShell()).observe(stage);
}

// ---- Bootstrap ----
async function init(): Promise<void> {
  // Restore persisted system settings and user-installed apps from IndexedDB before first render
  const [savedSettings, savedUserApps] = await Promise.all([loadSystemSettings(), listInstalledApps()]);
  const urlLocale = params.get("locale");
  const initialSettings: PersistedSystemSettings = {
    ...savedSettings,
    locale: urlLocale && ["en", "zh-CN", "zh-TW", "ja-JP", "ko-KR"].includes(urlLocale) ? urlLocale : savedSettings.locale,
  };
  installedUserApps = savedUserApps;
  applySystemSettingsToUi(initialSettings);
  settingsLoaded = true;

  await renderBoardShell();
  renderPeripheralsPanel();

  // Discover built-in 11 apps catalog if built into /artifacts/apps/catalog.json
  const requestedApp = params.get("app");
  const appUrl = params.get("appUrl");
  let initialAppMatch: AppCatalogEntry | undefined;
  try {
    const catResp = await fetch("./artifacts/apps/catalog.json");
    if (catResp.ok) {
      const cat = (await catResp.json()) as { apps: BuiltinAppCatalogItem[] };
      builtinCatalogItems = cat.apps;
    }
  } catch {
    // Catalog optional during standalone dev
  }

  refreshCatalogEverywhere(false);
  if (requestedApp) {
    initialAppMatch = catalogItems.find(
      (a) => a.id === requestedApp || a.appId === requestedApp || (a.packageUrl?.includes(requestedApp) ?? false),
    );
  }

  // Auto-sleep idle watchdog for D1001
  window.setInterval(() => {
    if (
      currentBoard.id === "reterminal-d1001" &&
      screenOn &&
      !rebooting &&
      autoSleepEnabled &&
      autoSleepMinutes > 0 &&
      performance.now() - lastUserActivityMs >= autoSleepMinutes * 60_000
    ) {
      enterSleep("Auto-Sleep");
    }
  }, 1000);

  // Activate real LVGL 9.6 D1001 System UI (App Hall, Settings, Control Center) when on reTerminal D1001
  await ensureDefaultCjkFont();
  await syncBoardSysUi(!initialAppMatch && !appUrl);

  if (initialAppMatch) {
    await launchCatalogItem(initialAppMatch);
  } else if (appUrl) {
    await loadAndRunUrl(appUrl, "dev-app.mpxsim");
  }

  // Auto-detect local `sim_bridge.py` / `micropixel sim` server session only on localhost
  const isLocalHost =
    location.hostname === "127.0.0.1" || location.hostname === "localhost" || location.hostname === "[::1]";
  if (isLocalHost) {
    try {
      const sessResp = await fetch("/api/sim/session.json");
    if (sessResp.ok) {
      const sess = (await sessResp.json()) as {
        board?: string;
        hasLocalApp?: boolean;
        localAppUrl?: string | null;
        hasFontPack?: boolean;
        fontPackUrl?: string | null;
        reloadToken?: number;
      };
      if (sess.hasFontPack && sess.fontPackUrl) {
        const fontResp = await fetch(sess.fontPackUrl);
        if (fontResp.ok) router.setLanguageFontTtf(new Uint8Array(await fontResp.arrayBuffer()));
      }
      if (sess.hasLocalApp && sess.localAppUrl && !appUrl) {
        await loadAndRunUrl(sess.localAppUrl, "local-app.mpxsim");
      }
      let lastReloadToken = sess.reloadToken ?? 1;
      let lastSentLogSeq = 0;
      window.setInterval(async () => {
        try {
          const newLogs = logs.filter((e) => e.sequence > lastSentLogSeq);
          if (newLogs.length > 0) lastSentLogSeq = newLogs[newLogs.length - 1].sequence;
          await fetch("/api/sim/bridge/telemetry", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ snapshot: latestSnapshot, logs: newLogs }),
          });
          const pollResp = await fetch("/api/sim/bridge/poll");
          if (!pollResp.ok) return;
          const pollData = (await pollResp.json()) as {
            commands?: Array<{ id: string; type: string; payload: Record<string, unknown> }>;
            reloadToken?: number;
          };
          if (pollData.reloadToken && pollData.reloadToken !== lastReloadToken && sess.localAppUrl) {
            lastReloadToken = pollData.reloadToken;
            await loadAndRunUrl(sess.localAppUrl, "local-app.mpxsim");
          }
          for (const cmd of pollData.commands ?? []) {
            if (cmd.type === "screenshot") {
              const shot = await presenter.capturePngWithHash();
              const buf = new Uint8Array(await shot.blob.arrayBuffer());
              let bin = "";
              for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
              await fetch("/api/sim/bridge/telemetry", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  screenshotPngBase64: btoa(bin),
                  width: shot.width,
                  height: shot.height,
                }),
              });
              await fetch("/api/sim/bridge/respond", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: cmd.id, result: { ok: true, width: shot.width, height: shot.height, sha256: shot.sha256 } }),
              });
            } else if (cmd.type === "input") {
              const ops = (cmd.payload.operations as Array<Record<string, unknown>>) ?? [];
              for (const op of ops) {
                if (op.type === "touch") {
                  const p = op.phase === "down" ? 1 : op.phase === "move" ? 2 : op.phase === "up" ? 3 : 4;
                  router.injectTouch(p, Number(op.id ?? 0), Number(op.x ?? 0), Number(op.y ?? 0), Number(op.pressurePerMille ?? 0));
                } else if (op.type === "key") {
                  const phase = op.phase === "down" ? 1 : op.phase === "repeat" ? 2 : op.phase === "up" ? 3 : 4;
                  const codeMap: Record<string, number> = {
                    up: KeyCode.MICROPIXEL_KEY_UP,
                    down: KeyCode.MICROPIXEL_KEY_DOWN,
                    left: KeyCode.MICROPIXEL_KEY_LEFT,
                    right: KeyCode.MICROPIXEL_KEY_RIGHT,
                    confirm: KeyCode.MICROPIXEL_KEY_CONFIRM,
                    back: KeyCode.MICROPIXEL_KEY_BACK,
                    menu: KeyCode.MICROPIXEL_KEY_MENU,
                  };
                  const code = codeMap[String(op.code ?? "confirm").toLowerCase()] ?? KeyCode.MICROPIXEL_KEY_CONFIRM;
                  router.injectKey(code, phase, Number(op.repeatCount ?? 0));
                }
              }
              await fetch("/api/sim/bridge/respond", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: cmd.id, result: { ok: true, count: ops.length } }),
              });
            }
          }
        } catch {
          // Ignore transient local bridge poll errors
        }
      }, 400);
    }
    } catch {
      // Pure static deployment without local `sim_bridge.py`
    }
  }
}

void init();
