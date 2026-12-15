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
  isCcappArchive,
  isCclpPayload,
  isMpxBundle,
  isStaticTrueTypeFont,
  listBoardProfiles,
  loadAppBuffer,
  parseAppBundleHeader,
  parseLanguagePackBundle,
  type AbiTraceEntry,
  type AppDiagnostic,
  type BoardProfile,
  type HostSnapshot,
  type LoadedAppPackage,
  type LogEntry,
  type PocketImuSample,
} from "@micropixel/sim-core";
import { CanvasPresenter } from "./shell/canvas-presenter.js";
import { HostRouter } from "./shell/host-router.js";
import { PocketLuaRunner } from "./shell/pocket-lua-runner.js";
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
  clearLanguagePacks,
  clearSystemSettings,
  deleteInstalledApp,
  listInstalledApps,
  loadSystemSettings,
  saveInstalledApp,
  saveSystemSettings,
  type PersistedSystemSettings,
  type StoredInstalledApp,
} from "./shell/storage-idb.js";
import { LanguagePackManager, type LanguagePackHostContext } from "./shell/language-pack-manager.js";
import {
  checkPackagerHealth,
  compileToHardwareBundle,
  inferAotTargetFromChip,
  resolvePackagerEndpoint,
  type HardwareAotTarget,
  type PackagerEndpoint,
  type PackagerHealthInfo,
} from "./shell/device-deployer.js";
import { clearWamrcCache } from "./shell/wamrc-browser-compiler.js";
import { SysUiController, type SysUiCatalogApp } from "./shell/sysui-controller.js";
import {
  WebSerialMpx1Client,
  type Mpx1DeviceApp,
  type Mpx1DeviceStatus,
} from "./shell/web-serial-mpx1.js";
import {
  formatHostMessage,
  resolveHostLang,
  type HostMessageKey,
  type HostUiLang,
} from "./ui/i18n.js";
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
  blocks: { icon: "▦", tag: "Game", accent: "#d97706" },
  snake: { icon: "◈", tag: "Game", accent: "#65a30d" },
  "jump-jump": { icon: "▲", tag: "Game", accent: "#0891b2" },
  "maze-evil": { icon: "⬡", tag: "3D", accent: "#dc2626" },
  "tomb-explorer": { icon: "❖", tag: "3D", accent: "#b45309" },
  "gravity-balls": { icon: "◉", tag: "IMU", accent: "#2563eb" },
  tilt: { icon: "◎", tag: "IMU", accent: "#0d6e66" },
  "sdk-demo": { icon: "✦", tag: "Demo", accent: "#0284c7" },
  "chinese-demo": { icon: "文", tag: "i18n", accent: "#be123c" },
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
let cameraSourceMode: "synthetic" | "webcam" = "synthetic";
let webcamStream: MediaStream | null = null;
let webcamVideoEl: HTMLVideoElement | null = null;
let webcamCanvasEl: HTMLCanvasElement | null = null;
let webcamTimer = 0;
let rtcDisplayTimer = 0;
let cameraStatusText = "Synthetic Studio";
let wifiEnabled = DEFAULT_SYSTEM_SETTINGS.wifiEnabled;
let autoSleepEnabled = DEFAULT_SYSTEM_SETTINGS.autoSleepEnabled;
let autoSleepMinutes = DEFAULT_SYSTEM_SETTINGS.autoSleepMinutes;
let lastUserActivityMs = performance.now();
let sleepingSuspendedGuest = false;
let rebooting = false;
let perfOverlayEnabled = DEFAULT_SYSTEM_SETTINGS.perfOverlayEnabled;
let sysuiThemeMode = DEFAULT_SYSTEM_SETTINGS.themeMode;
let deviceLocale = DEFAULT_SYSTEM_SETTINGS.locale;
let packagerUrlSetting = DEFAULT_SYSTEM_SETTINGS.packagerUrl;
let activeLanguageTtfBytes: Uint8Array | null = null;
const languagePackManager = new LanguagePackManager();
let deploySelectedAppId = "";
let deploySelectedTarget: HardwareAotTarget = "riscv32-ilp32f";
let deployAutoStart = true;
let deployBusy = false;
let deployStatusText = "";
let deployStatusKind: "info" | "ok" | "warn" | "err" = "info";
let deployProgressPct = 0;
let packagerHealth: PackagerHealthInfo | null = null;
let currentAdhocAppBytes: { appId: string; title: string; version: string; bytes: Uint8Array } | null = null;
let suspended = false;
let runningCatalogIndex = -1;
let savedGuestFrameForStatus: ImageData | null = null;
let savedSuspendedGuestFrame: ImageData | null = null;
let devtoolsCollapsed = true;
let activeTab: "console" | "trace" | "graphics" | "quotas" | "serial" = "console";
let logFilterSource: "all" | "host" | "app" = "all";
let logSearchQuery = "";
let hostLang: HostUiLang = "en";
const logs: LogEntry[] = [];
const traces: AbiTraceEntry[] = [];
const perfHistory: Array<{ fps: number; frameMs: number; busyPct: number }> = [];
let latestSnapshot: HostSnapshot | null = null;
let latestGpio: Array<{ lineNumber: number; mode: number; value: number; pwmDuty: number }> = [];

// Web Serial MPX1 hardware companion state
let serialDeviceStatus: Mpx1DeviceStatus | null = null;
let serialDeviceApps: Mpx1DeviceApp[] = [];
let serialLogs: string[] = [];
let serialLogSession = "-";
let serialLogSeq = 0;
let serialLogPolling = false;
let serialLogTimer = 0;
let serialCaptureUrl: string | null = null;
let serialCaptureMeta: { width: number; height: number } | null = null;
let serialInstallStatus: string | null = null;
let serialBusy = false;

const serialClient = new WebSerialMpx1Client({
  onRawLine(line) {
    serialLogs.push(line);
    if (serialLogs.length > 400) serialLogs.shift();
    if (!devtoolsCollapsed && activeTab === "serial") scheduleDevtoolsRender();
  },
  onDisconnect() {
    stopSerialLogStream();
    serialDeviceStatus = null;
    serialDeviceApps = [];
    serialInstallStatus = null;
    showToast(t("toastSerialDisconnected"), "info");
    if (!devtoolsCollapsed && activeTab === "serial") renderDevtools();
  },
});

function t(key: HostMessageKey, params?: Record<string, string | number>): string {
  return formatHostMessage(hostLang, key, params);
}

const root = document.getElementById("app")!;
root.innerHTML = `
  <header class="toolbar" role="banner">
    <div class="tb-group tb-brand-group">
      <span class="brand-mark" aria-hidden="true"></span>
      <span id="brand-label" class="brand">MicroPixel Sim</span>
    </div>
    <span class="tb-divider" aria-hidden="true"></span>
    <div class="tb-group tb-target-group">
      <select id="board-select" title="Board Profile" aria-label="Board Profile"></select>
      <select id="app-select" title="Built-in Apps" aria-label="Built-in Apps"><option value="">-- Built-in Apps --</option></select>
    </div>
    <span class="tb-divider" aria-hidden="true"></span>
    <div class="tb-group tb-io-group">
      <label id="lbl-open-app" class="btn" title="Open .wasm, .mpxsim, Pocket Lua .ccapp/.lua, or hardware .bundle.bin">
        <span id="lbl-open-app-text">Open App</span>
        <input id="file-app" type="file" accept=".wasm,.mpxsim,.ccapp,.lua,.zip,.bin,.mpk" hidden />
      </label>
      <button id="btn-deploy" class="btn-primary-action" title="Compile AOT bundle and deploy simulated app directly to USB MicroPixel hardware">Deploy</button>
      <label id="lbl-cjk-font" class="btn" title="Override system language font with a local .bundle.bin or .ttf file">
        <span id="lbl-cjk-font-text">Font Pack</span>
        <input id="file-font" type="file" accept=".ttf,.bin" hidden />
      </label>
    </div>
    <span class="tb-divider" aria-hidden="true"></span>
    <div class="tb-group tb-device-group">
      <button id="btn-home" title="Return to App Hall (suspends running app on D1001)">Home</button>
      <button id="btn-control" title="Toggle D1001 Control Center (or swipe down from top edge)" hidden>Control</button>
      <button id="btn-suspend">Suspend</button>
      <button id="btn-reset">Reset</button>
      <button id="btn-screenshot">PNG</button>
      <button id="btn-record">Rec 60fps</button>
      <button id="btn-mute">Mute</button>
    </div>
    <div class="tb-group tb-utility-group">
      <select id="locale-select" title="Simulator UI Language" aria-label="Simulator UI Language">
        <option value="en">English</option>
        <option value="zh-CN">简体中文</option>
      </select>
      <button id="btn-peripherals" class="active">Peripherals</button>
      <button id="btn-help" class="btn-icon" title="Shortcuts & Gestures (?)" aria-label="Shortcuts & Gestures">?</button>
      <div class="tb-status-cluster">
        <span id="mode-badge" class="badge">init</span>
        <span id="status-badge" class="badge">idle</span>
      </div>
    </div>
  </header>
  <div id="bridge-banner" class="bridge-banner hidden" role="status" aria-live="polite"></div>
  <main class="workspace">
    <section id="stage" class="stage" data-drag-label="Drop .wasm / .mpxsim to install, or .ttf / .cbin CJK font">
      <div id="device-shell" class="device-shell"></div>
      <div id="toast-container" class="toast-container" aria-live="polite"></div>
    </section>
    <aside id="side-panel" class="side-panel"></aside>
  </main>
  <section id="devtools" class="devtools collapsed">
    <div id="devtools-resizer" class="devtools-resizer" aria-hidden="true"></div>
    <div class="devtools-header">
      <button id="btn-devtools-toggle" class="btn-sm dt-toggle-btn">▲ DevTools</button>
      <div class="dt-tabs" role="tablist">
        <button class="tab active" data-tab="console" role="tab">Console</button>
        <button class="tab" data-tab="trace" role="tab">ABI Trace</button>
        <button class="tab" data-tab="graphics" role="tab">Graphics & Perf</button>
        <button class="tab" data-tab="quotas" role="tab">Quotas & Diag</button>
        <button class="tab" data-tab="serial" role="tab">USB Device</button>
      </div>
      <span id="fps-pill" class="badge fps-pill">0 FPS</span>
    </div>
    <div id="devtools-body" class="devtools-body"></div>
  </section>
  <div id="help-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="help-modal-title">
    <div class="modal-card">
      <div class="modal-header">
        <h3 id="help-modal-title">Shortcuts & Device Gestures</h3>
        <button id="btn-help-close" class="btn-sm" type="button">Close</button>
      </div>
      <div id="help-modal-body" class="modal-body"></div>
    </div>
  </div>
  <div id="deploy-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="deploy-modal-title">
    <div class="modal-card modal-card--wide">
      <div class="modal-header">
        <h3 id="deploy-modal-title">Deploy to Real Hardware</h3>
        <button id="btn-deploy-close" class="btn-sm" type="button">Close</button>
      </div>
      <div id="deploy-modal-body" class="modal-body"></div>
    </div>
  </div>
`;

const brandLabel = document.getElementById("brand-label") as HTMLSpanElement;
const boardSelect = document.getElementById("board-select") as HTMLSelectElement;
const appSelect = document.getElementById("app-select") as HTMLSelectElement;
const lblOpenApp = document.getElementById("lbl-open-app") as HTMLLabelElement;
const lblOpenAppText = document.getElementById("lbl-open-app-text") as HTMLSpanElement;
const btnDeploy = document.getElementById("btn-deploy") as HTMLButtonElement;
const lblCjkFont = document.getElementById("lbl-cjk-font") as HTMLLabelElement;
const lblCjkFontText = document.getElementById("lbl-cjk-font-text") as HTMLSpanElement;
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
const btnHelp = document.getElementById("btn-help") as HTMLButtonElement;
const modeBadge = document.getElementById("mode-badge") as HTMLSpanElement;
const statusBadge = document.getElementById("status-badge") as HTMLSpanElement;
const stage = document.getElementById("stage") as HTMLElement;
const toastContainer = document.getElementById("toast-container") as HTMLElement;
const bridgeBanner = document.getElementById("bridge-banner") as HTMLElement;

type BridgeBannerMode = "hidden" | "building" | "iterating" | "error" | "disconnected" | "ready";
let bridgeBannerMode: BridgeBannerMode = "hidden";
let bridgeBannerDetail = "";
let bridgeBannerDismissedReady = false;
let lastRenderedBridgeBannerKey = "";

function renderBridgeBanner(force = false): void {
  const mode = bridgeBannerMode;
  const renderKey = `${mode}:${hostLang}:${bridgeBannerDetail}`;
  if (!force && renderKey === lastRenderedBridgeBannerKey) return;
  lastRenderedBridgeBannerKey = renderKey;

  if (mode === "hidden") {
    bridgeBanner.className = "bridge-banner hidden";
    bridgeBanner.innerHTML = "";
    return;
  }

  let message = "";
  if (mode === "building") {
    message = t("bridgeAgentBuilding");
  } else if (mode === "iterating") {
    message = t("bridgeAgentIterating");
  } else if (mode === "error") {
    message = t("bridgeBuildError", { err: bridgeBannerDetail || "Build failed" });
  } else if (mode === "disconnected") {
    message = t("bridgeDisconnected");
  } else {
    message = t("bridgeReady");
  }

  bridgeBanner.className = `bridge-banner state-${mode}`;
  bridgeBanner.innerHTML = "";

  const dot = document.createElement("span");
  dot.className = "bridge-banner-dot";
  const textEl = document.createElement("span");
  textEl.className = "bridge-banner-text";
  textEl.textContent = message;
  textEl.title = message;

  const actions = document.createElement("div");
  actions.className = "bridge-banner-actions";

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "bridge-banner-btn";
  refreshBtn.textContent = t("bridgeRefresh");
  refreshBtn.onclick = () => window.location.reload();
  actions.appendChild(refreshBtn);

  if (mode === "ready") {
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "bridge-banner-dismiss";
    dismissBtn.textContent = "×";
    dismissBtn.title = t("bridgeDismiss");
    dismissBtn.setAttribute("aria-label", t("bridgeDismiss"));
    dismissBtn.onclick = () => {
      bridgeBannerDismissedReady = true;
      bridgeBannerMode = "hidden";
      renderBridgeBanner(true);
    };
    actions.appendChild(dismissBtn);
  }

  bridgeBanner.append(dot, textEl, actions);
}

function setBridgeBannerState(mode: BridgeBannerMode, detail = ""): void {
  bridgeBannerMode = mode;
  bridgeBannerDetail = detail;
  renderBridgeBanner();
}
const deviceShell = document.getElementById("device-shell") as HTMLElement;
const sidePanel = document.getElementById("side-panel") as HTMLElement;
const devtools = document.getElementById("devtools") as HTMLElement;
const devtoolsBody = document.getElementById("devtools-body") as HTMLElement;
const btnDevtoolsToggle = document.getElementById("btn-devtools-toggle") as HTMLButtonElement;
const fpsPill = document.getElementById("fps-pill") as HTMLSpanElement;
const helpModal = document.getElementById("help-modal") as HTMLElement;
const helpModalTitle = document.getElementById("help-modal-title") as HTMLElement;
const helpModalBody = document.getElementById("help-modal-body") as HTMLElement;
const btnHelpClose = document.getElementById("btn-help-close") as HTMLButtonElement;
const deployModal = document.getElementById("deploy-modal") as HTMLElement;
const deployModalTitle = document.getElementById("deploy-modal-title") as HTMLElement;
const deployModalBody = document.getElementById("deploy-modal-body") as HTMLElement;
const btnDeployClose = document.getElementById("btn-deploy-close") as HTMLButtonElement;

function showToast(
  message: string,
  kind: "info" | "ok" | "warn" | "err" = "info",
  action?: { label: string; onClick: () => void },
): void {
  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  const msgSpan = document.createElement("span");
  msgSpan.className = "toast-msg";
  msgSpan.textContent = message;
  el.appendChild(msgSpan);
  if (action) {
    const actBtn = document.createElement("button");
    actBtn.type = "button";
    actBtn.className = "toast-action";
    actBtn.textContent = action.label;
    actBtn.onclick = () => {
      el.remove();
      action.onClick();
    };
    el.appendChild(actBtn);
  }
  toastContainer.appendChild(el);
  while (toastContainer.children.length > 3) {
    toastContainer.firstElementChild?.remove();
  }
  window.setTimeout(() => {
    el.classList.add("leaving");
    window.setTimeout(() => el.remove(), 220);
  }, action ? 5200 : 3200);
}

function renderHelpModal(): void {
  helpModalTitle.textContent = t("helpHeading");
  btnHelpClose.textContent = t("helpClose");
  helpModalBody.innerHTML = `
    <div class="help-section">
      <h4>${escapeHtml(t("helpSectionGestures"))}</h4>
      <ul>
        <li>${escapeHtml(t("helpGestureControl"))}</li>
        <li>${escapeHtml(t("helpGestureSuspend"))}</li>
        <li>${escapeHtml(t("helpGestureLongPress"))}</li>
        <li>${escapeHtml(t("helpGesturePowerShort"))}</li>
        <li>${escapeHtml(t("helpGesturePowerLong"))}</li>
      </ul>
    </div>
    <div class="help-section">
      <h4>${escapeHtml(t("helpSectionKeys"))}</h4>
      <ul>
        <li>${escapeHtml(t("helpKeyArrows"))}</li>
        <li>${escapeHtml(t("helpKeyConfirm"))}</li>
        <li>${escapeHtml(t("helpKeyBack"))}</li>
        <li>${escapeHtml(t("helpKeyMenu"))}</li>
        <li>${escapeHtml(t("helpKeyGamepad"))}</li>
      </ul>
    </div>
    <div class="help-section">
      <h4>${escapeHtml(t("helpSectionFiles"))}</h4>
      <p>${escapeHtml(t("helpFilesDesc"))}</p>
    </div>
  `;
}

function setHelpModalVisible(visible: boolean): void {
  if (visible) renderHelpModal();
  helpModal.classList.toggle("hidden", !visible);
}

btnHelp.onclick = () => setHelpModalVisible(true);
btnHelpClose.onclick = () => setHelpModalVisible(false);
helpModal.onclick = (ev) => {
  if (ev.target === helpModal) setHelpModalVisible(false);
};

function getActivePackagerEndpoint(target: HardwareAotTarget = deploySelectedTarget): PackagerEndpoint {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  return resolvePackagerEndpoint({
    target,
    queryParam: params.get("packagerUrl"),
    savedUrl: packagerUrlSetting,
    envUrl: env.VITE_PACKAGER_URL ?? "",
    wamrcQueryParam: params.get("wamrcUrl"),
    wamrcEnvUrl: env.VITE_WAMRC_URL ?? "",
    pageHref: location.href,
    hostname: location.hostname,
  });
}

let stagedHardwareBundle: {
  fileName: string;
  appId: string;
  title: string;
  version: string;
  target: HardwareAotTarget | "unknown";
  bytes: Uint8Array;
} | null = null;

function tryParseHardwareAppBundle(bytes: Uint8Array): ReturnType<typeof parseAppBundleHeader> | null {
  if (!isMpxBundle(bytes)) return null;
  try {
    return parseAppBundleHeader(bytes);
  } catch {
    return null;
  }
}

function stageHardwareAppBundle(
  bytes: Uint8Array,
  fileName: string,
  parsed: ReturnType<typeof parseAppBundleHeader>,
  options?: { quietToast?: boolean },
): void {
  stagedHardwareBundle = {
    fileName,
    appId: parsed.appId,
    title: parsed.title,
    version: parsed.version,
    target: parsed.target,
    bytes: bytes.slice(),
  };
  deploySelectedAppId = "__staged_bundle__";
  if (!serialClient.isConnected() && (parsed.target === "riscv32-ilp32f" || parsed.target === "xtensa")) {
    deploySelectedTarget = parsed.target;
  }
  const kib = Math.max(1, Math.round(bytes.byteLength / 1024));
  deployProgressPct = 0;
  deployStatusKind = "info";
  deployStatusText = t("deployStagedBundleReady", {
    name: fileName,
    kib,
    target: parsed.target,
  });
  setDeployModalVisible(true, "__staged_bundle__");
  if (!options?.quietToast) {
    showToast(t("deployStagedBundleToast", { title: parsed.title, target: parsed.target }), "info");
  }
}

async function resolveDeployAppSource(
  appKey: string,
): Promise<{ appId: string; title: string; version: string; rawBytes: Uint8Array } | null> {
  if (appKey === "__staged_bundle__" && stagedHardwareBundle) {
    return {
      appId: stagedHardwareBundle.appId,
      title: stagedHardwareBundle.title,
      version: stagedHardwareBundle.version,
      rawBytes: stagedHardwareBundle.bytes,
    };
  }
  if (appKey === "__adhoc__" && currentAdhocAppBytes) {
    return {
      appId: currentAdhocAppBytes.appId,
      title: currentAdhocAppBytes.title,
      version: currentAdhocAppBytes.version,
      rawBytes: currentAdhocAppBytes.bytes,
    };
  }
  const entry = catalogItems.find((a) => a.id === appKey || a.appId === appKey);
  if (!entry) return null;
  if (entry.storedApp) {
    return {
      appId: entry.appId,
      title: entry.title,
      version: entry.version,
      rawBytes: entry.storedApp.packageBytes,
    };
  }
  if (entry.packageUrl) {
    const resp = await fetch(entry.packageUrl);
    if (!resp.ok) throw new Error(`Failed to load ${entry.packageUrl}: HTTP ${resp.status}`);
    return {
      appId: entry.appId,
      title: entry.title,
      version: entry.version,
      rawBytes: new Uint8Array(await resp.arrayBuffer()),
    };
  }
  return null;
}

async function refreshPackagerHealth(): Promise<void> {
  packagerHealth = await checkPackagerHealth(getActivePackagerEndpoint());
  if (!deployModal.classList.contains("hidden")) renderDeployModal();
}

async function connectUsbFromDeploy(): Promise<boolean> {
  if (serialClient.isConnected()) return true;
  if (!WebSerialMpx1Client.isSupported()) {
    throw new Error(t("serialUnsupported"));
  }
  serialBusy = true;
  try {
    await serialClient.connect(115200);
    serialDeviceStatus = await serialClient.getDeviceStatus();
    serialDeviceApps = await serialClient.listAllApps();
    deploySelectedTarget = inferAotTargetFromChip(serialDeviceStatus.chip, currentBoard.id);
    showToast(t("toastSerialConnected", { board: serialDeviceStatus.board }), "ok");
    if (!devtoolsCollapsed && activeTab === "serial") renderDevtools();
    return true;
  } catch (err) {
    await serialClient.disconnect();
    throw err;
  } finally {
    serialBusy = false;
  }
}

async function runDeployAction(mode: "flash" | "export"): Promise<void> {
  if (deployBusy) return;
  const appKey = deploySelectedAppId || currentCatalogId || catalogItems[0]?.id || "";
  if (!appKey) {
    deployStatusKind = "err";
    deployStatusText = t("deployNoApps");
    renderDeployModal();
    return;
  }

  deployBusy = true;
  deployProgressPct = 5;
  deployStatusKind = "info";
  try {
    if (mode === "flash" && !serialClient.isConnected()) {
      deployStatusText = t("serialConnect") + "…";
      renderDeployModal();
      await connectUsbFromDeploy();
    }

    const target: HardwareAotTarget =
      mode === "flash" && serialDeviceStatus
        ? inferAotTargetFromChip(serialDeviceStatus.chip, currentBoard.id)
        : deploySelectedTarget;
    deploySelectedTarget = target;

    const source = await resolveDeployAppSource(appKey);
    if (!source) {
      throw new Error(t("deployNoApps"));
    }

    const endpoint = getActivePackagerEndpoint(target);
    deployStatusText = isMpxBundle(source.rawBytes)
      ? t("deployStageVerifyingBundle", { appId: source.appId })
      : endpoint.mode === "browser-wasm"
        ? t("deployStageCompilingBrowser", { target })
        : t("deployStageCompiling", { target });
    deployProgressPct = 15;
    renderDeployModal();

    const compiled = await compileToHardwareBundle({
      rawBytes: source.rawBytes,
      appId: source.appId,
      title: source.title,
      version: source.version,
      target,
      endpoint,
      onWamrcProgress: (prog) => {
        if (prog.stage === "downloading") {
          const loadedMib = ((prog.loaded ?? 0) / (1024 * 1024)).toFixed(1);
          if (prog.total && prog.total > 0 && prog.pct !== undefined) {
            const totalMib = (prog.total / (1024 * 1024)).toFixed(1);
            deployStatusText = t("deployStageDownloadingWamrc", {
              loaded: loadedMib,
              total: totalMib,
              pct: prog.pct,
            });
            deployProgressPct = 10 + Math.round((prog.pct * 20) / 100);
          } else {
            deployStatusText = t("deployStageDownloadingWamrcUnknown", { loaded: loadedMib });
            deployProgressPct = 18;
          }
        } else if (prog.stage === "cache-hit") {
          deployStatusText = t("deployStageCacheHit");
          deployProgressPct = 28;
        } else if (prog.stage === "instantiating") {
          deployStatusText = t("deployStageInstantiating");
          deployProgressPct = 30;
        } else if (prog.stage === "compiling") {
          deployStatusText = t("deployStageCompilingBrowser", { target });
          deployProgressPct = 32;
        }
        renderDeployModal();
      },
    });
    if (compiled.compiledInBrowser) {
      void refreshPackagerHealth();
    }
    const sizeKib = Math.max(1, Math.round(compiled.bundleBytes.byteLength / 1024));

    if (mode === "export") {
      const fileName = `${compiled.appId}-${compiled.version}-${compiled.target}.bundle.bin`;
      const blob = new Blob([compiled.bundleBytes as BlobPart], { type: "application/vnd.micropixel.app" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      deployProgressPct = 100;
      deployStatusKind = "ok";
      deployStatusText = t("deployExported", { name: fileName, kib: sizeKib });
      showToast(deployStatusText, "ok");
      return;
    }

    // Flash directly to connected USB hardware via MPX1 protocol
    deployProgressPct = 35;
    deployStatusText = t("deployStageFlashing", { appId: compiled.appId, pct: 0 });
    renderDeployModal();

    await serialClient.installMpk(compiled.appId, compiled.bundleBytes, (pct) => {
      deployProgressPct = 35 + Math.round((pct * 55) / 100);
      deployStatusText = t("deployStageFlashing", { appId: compiled.appId, pct });
      renderDeployModal();
    });

    if (deployAutoStart) {
      deployProgressPct = 95;
      deployStatusText = t("deployStageStarting", { appId: compiled.appId });
      renderDeployModal();
      await serialClient.startApp(compiled.appId);
    }

    serialDeviceStatus = await serialClient.getDeviceStatus();
    serialDeviceApps = await serialClient.listAllApps();
    if (!devtoolsCollapsed && activeTab === "serial") renderDevtools();

    deployProgressPct = 100;
    deployStatusKind = "ok";
    deployStatusText = t("deployStageDone", {
      appId: compiled.appId,
      kib: sizeKib,
      board: serialDeviceStatus?.board || target,
    });
    showToast(deployStatusText, "ok");
  } catch (err) {
    deployStatusKind = "err";
    deployStatusText = err instanceof Error ? err.message : String(err);
    showToast(deployStatusText, "err");
  } finally {
    deployBusy = false;
    renderDeployModal();
  }
}

function renderDeployModal(): void {
  deployModalTitle.textContent = t("deployTitle");
  btnDeployClose.textContent = t("helpClose");

  const connected = serialClient.isConnected();
  const webSerialSupported = WebSerialMpx1Client.isSupported();
  const endpoint = getActivePackagerEndpoint();

  if (!deploySelectedAppId) {
    deploySelectedAppId =
      (stagedHardwareBundle ? "__staged_bundle__" : "") ||
      currentCatalogId ||
      (currentAdhocAppBytes ? "__adhoc__" : "") ||
      catalogItems[0]?.id ||
      "";
  }
  const isStagedBundleSelected = Boolean(deploySelectedAppId === "__staged_bundle__" && stagedHardwareBundle);
  if (connected && serialDeviceStatus) {
    deploySelectedTarget = inferAotTargetFromChip(serialDeviceStatus.chip, currentBoard.id);
  } else if (
    isStagedBundleSelected &&
    stagedHardwareBundle &&
    (stagedHardwareBundle.target === "riscv32-ilp32f" || stagedHardwareBundle.target === "xtensa")
  ) {
    deploySelectedTarget = stagedHardwareBundle.target;
  }

  const appOptionsHtml = [
    ...(stagedHardwareBundle
      ? [
          `<option value="__staged_bundle__" ${deploySelectedAppId === "__staged_bundle__" ? "selected" : ""}>${escapeHtml(
            t("deployStagedBundleOption", {
              title: stagedHardwareBundle.title,
              appId: stagedHardwareBundle.appId,
              version: stagedHardwareBundle.version,
              target: stagedHardwareBundle.target,
            }),
          )}</option>`,
        ]
      : []),
    ...(currentAdhocAppBytes
      ? [
          `<option value="__adhoc__" ${deploySelectedAppId === "__adhoc__" ? "selected" : ""}>${escapeHtml(
            `${currentAdhocAppBytes.title} (${currentAdhocAppBytes.appId})`,
          )}</option>`,
        ]
      : []),
    ...catalogItems.map(
      (item) =>
        `<option value="${escapeHtml(item.id)}" ${deploySelectedAppId === item.id ? "selected" : ""}>${escapeHtml(
          `${item.title} (${item.appId} v${item.version})`,
        )}</option>`,
    ),
  ].join("");

  const packagerPill = packagerHealth?.browserWasm
    ? `<span class="badge ok">${escapeHtml(
        packagerHealth.browserWasm.cached
          ? t("deployCompilerBrowserCached", {
              mib: (packagerHealth.browserWasm.cachedBytes / (1024 * 1024)).toFixed(1),
            })
          : t("deployCompilerBrowserLazy"),
      )}</span>`
    : packagerHealth?.reachable && packagerHealth.targets.length > 0
      ? `<span class="badge ok">${escapeHtml(
          t("deployPackagerReady", {
            endpoint: packagerHealth.endpointUrl,
            targets: packagerHealth.targets.join(", "),
          }),
        )}</span>`
      : `<span class="badge warn">${escapeHtml(
          t("deployPackagerUnavailable", {
            detail: packagerHealth?.detail || (endpoint.mode === "unconfigured" ? "URL not set" : "checking…"),
          }),
        )}</span>`;
  const showClearCacheBtn = Boolean(packagerHealth?.browserWasm?.cached);

  deployModalBody.innerHTML = `
    <div class="deploy-field">
      <label class="deploy-label" for="deploy-app-select">${escapeHtml(t("deployAppLabel"))}</label>
      <div class="deploy-row">
        <select id="deploy-app-select" class="deploy-select" ${deployBusy ? "disabled" : ""}>
          ${appOptionsHtml || `<option value="">${escapeHtml(t("deployNoApps"))}</option>`}
        </select>
        <label class="btn-sm deploy-file-btn ${deployBusy ? "disabled" : ""}" title="${escapeHtml(t("deployImportBundleTitle"))}">
          <span>${escapeHtml(t("deployImportBundle"))}</span>
          <input id="inp-deploy-bundle" type="file" accept=".bin,.mpk" hidden ${deployBusy ? "disabled" : ""} />
        </label>
      </div>
    </div>

    <div class="deploy-field">
      <label class="deploy-label">${escapeHtml(t("deployUsbLabel"))}</label>
      <div class="deploy-row">
        <span class="badge ${connected ? "ok" : ""}">
          ${escapeHtml(
            connected && serialDeviceStatus
              ? t("deployUsbConnected", { board: serialDeviceStatus.board, chip: serialDeviceStatus.chip })
              : webSerialSupported
                ? t("deployUsbDisconnected")
                : t("serialUnsupported"),
          )}
        </span>
        ${
          webSerialSupported
            ? `<button id="btn-deploy-usb" class="btn-sm ${connected ? "danger" : ""}" type="button" ${deployBusy ? "disabled" : ""}>${escapeHtml(
                connected ? t("serialDisconnect") : t("serialConnect"),
              )}</button>`
            : ""
        }
      </div>
    </div>

    <div class="deploy-field">
      <label class="deploy-label" for="deploy-target-select">${escapeHtml(t("deployTargetLabel"))}</label>
      <select id="deploy-target-select" class="deploy-select" ${deployBusy || connected || isStagedBundleSelected ? "disabled" : ""}>
        <option value="riscv32-ilp32f" ${deploySelectedTarget === "riscv32-ilp32f" ? "selected" : ""}>${escapeHtml(t("deployTargetRiscv"))}</option>
        <option value="xtensa" ${deploySelectedTarget === "xtensa" ? "selected" : ""}>${escapeHtml(t("deployTargetXtensa"))}</option>
      </select>
    </div>

    <label class="deploy-check">
      <input id="chk-deploy-autostart" type="checkbox" ${deployAutoStart ? "checked" : ""} ${deployBusy ? "disabled" : ""} />
      <span>${escapeHtml(t("deployAutoStart"))}</span>
    </label>

    ${
      deployStatusText
        ? `
      <div class="deploy-status ${deployStatusKind}">
        <div>${escapeHtml(deployStatusText)}</div>
        ${
          deployBusy || deployProgressPct > 0
            ? `<div class="deploy-progress-track"><div class="deploy-progress-fill" style="width:${deployProgressPct}%"></div></div>`
            : ""
        }
      </div>
    `
        : ""
    }

    <div class="deploy-actions">
      <button id="btn-deploy-flash" class="btn-primary" type="button" ${deployBusy || !webSerialSupported ? "disabled" : ""}>
        ${escapeHtml(isStagedBundleSelected ? t("deployBtnFlashBundle") : t("deployBtnFlash"))}
      </button>
      <button id="btn-deploy-export" class="btn-sm" type="button" title="${escapeHtml(t("deployBtnExportTitle"))}" ${deployBusy || isStagedBundleSelected ? "disabled" : ""}>
        ${escapeHtml(t("deployBtnExport"))}
      </button>
    </div>

    <details class="deploy-packager-details" ${packagerHealth && !packagerHealth.reachable ? "open" : ""}>
      <summary class="deploy-packager-summary">
        <span>${escapeHtml(t("deployPackagerLabel"))}</span>
        ${packagerPill}
      </summary>
      <div class="deploy-row" style="margin-top:8px;">
        <input id="inp-packager-url" class="deploy-input" type="url" value="${escapeHtml(packagerUrlSetting)}" placeholder="${escapeHtml(t("deployPackagerPlaceholder"))}" ${deployBusy ? "disabled" : ""} />
        <button id="btn-packager-save" class="btn-sm" type="button" ${deployBusy ? "disabled" : ""}>${escapeHtml(t("deployPackagerSave"))}</button>
        ${
          showClearCacheBtn
            ? `<button id="btn-wamrc-clear-cache" class="btn-sm" type="button" ${deployBusy ? "disabled" : ""}>${escapeHtml(t("deployCompilerClearCache"))}</button>`
            : ""
        }
      </div>
    </details>
  `;

  deployModalBody.querySelector("#deploy-app-select")?.addEventListener("change", (ev) => {
    deploySelectedAppId = (ev.target as HTMLSelectElement).value;
    renderDeployModal();
  });
  deployModalBody.querySelector("#inp-deploy-bundle")?.addEventListener("change", async (ev) => {
    const inp = ev.target as HTMLInputElement;
    const f = inp.files?.[0];
    inp.value = "";
    if (!f) return;
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const parsed = parseAppBundleHeader(bytes);
      stageHardwareAppBundle(bytes, f.name, parsed, { quietToast: true });
    } catch (err) {
      deployStatusKind = "err";
      deployStatusText = t("deployInvalidBundle", {
        name: f.name,
        err: err instanceof Error ? err.message : String(err),
      });
      showToast(deployStatusText, "err");
      renderDeployModal();
    }
  });
  deployModalBody.querySelector("#deploy-target-select")?.addEventListener("change", (ev) => {
    deploySelectedTarget = (ev.target as HTMLSelectElement).value as HardwareAotTarget;
    void refreshPackagerHealth();
  });
  deployModalBody.querySelector("#chk-deploy-autostart")?.addEventListener("change", (ev) => {
    deployAutoStart = (ev.target as HTMLInputElement).checked;
  });
  deployModalBody.querySelector("#btn-deploy-usb")?.addEventListener("click", async () => {
    if (serialClient.isConnected()) {
      stopSerialLogStream();
      await serialClient.disconnect();
      serialDeviceStatus = null;
      serialDeviceApps = [];
      renderDeployModal();
      return;
    }
    try {
      await connectUsbFromDeploy();
    } catch (err) {
      deployStatusKind = "err";
      deployStatusText = err instanceof Error ? err.message : String(err);
      showToast(deployStatusText, "err");
    }
    renderDeployModal();
    void refreshPackagerHealth();
  });
  deployModalBody.querySelector("#btn-deploy-flash")?.addEventListener("click", () => void runDeployAction("flash"));
  deployModalBody.querySelector("#btn-deploy-export")?.addEventListener("click", () => void runDeployAction("export"));
  deployModalBody.querySelector("#btn-packager-save")?.addEventListener("click", () => {
    const inp = deployModalBody.querySelector("#inp-packager-url") as HTMLInputElement | null;
    packagerUrlSetting = (inp?.value ?? "").trim().replace(/\/+$/, "");
    persistSystemSettings(true);
    void refreshPackagerHealth();
  });
  deployModalBody.querySelector("#btn-wamrc-clear-cache")?.addEventListener("click", async () => {
    await clearWamrcCache();
    showToast(t("deployCacheCleared"), "info");
    void refreshPackagerHealth();
  });
}

function setDeployModalVisible(visible: boolean, preferredAppId?: string): void {
  if (visible) {
    deploySelectedAppId =
      preferredAppId ||
      currentCatalogId ||
      (currentAdhocAppBytes ? "__adhoc__" : "") ||
      deploySelectedAppId ||
      (stagedHardwareBundle ? "__staged_bundle__" : "") ||
      catalogItems[0]?.id ||
      "";
    if (serialDeviceStatus) {
      deploySelectedTarget = inferAotTargetFromChip(serialDeviceStatus.chip, currentBoard.id);
    } else if (
      deploySelectedAppId === "__staged_bundle__" &&
      stagedHardwareBundle &&
      (stagedHardwareBundle.target === "riscv32-ilp32f" || stagedHardwareBundle.target === "xtensa")
    ) {
      deploySelectedTarget = stagedHardwareBundle.target;
    } else {
      deploySelectedTarget = inferAotTargetFromChip(null, currentBoard.id);
    }
    renderDeployModal();
    void refreshPackagerHealth();
  }
  deployModal.classList.toggle("hidden", !visible);
}

btnDeploy.onclick = () => setDeployModalVisible(true);
btnDeployClose.onclick = () => {
  if (!deployBusy) setDeployModalVisible(false);
};
deployModal.onclick = (ev) => {
  if (ev.target === deployModal && !deployBusy) setDeployModalVisible(false);
};

function applyHostI18n(rerenderPanels = true): void {
  hostLang = resolveHostLang(localeSelect.value || "en");
  document.documentElement.lang = hostLang === "zh" ? "zh-CN" : "en";
  brandLabel.textContent = t("brand");
  boardSelect.title = t("boardTitle");
  appSelect.title = t("appsTitle");
  lblOpenApp.title = t("openAppTitle");
  lblOpenAppText.textContent = t("openApp");
  btnDeploy.textContent = t("deployDevice");
  btnDeploy.title = t("deployDeviceTitle");
  lblCjkFont.title = t("cjkFontTitle");
  lblCjkFontText.textContent = t("cjkFont");
  localeSelect.title = t("localeTitle");
  btnHome.textContent = t("home");
  btnHome.title = t("homeTitle");
  btnControl.textContent = t("control");
  btnControl.title = t("controlTitle");
  btnSuspend.textContent = suspended ? t("resume") : t("suspend");
  btnReset.textContent = t("reset");
  btnScreenshot.textContent = t("screenshot");
  btnRecord.textContent = presenter.isRecording() ? t("recordStop") : t("recordStart");
  btnMute.textContent = mutedState ? t("unmute") : t("mute");
  btnPeripherals.textContent = t("peripherals");
  btnHelp.title = t("helpTitle");
  stage.dataset.dragLabel = t("dragOverlay");
  btnDevtoolsToggle.textContent = devtoolsCollapsed ? t("devtoolsOpen") : t("devtoolsClose");

  const tabLabels: Record<string, HostMessageKey> = {
    console: "tabConsole",
    trace: "tabTrace",
    graphics: "tabGraphics",
    quotas: "tabQuotas",
    serial: "tabSerial",
  };
  devtools.querySelectorAll<HTMLButtonElement>(".tab").forEach((tabBtn) => {
    const key = tabLabels[tabBtn.dataset.tab ?? ""];
    if (key) tabBtn.textContent = t(key);
  });

  if (!helpModal.classList.contains("hidden")) renderHelpModal();
  if (!deployModal.classList.contains("hidden")) renderDeployModal();
  renderBridgeBanner(true);
  if (rerenderPanels) {
    renderAppSelect();
    renderLauncher();
    renderPeripheralsPanel();
    if (!devtoolsCollapsed) renderDevtools();
  }
}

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

const latestPocketImu: PocketImuSample = {
  axG: 0,
  ayG: 0,
  azG: 1,
  gxDps: 0,
  gyDps: 0,
  gzDps: 0,
};
let lastPocketLuaSource: { bytes: Uint8Array; fileName: string; catalogId: string | null } | null = null;

const pocketLuaRunner = new PocketLuaRunner({
  onFrame: (rgba, width, height) => {
    const copy = new Uint8ClampedArray(rgba.byteLength);
    copy.set(rgba);
    presenter.putFullImageData(new ImageData(copy, width, height));
  },
  onLog: (level, message) => {
    logs.push({
      sequence: logs.length + 1,
      timestampUs: Math.floor(performance.now() * 1000),
      level: level + 1,
      source: "app",
      appId: pocketLuaRunner.currentApp?.appId ?? "pocket.lua",
      message,
    });
    scheduleDevtoolsRender();
  },
  onError: (stage, message) => {
    logs.push({
      sequence: logs.length + 1,
      timestampUs: Math.floor(performance.now() * 1000),
      level: 4,
      source: "app",
      appId: pocketLuaRunner.currentApp?.appId ?? "pocket.lua",
      message: `[Pocket Lua ${stage}] ${message}`,
    });
    statusBadge.textContent = "lua err";
    statusBadge.className = "badge err";
    scheduleDevtoolsRender();
  },
  onStatus: (running, label) => {
    statusBadge.textContent = label;
    statusBadge.className = running ? "badge ok" : "badge err";
    fpsPill.textContent = running ? "LUA 0-compile" : "0 FPS";
  },
  getImu: () => ({ ...latestPocketImu }),
  getBattery: () => ({ percent: batteryPercent, charging: batteryCharging, mv: 3700 + Math.round(batteryPercent * 5) }),
});

async function launchPocketLuaBytes(
  bytes: Uint8Array,
  fileName: string,
  catalogId: string | null = null,
): Promise<void> {
  if (!screenOn) wakeScreen();
  noteUserActivity();
  router.terminate();
  router.setPresenterPaused(true);
  currentPkg = null;
  currentCatalogId = catalogId;
  runningCatalogIndex = -1;
  savedSuspendedGuestFrame = null;
  savedGuestFrameForStatus = null;
  suspended = false;
  setLauncherVisible(false);
  if (sysui.isActive()) {
    sysui.enterForeground();
  }
  const disp = currentBoard.display ?? { width: 480, height: 480 };
  const { app, ccappBytes } = await pocketLuaRunner.launchBytes(
    bytes,
    fileName,
    currentBoard.id,
    disp.width,
    disp.height,
  );
  lastPocketLuaSource = { bytes: ccappBytes, fileName, catalogId };
  currentAdhocAppBytes = {
    appId: app.appId,
    title: app.title,
    version: app.version,
    bytes: ccappBytes,
  };
  deploySelectedAppId = "__adhoc__";
  if (catalogId) {
    appSelect.value = catalogId;
  } else {
    appSelect.value = "";
  }
  syncUrlParams();
}

function collectSystemSettings(): PersistedSystemSettings {
  return {
    hostUiLang: resolveHostLang(localeSelect.value || "en") === "zh" ? "zh-CN" : "en",
    locale: deviceLocale || DEFAULT_SYSTEM_SETTINGS.locale,
    packagerUrl: packagerUrlSetting,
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
  appSelect.innerHTML = `<option value="">${escapeHtml(t("appsPlaceholder", { count: catalogItems.length }))}</option>`;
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
    appendGroup(t("appsInstalledGroup", { count: userEntries.length }), userEntries);
    appendGroup(t("appsBuiltinGroup", { count: builtinEntries.length }), builtinEntries);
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
    <div class="launcher-footer">${escapeHtml(t("launcherFooter"))}</div>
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
    const busyPct = snap.graphics.workerBusyPercent ?? 0;
    const linearMemKib = Math.round(snap.quotas.linearMemoryBytes / 1024);
    perfHistory.push({
      fps: snap.graphics.fps,
      frameMs: Math.round((frameUs / 1000) * 100) / 100,
      busyPct,
    });
    if (perfHistory.length > 60) perfHistory.shift();
    const renderDuty = snap.graphics.fps > 0 || frameUs > 0 ? Math.min(99, Math.max(1, Math.round((frameUs * 100) / 16667))) : 0;
    const guestCore = Math.min(99, Math.max(busyPct, renderDuty));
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
    btnSuspend.textContent = t("suspend");
    btnSuspend.classList.remove("active");
    if (diagnostic) {
      statusBadge.textContent = `err: ${diagnostic.code}`;
      statusBadge.className = "badge err";
      showToast(`${diagnostic.code}: ${diagnostic.detail}`, "err");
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
      btnSuspend.textContent = t("suspend");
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
      btnSuspend.textContent = t("suspend");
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
    deviceLocale = tag;
    router.setLocale(tag);
    persistSystemSettings(true);
  },
  onLanguageSelect(tag) {
    void languagePackManager.startSelection(tag, languagePackHostContext);
  },
  onLanguageConfirm(tag) {
    void languagePackManager.confirmSelection(tag, languagePackHostContext);
  },
  onLanguageCancel() {
    languagePackManager.cancel();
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
    pill.textContent = rebooting ? t("stateRebooting") : screenOn ? t("stateAwake") : t("stateSleeping");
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
  dimLayer.innerHTML = `<span class="sleep-hint">${escapeHtml(t("sleepingHint", { reason }))}</span>`;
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
  dimLayer.innerHTML = `<span class="sleep-hint">${escapeHtml(t("rebootingHint"))}</span>`;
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
    <h4>${escapeHtml(t("storageAppsTitle"))} <span id="storage-apps-badge" class="badge ${userCount > 0 ? "ok" : ""}">${escapeHtml(t("storageAppsBadge", { count: userCount, kib: userKib }))}</span></h4>
    <div id="installed-apps-list" class="installed-apps-list">
      ${
        userCount === 0
          ? `<div class="storage-empty">${t("storageEmptyHtml")}</div>`
          : installedUserApps
              .map(
                (app) => `
          <div class="installed-app-row" data-user-app-id="${escapeHtml(app.id)}">
            <div class="installed-app-meta">
              <div class="installed-app-title">${escapeHtml(app.title)}</div>
              <div class="installed-app-sub">${escapeHtml(app.appId)} · v${escapeHtml(app.version)} · ${Math.max(1, Math.round(app.sizeBytes / 1024))} KiB</div>
            </div>
            <button class="btn-sm" data-launch-user-app="${escapeHtml(app.id)}" type="button" title="${escapeHtml(t("run"))} ${escapeHtml(app.title)}">${escapeHtml(t("run"))}</button>
            <button class="btn-sm danger" data-remove-user-app="${escapeHtml(app.id)}" type="button" title="${escapeHtml(t("serialUninstall"))} ${escapeHtml(app.title)}">×</button>
          </div>
        `,
              )
              .join("")
      }
    </div>
    <div class="row" style="margin-top:6px;margin-bottom:0;gap:6px;">
      ${
        hiddenCount > 0
          ? `<button id="btn-restore-builtins" class="btn-sm" style="flex:1;" type="button">${escapeHtml(t("restoreBuiltins", { count: hiddenCount }))}</button>`
          : ""
      }
      <button id="btn-reset-settings" class="btn-sm" style="flex:1;" type="button">${escapeHtml(t("resetSettings"))}</button>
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
  const sizeKib = Math.max(1, Math.round(bytes.byteLength / 1024));
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: pkg.appId,
    message: `Installed ${pkg.title} (${sizeKib} KiB) to Extension Storage.`,
  });
  scheduleDevtoolsRender();

  if (entry) {
    await launchCatalogItem(entry, pkg);
  }
  showToast(t("toastInstalled", { title: pkg.title, kib: sizeKib }), "ok");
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
  btnSuspend.textContent = t("suspend");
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
  showToast(
    t("toastUninstalled", { title: entry.title }),
    "info",
    entry.externalStorage
      ? undefined
      : {
          label: t("restoreBuiltins", { count: hiddenBuiltinAppIds.size }),
          onClick: () => void restoreHiddenBuiltinApps(),
        },
  );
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
  showToast(t("toastFormattedExt", { count: removed.length }), "warn");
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
  showToast(t("toastRestoredBuiltins"), "ok");
  scheduleDevtoolsRender();
}

function applySystemSettingsToUi(settings: PersistedSystemSettings): void {
  localeSelect.value = settings.hostUiLang;
  deviceLocale = settings.locale;
  packagerUrlSetting = settings.packagerUrl;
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
  btnMute.textContent = mutedState ? t("unmute") : t("mute");
  router.setLocale(deviceLocale);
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
    sysui.setLocale(deviceLocale);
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

const languagePackHostContext: LanguagePackHostContext = {
  isWifiEnabled() {
    return wifiEnabled;
  },
  stopRunningAppForLanguage() {
    if (router.hasActiveWorker() || runningCatalogIndex >= 0 || currentPkg) {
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
      btnSuspend.textContent = t("suspend");
      btnSuspend.classList.remove("active");
      appSelect.value = "";
    }
    return true;
  },
  setSysUiLanguagePackState(opts) {
    sysui.setLanguagePackState(opts);
  },
  applyLanguagePack(locale, ttfBytes) {
    const ok = sysui.isReady() ? sysui.applyLanguagePack(locale, ttfBytes) : true;
    if (!ok) return false;
    deviceLocale = locale;
    activeLanguageTtfBytes = ttfBytes;
    router.setLocale(locale);
    router.setLanguageFontTtf(ttfBytes);
    persistSystemSettings(true);
    return true;
  },
  onLog(level, message) {
    logs.push({
      sequence: logs.length + 1,
      timestampUs: 0,
      level,
      source: "host",
      appId: "",
      message,
    });
    scheduleDevtoolsRender();
  },
};

async function applyCustomLanguageFontFile(
  bytes: Uint8Array,
  fileName: string,
  options?: { relaunch?: boolean; quiet?: boolean },
): Promise<boolean> {
  let ttfBytes: Uint8Array;
  let targetLocale: string | null = null;
  try {
    if (isMpxBundle(bytes)) {
      const parsed = parseLanguagePackBundle(bytes);
      ttfBytes = parsed.ttfBytes;
      targetLocale = parsed.languages[0] ?? null;
    } else if (isStaticTrueTypeFont(bytes)) {
      ttfBytes = bytes;
    } else {
      showToast(t("toastFontInvalid", { name: fileName }), "err");
      return false;
    }
  } catch (err) {
    showToast(t("toastFontInvalid", { name: `${fileName} (${err instanceof Error ? err.message : String(err)})` }), "err");
    return false;
  }

  activeLanguageTtfBytes = ttfBytes;
  router.setLanguageFontTtf(ttfBytes);
  if (targetLocale) {
    deviceLocale = targetLocale;
    router.setLocale(targetLocale);
    sysui.applyLanguagePack(targetLocale, ttfBytes);
    persistSystemSettings(true);
  } else {
    sysui.installLanguageTtf(ttfBytes);
  }
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: "",
    message: `Loaded custom language font ${fileName} (${ttfBytes.byteLength} B TTF${targetLocale ? `, locale=${targetLocale}` : ""}).`,
  });
  if (!options?.quiet) {
    showToast(t("toastFontLoaded", { name: fileName }), "ok");
  }
  scheduleDevtoolsRender();
  if (options?.relaunch !== false && currentPkg && !sysui.isShowingUi()) await router.launchApp(currentPkg);
  return true;
}

async function resetSystemSettingsToDefaults(): Promise<void> {
  languagePackManager.cancel();
  await Promise.all([clearSystemSettings(), clearLanguagePacks()]);
  activeLanguageTtfBytes = null;
  router.setLanguageFontTtf(null);
  applySystemSettingsToUi({ ...DEFAULT_SYSTEM_SETTINGS, hiddenBuiltinAppIds: [] });
  if (sysui.isReady()) {
    sysui.applyLanguagePack(DEFAULT_SYSTEM_SETTINGS.locale, null);
  }
  applyHostI18n(false);
  refreshCatalogEverywhere(true);
  renderPeripheralsPanel();
  if (!devtoolsCollapsed) renderDevtools();
  logs.push({
    sequence: logs.length + 1,
    timestampUs: 0,
    level: 2,
    source: "host",
    appId: "",
    message: "Reset persisted system settings, cleared installed language packs, and restored built-in apps to defaults.",
  });
  showToast(t("toastResetSettings"), "info");
  scheduleDevtoolsRender();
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
      sysui.installLanguageTtf(activeLanguageTtfBytes);
      sysui.setLocale(deviceLocale);
      sysui.setPerfOverlay(perfOverlayEnabled);
      sysui.setRunningApp(runningCatalogIndex);
      sysui.activate(startInHall);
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
    btnSuspend.textContent = t("resume");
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
    if (pocketLuaRunner.isRunning) {
      pocketLuaRunner.injectTouch(phase, x, y);
      return;
    }
    if (sysui.isActive()) {
      const forwarded = sysui.routeTouch(phase, id, x, y);
      for (const ev of forwarded) {
        const evPressure = ev.phase === 3 || ev.phase === 4 ? 0 : pressure;
        router.injectTouch(ev.phase, ev.id, ev.x, ev.y, evPressure);
      }
      return;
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

function stopWebcamCapture(clearWorker = true): void {
  if (webcamTimer) {
    window.clearInterval(webcamTimer);
    webcamTimer = 0;
  }
  if (webcamStream) {
    for (const track of webcamStream.getTracks()) track.stop();
    webcamStream = null;
  }
  if (webcamVideoEl) {
    webcamVideoEl.srcObject = null;
    webcamVideoEl = null;
  }
  if (clearWorker) {
    router.pushCameraFrame(null, 0, 0);
  }
}

async function startWebcamCapture(onStatus: (msg: string) => void): Promise<boolean> {
  stopWebcamCapture(false);
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    onStatus("Webcam unavailable");
    return false;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 } },
      audio: false,
    });
    const video = document.createElement("video");
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play();
    const canvas = webcamCanvasEl ?? document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 240;
    webcamCanvasEl = canvas;
    webcamStream = stream;
    webcamVideoEl = video;
    const ctx2d = canvas.getContext("2d", { willReadFrequently: true });
    webcamTimer = window.setInterval(() => {
      if (!ctx2d || !webcamVideoEl || webcamVideoEl.readyState < 2) return;
      ctx2d.drawImage(webcamVideoEl, 0, 0, canvas.width, canvas.height);
      const img = ctx2d.getImageData(0, 0, canvas.width, canvas.height);
      router.pushCameraFrame(new Uint8Array(img.data.buffer), canvas.width, canvas.height);
    }, 66);
    onStatus("Webcam Live (320×240)");
    return true;
  } catch (err) {
    stopWebcamCapture(true);
    onStatus(`Fallback Synthetic (${err instanceof Error ? err.name : "denied"})`);
    return false;
  }
}

function formatFuelGaugeSummary(percent: number, charging: boolean): string {
  const mv = 3520 + Math.round(percent * 6.8);
  const ma = charging ? (percent >= 100 ? 0 : Math.round(980 * (1 - percent / 130))) : -260;
  const sign = ma > 0 ? "+" : "";
  return `${(mv / 1000).toFixed(2)}V · ${sign}${ma}mA`;
}

function renderPeripheralsPanel(): void {
  stopImuMotion();
  if (rtcDisplayTimer) {
    window.clearInterval(rtcDisplayTimer);
    rtcDisplayTimer = 0;
  }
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
      <h4>${escapeHtml(t("displayAudio"))} <span>${displayMeta}${audioMeta}</span></h4>
      <div class="row"><span>${escapeHtml(t("backlight"))}</span><input id="rng-bright" type="range" min="0" max="100" value="${brightness}" /><span id="val-bright">${brightness}%</span></div>
      <div class="row"><span>${escapeHtml(t("volume"))}</span><input id="rng-vol" type="range" min="0" max="100" value="${volumePercent}" /><span id="val-vol">${volumePercent}%</span></div>
      <div class="row">
        <label><input id="chk-safe" type="checkbox" ${presenter.showSafeInset ? "checked" : ""}/> ${escapeHtml(t("safeInset"))}</label>
        <label><input id="chk-dirty" type="checkbox" ${presenter.showDirtyHeatmap ? "checked" : ""}/> ${escapeHtml(t("dirtyRects"))}</label>
      </div>
    </div>

    <div class="card">
      <h4>${escapeHtml(t("keysDpad"))}</h4>
      <div class="btn-grid dpad-grid">
        <button class="btn-sm dpad-util" data-key="${KeyCode.MICROPIXEL_KEY_BACK}">${escapeHtml(t("keyBack"))}</button>
        <button class="btn-sm dpad-dir" data-key="${KeyCode.MICROPIXEL_KEY_UP}">${escapeHtml(t("keyUp"))}</button>
        <button class="btn-sm dpad-util" data-key="${KeyCode.MICROPIXEL_KEY_MENU}">${escapeHtml(t("keyMenu"))}</button>
        <button class="btn-sm dpad-dir" data-key="${KeyCode.MICROPIXEL_KEY_LEFT}">${escapeHtml(t("keyLeft"))}</button>
        <button class="btn-sm dpad-ok" data-key="${KeyCode.MICROPIXEL_KEY_CONFIRM}">${escapeHtml(t("keyOk"))}</button>
        <button class="btn-sm dpad-dir" data-key="${KeyCode.MICROPIXEL_KEY_RIGHT}">${escapeHtml(t("keyRight"))}</button>
        <button class="btn-sm dpad-util" data-key="${KeyCode.MICROPIXEL_KEY_GAMEPAD_WEST}">X</button>
        <button class="btn-sm dpad-dir" data-key="${KeyCode.MICROPIXEL_KEY_DOWN}">${escapeHtml(t("keyDown"))}</button>
        <button class="btn-sm dpad-util" data-key="${KeyCode.MICROPIXEL_KEY_GAMEPAD_SOUTH}">A</button>
      </div>
    </div>

    ${
      p.imu
        ? `<div class="card">
      <h4>${escapeHtml(t("imuTitle"))} <span>${imuBadge}</span></h4>
      <div class="imu-orient-head">
        <label for="imu-preset">${escapeHtml(t("imuOrientation"))}</label>
        <select id="imu-preset">
          ${ORIENTATION_PRESETS.map((pr) => `<option value="${pr.id}">${pr.label}</option>`).join("")}
          <option value="custom">${escapeHtml(t("imuCustom"))}</option>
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
          <button id="imu-reset" class="imu-reset-btn" type="button">${escapeHtml(t("imuReset"))}</button>
        </div>
        <div class="imu-stage-wrap">
          <div id="imu-stage" class="imu-stage" title="${escapeHtml(t("imuDragTitle"))}">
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
          <div class="imu-stage-hint">${escapeHtml(t("imuDragHint"))}</div>
        </div>
      </div>
      <div class="imu-accel-box">
        <div class="imu-accel-header">
          <span class="imu-accel-title">${escapeHtml(t("imuAccelTitle"))}</span>
          <div class="imu-seg" role="group" aria-label="Acceleration mode">
            <button id="imu-mode-raw" class="active" type="button">${escapeHtml(t("imuTotalXyz"))}</button>
            <button id="imu-mode-linear" type="button">${escapeHtml(t("imuPlusLinear"))}</button>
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
            <div id="imu-push-pad" class="imu-push-pad">
              <svg class="imu-push-vec" viewBox="0 0 82 82" aria-hidden="true">
                <line id="imu-push-line" x1="41" y1="41" x2="41" y2="41" stroke="#0f766e" stroke-width="2" stroke-linecap="round" />
              </svg>
              <div id="imu-push-puck" class="imu-push-puck"></div>
            </div>
            <label class="imu-spring-label"><input id="imu-spring" type="checkbox" checked /> ${escapeHtml(t("imuSpring"))}</label>
          </div>
        </div>
      </div>
      <div id="imu-readout" class="imu-readout">A:  0.00,  0.00, +9.81 m/s²<br/>G:  0.00,  0.00,  0.00 rad/s</div>
      <div class="imu-actions-4">
        <button id="imu-zero-g" class="btn-sm">${escapeHtml(t("imuZeroG"))}</button>
        <button id="imu-shake" class="btn-sm">${escapeHtml(t("imuShake"))}</button>
        <button id="imu-fig8" class="btn-sm">${escapeHtml(t("imuFig8"))}</button>
        <label class="btn-sm" style="text-align:center;">
          ${escapeHtml(t("imuCsv"))}
          <input id="imu-traj-file" type="file" accept=".csv,.json,.txt" hidden />
        </label>
      </div>
      <div class="row" style="margin-top:6px;margin-bottom:0;">
        <span style="font-size:10.5px;">${escapeHtml(t("imuAxesHint"))}</span>
        <span id="imu-traj-status" class="badge">idle</span>
      </div>
    </div>`
        : ""
    }

    ${
      p.camera
        ? `<div class="card">
      <h4>Camera <span>${escapeHtml(p.camera.sensor)} · ${p.camera.width}×${p.camera.height}</span></h4>
      <div class="row">
        <span>Source</span>
        <div class="imu-seg" role="group" aria-label="Camera source">
          <button id="cam-src-synth" class="${cameraSourceMode === "synthetic" ? "active" : ""}" type="button">Synthetic</button>
          <button id="cam-src-webcam" class="${cameraSourceMode === "webcam" ? "active" : ""}" type="button">Webcam</button>
        </div>
      </div>
      <div class="row" style="margin-bottom:0;">
        <span style="font-size:10.5px;">MIPI-CSI RGB565 / HW JPEG</span>
        <span id="cam-status-badge" class="badge ${cameraSourceMode === "webcam" ? "ok" : ""}">${escapeHtml(cameraStatusText)}</span>
      </div>
    </div>`
        : ""
    }

    ${
      p.power
        ? `<div class="card">
      <h4>${escapeHtml(t("powerConnectivity"))} <span id="pwr-state-pill" class="badge ${screenOn ? "ok" : ""}">${escapeHtml(screenOn ? t("stateAwake") : t("stateSleeping"))}</span></h4>
      <div class="row"><span>${escapeHtml(t("battery"))}${p.batteryFuelGauge ? ` (${escapeHtml(p.batteryFuelGauge)})` : ""}</span><input id="pwr-pct" type="range" min="0" max="100" value="${batteryPercent}" /><span id="pwr-val">${batteryPercent}%</span></div>
      ${
        p.batteryFuelGauge || p.rtc || currentBoard.storage.removableSd
          ? `<div class="row" style="font-size:10.5px;flex-wrap:wrap;gap:6px;">
        ${p.batteryFuelGauge ? `<span id="pwr-fg-val" class="badge">${escapeHtml(formatFuelGaugeSummary(batteryPercent, batteryCharging))}</span>` : ""}
        ${p.rtc ? `<span id="rtc-clock-val" class="badge">${escapeHtml(p.rtc)} ${new Date().toISOString().slice(11, 19)} UTC</span>` : ""}
        ${currentBoard.storage.removableSd ? `<span class="badge ok">microSD · SDMMC</span>` : ""}
      </div>`
          : ""
      }
      <div class="row">
        <label><input id="pwr-usb" type="checkbox" ${batteryCharging ? "checked" : ""} /> ${escapeHtml(t("usbCharging"))}</label>
        ${currentBoard.id === "reterminal-d1001" ? `<label><input id="pwr-wifi" type="checkbox" ${wifiEnabled ? "checked" : ""} /> ${escapeHtml(t("wifi"))}</label>` : ""}
      </div>
      ${
        currentBoard.id === "reterminal-d1001"
          ? `<div class="row">
        <label><input id="pwr-autosleep" type="checkbox" ${autoSleepEnabled ? "checked" : ""} /> ${escapeHtml(t("autoSleep"))}</label>
        <select id="pwr-autosleep-min" ${autoSleepEnabled ? "" : "disabled"} style="font-size:11px;padding:2px 6px;">
          ${[1, 2, 5, 10, 15, 30]
            .map((m) => `<option value="${m}" ${m === autoSleepMinutes ? "selected" : ""}>${escapeHtml(t("minUnit", { m }))}</option>`)
            .join("")}
        </select>
      </div>
      <div class="row" style="margin-bottom:0;gap:6px;">
        <button id="btn-pwr-sleep" class="btn-sm" style="flex:1;" type="button">${escapeHtml(t("sleepWake"))}</button>
        <button id="btn-pwr-reboot" class="btn-sm" style="flex:1;" type="button">${escapeHtml(t("reboot1s"))}</button>
      </div>`
          : ""
      }
    </div>`
        : ""
    }

    ${
      p.gpioPins.length > 0
        ? `<div class="card">
      <h4>${escapeHtml(t("whitelistedGpio"))} <span>${escapeHtml(t("pinsCount", { count: p.gpioPins.length }))}</span></h4>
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
      latestPocketImu.axG = accel[0] / 9.80665;
      latestPocketImu.ayG = accel[1] / 9.80665;
      latestPocketImu.azG = accel[2] / 9.80665;
      latestPocketImu.gxDps = (gyro[0] * 180) / Math.PI;
      latestPocketImu.gyDps = (gyro[1] * 180) / Math.PI;
      latestPocketImu.gzDps = (gyro[2] * 180) / Math.PI;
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
      const fgEl = sidePanel.querySelector("#pwr-fg-val") as HTMLElement | null;
      if (fgEl) fgEl.textContent = formatFuelGaugeSummary(batteryPercent, batteryCharging);
      router.sendCmd({ type: "power", batteryPercent, usbConnected: batteryCharging });
      sysui.setStatusState({ batteryPercent, charging: batteryCharging });
    };
    pwrPct.oninput = emitPower;
    pwrUsb.onchange = emitPower;
  }

  const rtcClockEl = sidePanel.querySelector("#rtc-clock-val") as HTMLElement | null;
  if (rtcClockEl && p.rtc) {
    const rtcName = p.rtc;
    rtcDisplayTimer = window.setInterval(() => {
      if (!document.body.contains(rtcClockEl)) {
        window.clearInterval(rtcDisplayTimer);
        rtcDisplayTimer = 0;
        return;
      }
      rtcClockEl.textContent = `${rtcName} ${new Date().toISOString().slice(11, 19)} UTC`;
    }, 1000);
  }

  const btnCamSynth = sidePanel.querySelector("#cam-src-synth") as HTMLButtonElement | null;
  const btnCamWebcam = sidePanel.querySelector("#cam-src-webcam") as HTMLButtonElement | null;
  const camBadge = sidePanel.querySelector("#cam-status-badge") as HTMLElement | null;
  if (btnCamSynth && btnCamWebcam && camBadge) {
    const syncCamUi = () => {
      btnCamSynth.classList.toggle("active", cameraSourceMode === "synthetic");
      btnCamWebcam.classList.toggle("active", cameraSourceMode === "webcam");
      camBadge.textContent = cameraStatusText;
      camBadge.classList.toggle("ok", cameraSourceMode === "webcam");
    };
    btnCamSynth.onclick = () => {
      cameraSourceMode = "synthetic";
      cameraStatusText = "Synthetic Studio";
      stopWebcamCapture(true);
      syncCamUi();
    };
    btnCamWebcam.onclick = () => {
      cameraSourceMode = "webcam";
      cameraStatusText = "Requesting webcam…";
      syncCamUi();
      void startWebcamCapture((msg) => {
        cameraStatusText = msg;
        if (!webcamStream) {
          cameraSourceMode = "synthetic";
        }
        syncCamUi();
      });
    };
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

// ---- Web Serial MPX1 Hardware Companion Helpers ----
function stopSerialLogStream(): void {
  serialLogPolling = false;
  if (serialLogTimer !== 0) {
    window.clearInterval(serialLogTimer);
    serialLogTimer = 0;
  }
}

async function refreshSerialDevice(): Promise<void> {
  if (!serialClient.isConnected() || serialBusy) return;
  serialBusy = true;
  try {
    serialDeviceStatus = await serialClient.getDeviceStatus();
    serialDeviceApps = await serialClient.listAllApps();
  } catch (err) {
    showToast(t("toastSerialError", { err: err instanceof Error ? err.message : String(err) }), "err");
  } finally {
    serialBusy = false;
    if (!devtoolsCollapsed && activeTab === "serial") renderDevtools();
  }
}

function startSerialLogStream(): void {
  if (!serialClient.isConnected() || serialLogPolling) return;
  serialLogPolling = true;
  const poll = async () => {
    if (!serialClient.isConnected() || !serialLogPolling || serialBusy) return;
    try {
      for (let i = 0; i < 6; i++) {
        const page = await serialClient.readLogPage(serialLogSession, serialLogSeq);
        serialLogSession = page.session;
        serialLogSeq = page.nextSequence;
        if (page.entry) {
          const e = page.entry;
          serialLogs.push(`[#${e.sequence}] [${e.source}] ${(e.timestampUs / 1000).toFixed(1)}ms ${e.message}`);
          if (serialLogs.length > 400) serialLogs.shift();
        }
        if (!page.hasMore) break;
      }
      if (!devtoolsCollapsed && activeTab === "serial") scheduleDevtoolsRender();
    } catch {
      // ignore transient poll error while busy
    }
  };
  void poll();
  serialLogTimer = window.setInterval(() => void poll(), 900);
  if (!devtoolsCollapsed && activeTab === "serial") renderDevtools();
}

async function captureSerialScreen(): Promise<void> {
  if (!serialClient.isConnected() || serialBusy) return;
  serialBusy = true;
  if (!devtoolsCollapsed && activeTab === "serial") renderDevtools();
  try {
    const frame = await serialClient.captureScreenshot();
    if (serialCaptureUrl) URL.revokeObjectURL(serialCaptureUrl);
    const blob = new Blob([frame.bytes as BlobPart], { type: "image/jpeg" });
    serialCaptureUrl = URL.createObjectURL(blob);
    serialCaptureMeta = { width: frame.width, height: frame.height };
    showToast(t("toastSerialCaptured", { w: frame.width, h: frame.height }), "ok");
  } catch (err) {
    showToast(t("toastSerialError", { err: err instanceof Error ? err.message : String(err) }), "err");
  } finally {
    serialBusy = false;
    if (!devtoolsCollapsed && activeTab === "serial") renderDevtools();
  }
}

async function pushMpkToSerialDevice(file: File): Promise<void> {
  if (!serialClient.isConnected() || serialBusy) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  let appId: string;
  if (isMpxBundle(bytes)) {
    const parsed = parseAppBundleHeader(bytes);
    appId = parsed.appId;
  } else {
    const rawStem = file.name.replace(/\.(bundle\.bin|mpk|bin|mpxsim)$/i, "").replace(/[^a-zA-Z0-9._-]/g, "_") || "app";
    appId = rawStem.includes(".") ? rawStem : `micropixel.${rawStem}`;
  }
  serialBusy = true;
  serialInstallStatus = t("serialInstalling", { name: file.name, pct: 0 });
  if (!devtoolsCollapsed && activeTab === "serial") renderDevtools();
  try {
    await serialClient.installMpk(appId, bytes, (pct) => {
      serialInstallStatus = t("serialInstalling", { name: file.name, pct });
      if (!devtoolsCollapsed && activeTab === "serial") scheduleDevtoolsRender();
    });
    showToast(t("toastSerialInstalled", { appId }), "ok");
    serialInstallStatus = null;
    serialBusy = false;
    await refreshSerialDevice();
  } catch (err) {
    serialInstallStatus = null;
    serialBusy = false;
    showToast(t("toastSerialError", { err: err instanceof Error ? err.message : String(err) }), "err");
    if (!devtoolsCollapsed && activeTab === "serial") renderDevtools();
  }
}

function renderSparklineSvg(values: number[], maxVal: number, stroke: string): string {
  const w = 240;
  const h = 44;
  if (values.length < 2) {
    return `<svg class="sparkline-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><line x1="0" y1="${h - 2}" x2="${w}" y2="${h - 2}" stroke="${stroke}" stroke-opacity="0.3" stroke-width="1.5" /></svg>`;
  }
  const hi = Math.max(maxVal, ...values, 1);
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * w;
      const y = h - 3 - Math.min(1, Math.max(0, v / hi)) * (h - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const area = `0,${h} ${pts} ${w},${h}`;
  return `<svg class="sparkline-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
    <polygon points="${area}" fill="${stroke}" fill-opacity="0.14" />
    <polyline points="${pts}" fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" />
  </svg>`;
}

function renderQuotaBar(label: string, valueText: string, used: number, max: number): string {
  const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  const tone = pct >= 85 ? "err" : pct >= 65 ? "warn" : "ok";
  return `
    <div class="quota-item">
      <div class="quota-head"><strong>${escapeHtml(label)}</strong><span>${pct}%</span></div>
      <div class="quota-val">${escapeHtml(valueText)}</div>
      <div class="quota-track"><div class="quota-fill ${tone}" style="width:${pct}%"></div></div>
    </div>
  `;
}

// ---- Render DevTools Drawer (zero overhead when collapsed) ----
function renderDevtools(): void {
  if (devtoolsCollapsed) return;
  if (activeTab === "console") {
    const query = logSearchQuery.trim().toLowerCase();
    const filtered = logs.filter((l) => {
      if (logFilterSource !== "all" && l.source !== logFilterSource) return false;
      if (query && !l.message.toLowerCase().includes(query) && !l.appId.toLowerCase().includes(query)) return false;
      return true;
    });
    const hadFocus = document.activeElement?.id === "log-search";
    const selStart = hadFocus ? (document.activeElement as HTMLInputElement).selectionStart : null;

    devtoolsBody.innerHTML = `
      <div class="dt-toolbar">
        <div class="dt-btn-group">
          <button class="btn-sm ${logFilterSource === "all" ? "active" : ""}" id="flt-all">${escapeHtml(t("filterAll"))}</button>
          <button class="btn-sm ${logFilterSource === "app" ? "active" : ""}" id="flt-app">${escapeHtml(t("filterApp"))}</button>
          <button class="btn-sm ${logFilterSource === "host" ? "active" : ""}" id="flt-host">${escapeHtml(t("filterHost"))}</button>
        </div>
        <input id="log-search" class="dt-search" type="search" value="${escapeHtml(logSearchQuery)}" placeholder="${escapeHtml(t("searchLogsPlaceholder"))}" />
        <div class="dt-btn-group">
          <button class="btn-sm" id="flt-copy">${escapeHtml(t("copy"))}</button>
          <button class="btn-sm" id="flt-export">${escapeHtml(t("exportDiag"))}</button>
          <button class="btn-sm" id="flt-clear">${escapeHtml(t("clear"))}</button>
        </div>
        <span class="badge">${filtered.length}</span>
      </div>
      <div class="dt-log-list">${
        filtered.length === 0
          ? `<div class="badge">${escapeHtml(t("noLogs"))}</div>`
          : filtered
              .slice(-200)
              .map(
                (l) =>
                  `<div class="log-line lvl-${l.level}">[${l.sequence}] [${l.source}] ${(l.timestampUs / 1000).toFixed(1)}ms ${escapeHtml(l.message)}</div>`,
              )
              .join("")
      }</div>
    `;
    devtoolsBody.querySelector("#flt-all")!.addEventListener("click", () => { logFilterSource = "all"; renderDevtools(); });
    devtoolsBody.querySelector("#flt-app")!.addEventListener("click", () => { logFilterSource = "app"; renderDevtools(); });
    devtoolsBody.querySelector("#flt-host")!.addEventListener("click", () => { logFilterSource = "host"; renderDevtools(); });
    devtoolsBody.querySelector("#flt-clear")!.addEventListener("click", () => { logs.length = 0; renderDevtools(); });
    devtoolsBody.querySelector("#flt-copy")!.addEventListener("click", async () => {
      const text = filtered.map((l) => `[${l.sequence}] [${l.source}] ${(l.timestampUs / 1000).toFixed(1)}ms ${l.message}`).join("\n");
      try {
        await navigator.clipboard.writeText(text);
        showToast(t("toastLogsCopied", { count: filtered.length }), "ok");
      } catch {
        // ignore clipboard denial
      }
    });
    devtoolsBody.querySelector("#flt-export")!.addEventListener("click", () => {
      const report = {
        exportedAt: new Date().toISOString(),
        board: currentBoard.id,
        hostUiLang: localeSelect.value,
        deviceLocale,
        executionMode: router.getExecutionMode(),
        snapshot: latestSnapshot,
        perfHistory: perfHistory.slice(-60),
        logs: logs.slice(-400),
      };
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `micropixel-diag-${currentBoard.id}-${Date.now()}.json`;
      a.click();
      showToast(t("toastDiagExported"), "ok");
    });
    const searchEl = devtoolsBody.querySelector("#log-search") as HTMLInputElement;
    searchEl.oninput = () => {
      logSearchQuery = searchEl.value;
      renderDevtools();
    };
    if (hadFocus) {
      searchEl.focus();
      if (selStart !== null) searchEl.setSelectionRange(selStart, selStart);
    }
    return;
  }
  if (activeTab === "trace") {
    devtoolsBody.innerHTML = traces
      .slice(-150)
      .map(
        (tItem) =>
          `<div class="log-line">[#${tItem.sequence}] ${(tItem.timestampUs / 1000).toFixed(2)}ms ${tItem.kind} svc=${tItem.serviceId} op=${tItem.methodOrEvent} st=${tItem.status}</div>`,
      )
      .join("") || `<div class="badge">${escapeHtml(t("traceWaiting"))}</div>`;
    return;
  }
  if (activeTab === "graphics") {
    const g = latestSnapshot?.graphics;
    const renderMs = g ? g.lastFrameUs / 1000 : 0;
    const busyPct = g?.workerBusyPercent ?? 0;
    // Rough ESP32-P4 reference estimate (12x scaling over desktop Wasm JIT, capped at 99%)
    const estP4Pct = g && (g.fps > 0 || renderMs > 0) ? Math.min(99, Math.max(busyPct, Math.round(renderMs * 12 * 6))) : 0;
    const fpsSeries = perfHistory.map((p) => p.fps);
    const msSeries = perfHistory.map((p) => p.frameMs);
    devtoolsBody.innerHTML = `
      <div class="quota-grid">
        <div class="quota-item"><span class="metric-label">${escapeHtml(t("metricMode"))}</span><div class="quota-val">${g?.mode ?? "none"}</div></div>
        <div class="quota-item"><span class="metric-label">${escapeHtml(t("metricFps"))}</span><div class="quota-val">${g?.fps ?? 0}</div></div>
        <div class="quota-item"><span class="metric-label">${escapeHtml(t("metricFrames"))}</span><div class="quota-val">${g?.frameCount ?? 0}</div></div>
        <div class="quota-item"><span class="metric-label">${escapeHtml(t("metricRenderCost"))}</span><div class="quota-val">${renderMs.toFixed(2)} ms</div></div>
        <div class="quota-item"><span class="metric-label">${escapeHtml(t("metricWorkerBusy"))}</span><div class="quota-val">${busyPct}%</div></div>
        <div class="quota-item"><span class="metric-label">${escapeHtml(t("metricEstP4Cpu"))}</span><div class="quota-val">~${estP4Pct}%</div></div>
        <div class="quota-item"><span class="metric-label">${escapeHtml(t("metricDamage"))}</span><div class="quota-val">${g?.lastDamageCount ?? 0}</div></div>
      </div>
      <div class="sparkline-grid">
        <div class="sparkline-card">
          <div class="sparkline-head"><span>${escapeHtml(t("fpsHistory"))}</span><strong>${g?.fps ?? 0} FPS</strong></div>
          ${renderSparklineSvg(fpsSeries, 60, "#0d6e66")}
        </div>
        <div class="sparkline-card">
          <div class="sparkline-head"><span>${escapeHtml(t("frameTimeHistory"))}</span><strong>${renderMs.toFixed(2)} ms</strong></div>
          ${renderSparklineSvg(msSeries, 16.67, "#b45309")}
        </div>
      </div>
      <div class="perf-note">${escapeHtml(t("cpuDiffNote"))}</div>
    `;
    return;
  }
  if (activeTab === "serial") {
    const supported = WebSerialMpx1Client.isSupported();
    const connected = serialClient.isConnected();
    if (!supported) {
      devtoolsBody.innerHTML = `
        <div class="serial-banner warn">${escapeHtml(t("serialUnsupported"))}</div>
      `;
      return;
    }
    const st = serialDeviceStatus;
    devtoolsBody.innerHTML = `
      <div class="dt-toolbar">
        <span class="badge ${connected ? "ok" : ""}" id="serial-state-badge">${escapeHtml(connected ? t("serialConnected") : t("serialDisconnected"))}</span>
        <button id="btn-serial-connect" class="btn-sm ${connected ? "danger" : "active"}" type="button" ${serialBusy ? "disabled" : ""}>
          ${escapeHtml(connected ? t("serialDisconnect") : t("serialConnect"))}
        </button>
        ${
          connected
            ? `
          <button id="btn-serial-refresh" class="btn-sm" type="button" ${serialBusy ? "disabled" : ""}>${escapeHtml(t("serialRefresh"))}</button>
          <button id="btn-serial-capture" class="btn-sm" type="button" ${serialBusy ? "disabled" : ""}>${escapeHtml(t("serialCapture"))}</button>
          <button id="btn-serial-logs" class="btn-sm ${serialLogPolling ? "active" : ""}" type="button">${escapeHtml(serialLogPolling ? t("serialStopLogs") : t("serialStreamLogs"))}</button>
          <label class="btn-sm" style="cursor:pointer;">
            ${escapeHtml(t("serialPushMpk"))}
            <input id="file-serial-mpk" type="file" accept=".bundle.bin,.mpk,.bin" hidden />
          </label>
          <button id="btn-serial-reboot" class="btn-sm danger" type="button" ${serialBusy ? "disabled" : ""}>${escapeHtml(t("serialReboot"))}</button>
        `
            : ""
        }
        ${serialInstallStatus ? `<span class="badge warn">${escapeHtml(serialInstallStatus)}</span>` : ""}
      </div>
      ${
        !connected
          ? `<div class="serial-banner">${escapeHtml(t("serialHint"))}</div>`
          : `
        ${
          st
            ? `<div class="quota-grid" style="margin-bottom:8px;">
          <div class="quota-item"><strong>Board / Chip</strong><div class="quota-val">${escapeHtml(st.board)} · ${escapeHtml(st.chip)}</div></div>
          <div class="quota-item"><strong>Firmware</strong><div class="quota-val">${escapeHtml(st.firmwareVersion)}</div></div>
          <div class="quota-item"><strong>Free SRAM / PSRAM</strong><div class="quota-val">${Math.round(st.freeSramBytes / 1024)} KiB / ${(st.freePsramBytes / (1024 * 1024)).toFixed(1)} MiB</div></div>
          <div class="quota-item"><strong>Storage</strong><div class="quota-val">${(st.storeUsedBytes / 1024).toFixed(0)} / ${(st.storeTotalBytes / 1024).toFixed(0)} KiB</div></div>
          <div class="quota-item"><strong>Active App</strong><div class="quota-val">${escapeHtml(st.activeAppId || "-")} (${escapeHtml(st.lifecycle)})</div></div>
          <div class="quota-item"><strong>Display / Wi-Fi</strong><div class="quota-val">${st.displayWidth}×${st.displayHeight} · ${st.wifiConnected ? "Wi-Fi ON" : "Wi-Fi OFF"}</div></div>
        </div>`
            : ""
        }
        <div class="serial-columns">
          <div class="serial-col">
            <div class="serial-col-title">${escapeHtml(t("serialDeviceApps"))} (${serialDeviceApps.length})</div>
            ${
              serialDeviceApps.length === 0
                ? `<div class="storage-empty">${escapeHtml(t("serialNoDeviceApps"))}</div>`
                : serialDeviceApps
                    .map(
                      (app) => `
                <div class="installed-app-row">
                  <div class="installed-app-meta">
                    <div class="installed-app-title">${escapeHtml(app.displayName)} ${app.active ? '<span class="badge ok">running</span>' : ""}</div>
                    <div class="installed-app-sub">${escapeHtml(app.appId)} · v${escapeHtml(app.version)} · ${Math.round(app.bundleSize / 1024)} KiB</div>
                  </div>
                  <button class="btn-sm" data-serial-start="${escapeHtml(app.appId)}" type="button">${escapeHtml(t("serialStart"))}</button>
                  <button class="btn-sm" data-serial-stop="${escapeHtml(app.appId)}" type="button">${escapeHtml(t("serialStop"))}</button>
                  <button class="btn-sm danger" data-serial-uninstall="${escapeHtml(app.appId)}" type="button">${escapeHtml(t("serialUninstall"))}</button>
                </div>
              `,
                    )
                    .join("")
            }
          </div>
          <div class="serial-col">
            <div class="serial-col-title">${escapeHtml(t("serialHardwareCapture"))}</div>
            ${
              serialCaptureUrl
                ? `<div class="serial-capture-wrap">
                    <img src="${serialCaptureUrl}" alt="Hardware screenshot" class="serial-capture-img" />
                    <div class="installed-app-sub">${serialCaptureMeta ? `${serialCaptureMeta.width}×${serialCaptureMeta.height} JPEG` : ""}</div>
                  </div>`
                : `<div class="storage-empty">${escapeHtml(t("serialNoCapture"))}</div>`
            }
          </div>
          <div class="serial-col">
            <div class="serial-col-title">${escapeHtml(t("serialLogsTitle"))} (${serialLogs.length})</div>
            <div class="serial-log-box">
              ${
                serialLogs.length === 0
                  ? `<div class="badge">${escapeHtml(t("serialNoLogs"))}</div>`
                  : serialLogs.slice(-80).map((line) => `<div class="log-line">${escapeHtml(line)}</div>`).join("")
              }
            </div>
          </div>
        </div>
      `
      }
    `;

    devtoolsBody.querySelector("#btn-serial-connect")?.addEventListener("click", async () => {
      if (serialClient.isConnected()) {
        stopSerialLogStream();
        await serialClient.disconnect();
        serialDeviceStatus = null;
        serialDeviceApps = [];
        renderDevtools();
        return;
      }
      serialBusy = true;
      renderDevtools();
      try {
        await serialClient.connect(115200);
        serialDeviceStatus = await serialClient.getDeviceStatus();
        serialDeviceApps = await serialClient.listAllApps();
        showToast(t("toastSerialConnected", { board: serialDeviceStatus.board }), "ok");
      } catch (err) {
        await serialClient.disconnect();
        showToast(t("toastSerialError", { err: err instanceof Error ? err.message : String(err) }), "err");
      } finally {
        serialBusy = false;
        renderDevtools();
      }
    });
    devtoolsBody.querySelector("#btn-serial-refresh")?.addEventListener("click", () => void refreshSerialDevice());
    devtoolsBody.querySelector("#btn-serial-capture")?.addEventListener("click", () => void captureSerialScreen());
    devtoolsBody.querySelector("#btn-serial-logs")?.addEventListener("click", () => {
      if (serialLogPolling) {
        stopSerialLogStream();
        renderDevtools();
      } else {
        startSerialLogStream();
      }
    });
    devtoolsBody.querySelector("#btn-serial-reboot")?.addEventListener("click", async () => {
      try {
        await serialClient.reboot();
        showToast(t("serialReboot"), "warn");
      } catch (err) {
        showToast(t("toastSerialError", { err: err instanceof Error ? err.message : String(err) }), "err");
      }
    });
    const mpkInput = devtoolsBody.querySelector("#file-serial-mpk") as HTMLInputElement | null;
    if (mpkInput) {
      mpkInput.onchange = () => {
        const f = mpkInput.files?.[0];
        mpkInput.value = "";
        if (f) void pushMpkToSerialDevice(f);
      };
    }
    devtoolsBody.querySelectorAll<HTMLButtonElement>("[data-serial-start]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await serialClient.startApp(btn.dataset.serialStart!);
          await refreshSerialDevice();
        } catch (err) {
          showToast(t("toastSerialError", { err: err instanceof Error ? err.message : String(err) }), "err");
        }
      };
    });
    devtoolsBody.querySelectorAll<HTMLButtonElement>("[data-serial-stop]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await serialClient.stopApp(btn.dataset.serialStop!);
          await refreshSerialDevice();
        } catch (err) {
          showToast(t("toastSerialError", { err: err instanceof Error ? err.message : String(err) }), "err");
        }
      };
    });
    devtoolsBody.querySelectorAll<HTMLButtonElement>("[data-serial-uninstall]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await serialClient.uninstallApp(btn.dataset.serialUninstall!);
          await refreshSerialDevice();
        } catch (err) {
          showToast(t("toastSerialError", { err: err instanceof Error ? err.message : String(err) }), "err");
        }
      };
    });
    return;
  }

  // Quotas & Diag tab
  const q = latestSnapshot?.quotas;
  const d = latestSnapshot?.lastAppDiagnostic;
  devtoolsBody.innerHTML = q
    ? `
    <div class="quota-grid">
      ${renderQuotaBar(t("quotaLinearMem"), `${(q.linearMemoryBytes / 1024).toFixed(0)} / ${(q.linearMemoryMaxBytes / 1024).toFixed(0)} KiB`, q.linearMemoryBytes, q.linearMemoryMaxBytes)}
      ${renderQuotaBar(t("quotaKvBytes"), `${q.kvUsedBytes} / ${q.kvMaxBytes} B`, q.kvUsedBytes, q.kvMaxBytes)}
      ${renderQuotaBar(t("quotaKvKeys"), `${q.kvKeyCount} / ${q.kvMaxKeys}`, q.kvKeyCount, q.kvMaxKeys)}
      ${renderQuotaBar(t("quotaTextures"), `${q.textureCount} / ${q.textureMaxCount}`, q.textureCount, q.textureMaxCount)}
      ${renderQuotaBar(t("quotaWatchdog"), `${q.watchdogPeakMs} / ${q.watchdogLimitMs} ms`, q.watchdogPeakMs, q.watchdogLimitMs)}
    </div>
    ${d ? `<div class="card" style="margin-top:8px;border-color:var(--err);"><strong>Last AppDiagnostic (${d.phase} / ${d.code})</strong><div>${escapeHtml(d.detail)}</div></div>` : ""}
    ${latestGpio.length > 0 ? `<div style="margin-top:8px;">GPIO: ${latestGpio.map((x) => `P${x.lineNumber}=${x.value}`).join(" · ")}</div>` : ""}
  `
    : `<div class="badge">${escapeHtml(t("quotaNoApp"))}</div>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// ---- Wire Controls ----
async function fetchWithTimeout(url: string, init: RequestInit | undefined, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function launchLoadedPackage(
  pkg: LoadedAppPackage,
  catalogId: string | null = null,
  catalogIndex = -1,
): Promise<void> {
  pocketLuaRunner.stop();
  lastPocketLuaSource = null;
  if (!screenOn) {
    wakeScreen();
  }
  noteUserActivity();
  currentPkg = pkg;
  currentCatalogId = catalogId;
  if (!catalogId && currentAdhocAppBytes) {
    deploySelectedAppId = "__adhoc__";
    appSelect.value = "";
  }
  if (runningCatalogIndex >= 0 && runningCatalogIndex !== catalogIndex) {
    sysui.restoreDefaultCover(runningCatalogIndex);
  }
  runningCatalogIndex = catalogIndex;
  savedSuspendedGuestFrame = null;
  savedGuestFrameForStatus = null;
  suspended = false;
  btnSuspend.textContent = t("suspend");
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
  const resp = await fetchWithTimeout(url, { cache: "no-store" }, 15_000);
  if (!resp.ok) throw new Error(`Failed to load ${url}: HTTP ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  if (
    url.toLowerCase().endsWith(".ccapp") ||
    label.toLowerCase().endsWith(".ccapp") ||
    url.toLowerCase().endsWith(".lua") ||
    label.toLowerCase().endsWith(".lua") ||
    isCcappArchive(bytes) ||
    isCclpPayload(bytes)
  ) {
    await launchPocketLuaBytes(bytes, label, catalogId);
    return;
  }
  const pkg = loadAppBuffer(bytes, label);
  if (!catalogId) {
    currentAdhocAppBytes = { appId: pkg.appId, title: pkg.title, version: pkg.version, bytes };
  }
  await launchLoadedPackage(pkg, catalogId, catalogIndex);
}

async function launchCatalogItem(item: AppCatalogEntry, preloadedPkg?: LoadedAppPackage): Promise<void> {
  const hint = item.packageUrl ?? item.appId;
  const needsImu = hint.includes("gravity-balls") || hint.includes("tilt");
  if (needsImu && !currentBoard.peripherals.imu) {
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
      message: `${item.title} requires IMU; auto-switched board to ${currentBoard.name}.`,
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
  pocketLuaRunner.stop();
  lastPocketLuaSource = null;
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
  btnSuspend.textContent = t("suspend");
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
  const prevLua = lastPocketLuaSource;
  pocketLuaRunner.stop();
  currentBoard = getBoardProfile(boardSelect.value);
  router.setBoard(currentBoard);
  await renderBoardShell();
  renderPeripheralsPanel();
  syncUrlParams();
  if (prevLua) {
    await syncBoardSysUi(false);
    await launchPocketLuaBytes(prevLua.bytes, prevLua.fileName, prevLua.catalogId);
  } else if (currentPkg) {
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
    if (isMpxBundle(bytes)) {
      const parsedApp = tryParseHardwareAppBundle(bytes);
      if (parsedApp) {
        stageHardwareAppBundle(bytes, f.name, parsedApp);
        return;
      }
      await applyCustomLanguageFontFile(bytes, f.name);
      return;
    }
    if (
      f.name.toLowerCase().endsWith(".ccapp") ||
      f.name.toLowerCase().endsWith(".lua") ||
      isCcappArchive(bytes) ||
      isCclpPayload(bytes)
    ) {
      await launchPocketLuaBytes(bytes, f.name);
      return;
    }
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
    showToast(t("toastInstallErr", { name: f.name, err: err instanceof Error ? err.message : String(err) }), "err");
    scheduleDevtoolsRender();
  }
};

fileFont.onchange = async () => {
  const f = fileFont.files?.[0];
  fileFont.value = "";
  if (!f) return;
  const fontBytes = new Uint8Array(await f.arrayBuffer());
  const parsedApp = tryParseHardwareAppBundle(fontBytes);
  if (parsedApp) {
    stageHardwareAppBundle(fontBytes, f.name, parsedApp);
    return;
  }
  await applyCustomLanguageFontFile(fontBytes, f.name);
};

// Top-bar selector controls ONLY the outer simulator workspace UI language.
// Device internal system locale & Noto language packs are managed inside Settings > Language, matching real hardware.
localeSelect.onchange = () => {
  applyHostI18n();
  persistSystemSettings(true);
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
    btnSuspend.textContent = t("suspend");
    btnSuspend.classList.remove("active");
    statusBadge.textContent = "running";
    statusBadge.className = "badge ok";
    return;
  }
  suspended = !suspended;
  btnSuspend.textContent = suspended ? t("resume") : t("suspend");
  btnSuspend.classList.toggle("active", suspended);
  router.sendCmd({ type: suspended ? "suspend" : "resume" });
};

btnReset.onclick = async () => {
  suspended = false;
  btnSuspend.textContent = t("suspend");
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
  showToast(t("toastScreenshotSaved", { w: shot.width, h: shot.height }), "ok");
  if (!devtoolsCollapsed && activeTab === "console") renderDevtools();
};

btnRecord.onclick = async () => {
  if (!presenter.isRecording()) {
    presenter.startRecording();
    btnRecord.textContent = t("recordStop");
    btnRecord.classList.add("recording");
    showToast(t("toastRecStarted"), "info");
  } else {
    const out = await presenter.stopRecording();
    btnRecord.textContent = t("recordStart");
    btnRecord.classList.remove("recording");
    if (out) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(out.blob);
      a.download = `micropixel-${currentBoard.id}-${Date.now()}.${out.ext}`;
      a.click();
      showToast(t("toastRecSaved", { ext: out.ext }), "ok");
    }
  }
};

btnMute.onclick = () => {
  mutedState = btnMute.classList.toggle("active");
  btnMute.textContent = mutedState ? t("unmute") : t("mute");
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
  btnDevtoolsToggle.textContent = devtoolsCollapsed ? t("devtoolsOpen") : t("devtoolsClose");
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

// Drag-to-resize DevTools drawer height
const devtoolsResizer = document.getElementById("devtools-resizer");
if (devtoolsResizer) {
  let resizing = false;
  let startY = 0;
  let startHeight = 252;
  devtoolsResizer.addEventListener("pointerdown", (ev) => {
    if (devtoolsCollapsed) return;
    resizing = true;
    startY = ev.clientY;
    startHeight = devtools.getBoundingClientRect().height;
    devtools.classList.add("resizing");
    devtoolsResizer.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });
  devtoolsResizer.addEventListener("pointermove", (ev) => {
    if (!resizing) return;
    const maxH = Math.max(220, Math.floor(window.innerHeight * 0.62));
    const nextH = Math.max(168, Math.min(maxH, Math.round(startHeight + (startY - ev.clientY))));
    devtools.style.setProperty("--dt-height", `${nextH}px`);
  });
  const endResize = (ev: PointerEvent) => {
    if (!resizing) return;
    resizing = false;
    devtools.classList.remove("resizing");
    if (devtoolsResizer.hasPointerCapture(ev.pointerId)) {
      devtoolsResizer.releasePointerCapture(ev.pointerId);
    }
  };
  devtoolsResizer.addEventListener("pointerup", endResize);
  devtoolsResizer.addEventListener("pointercancel", endResize);
}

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
  if (ev.key === "?" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    ev.preventDefault();
    setHelpModalVisible(helpModal.classList.contains("hidden"));
    return;
  }
  if (ev.key === "Escape" && !deployModal.classList.contains("hidden")) {
    ev.preventDefault();
    if (!deployBusy) setDeployModalVisible(false);
    return;
  }
  if (ev.key === "Escape" && !helpModal.classList.contains("hidden")) {
    ev.preventDefault();
    setHelpModalVisible(false);
    return;
  }
  if (!screenOn || rebooting) return;
  noteUserActivity();
  if (pocketLuaRunner.isRunning) {
    if (pocketLuaRunner.injectArrowKey(ev.key)) {
      ev.preventDefault();
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      returnHome();
      return;
    }
  }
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
  if (isMpxBundle(bytes)) {
    const parsedApp = tryParseHardwareAppBundle(bytes);
    if (parsedApp) {
      stageHardwareAppBundle(bytes, file.name, parsedApp);
      return;
    }
    await applyCustomLanguageFontFile(bytes, file.name);
    return;
  }
  if (
    file.name.toLowerCase().endsWith(".ccapp") ||
    file.name.toLowerCase().endsWith(".lua") ||
    isCcappArchive(bytes) ||
    isCclpPayload(bytes)
  ) {
    await launchPocketLuaBytes(bytes, file.name);
    return;
  }
  if (
    file.name.endsWith(".ttf") ||
    file.name.endsWith(".bundle.bin") ||
    file.name.endsWith(".cbin") ||
    isStaticTrueTypeFont(bytes)
  ) {
    await applyCustomLanguageFontFile(bytes, file.name);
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
    showToast(t("toastInstallErr", { name: file.name, err: err instanceof Error ? err.message : String(err) }), "err");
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
  const urlUiLang = params.get("uiLang");
  const urlLocale = params.get("locale");
  const restoredHostUiLang: "en" | "zh-CN" =
    urlUiLang && urlUiLang.toLowerCase().startsWith("zh")
      ? "zh-CN"
      : urlUiLang === "en"
        ? "en"
        : savedSettings.hostUiLang;

  // Restore installed device language pack from virtual NOR (IndexedDB), matching firmware LanguagePacks::Restore().
  const validLocales = ["en", "zh-CN", "zh-TW", "ja-JP", "ko-KR"];
  const restoredPack =
    urlLocale && validLocales.includes(urlLocale)
      ? await languagePackManager.ensureLocaleInstalledForUrl(urlLocale)
      : await languagePackManager.restoreSavedLocale(savedSettings.locale);

  activeLanguageTtfBytes = restoredPack.ttfBytes;
  router.setLanguageFontTtf(activeLanguageTtfBytes);

  const initialSettings: PersistedSystemSettings = {
    ...savedSettings,
    hostUiLang: restoredHostUiLang,
    locale: restoredPack.locale,
  };
  installedUserApps = savedUserApps;
  applySystemSettingsToUi(initialSettings);
  applyHostI18n(false);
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
  try {
    const pocketCatResp = await fetch("./artifacts/pocket-apps/catalog.json");
    if (pocketCatResp.ok) {
      const pocketCat = (await pocketCatResp.json()) as { apps: BuiltinAppCatalogItem[] };
      builtinCatalogItems = [...builtinCatalogItems, ...pocketCat.apps];
    }
  } catch {
    // Pocket Lua catalog optional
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
      const sessResp = await fetchWithTimeout("/api/sim/session.json", { cache: "no-store" }, 4000);
      if (sessResp.ok) {
        const sess = (await sessResp.json()) as {
          serverId?: string;
          board?: string;
          hasLocalApp?: boolean;
          localAppUrl?: string | null;
          localAppFileName?: string | null;
          localAppFormat?: string | null;
          localAppSha256?: string | null;
          hasFontPack?: boolean;
          fontPackUrl?: string | null;
          reloadToken?: number;
          buildState?: { status?: string; updatedAt?: number; error?: string | null; appId?: string | null; buildMs?: number };
        };

        const makeReloadKey = (
          serverId?: string | null,
          reloadToken?: number | null,
          sha256?: string | null,
        ): string => `${serverId ?? ""}:${reloadToken ?? 0}:${sha256 ?? ""}`;

        // Sync initial board from local bridge when the URL did not explicitly override ?board=...
        if (sess.board && !params.get("board") && sess.board !== currentBoard.id) {
          try {
            currentBoard = getBoardProfile(sess.board);
            boardSelect.value = currentBoard.id;
            router.setBoard(currentBoard);
            await renderBoardShell();
            renderPeripheralsPanel();
            syncUrlParams();
            await syncBoardSysUi(!sess.hasLocalApp && !initialAppMatch && !appUrl);
          } catch {
            // Keep default board if bridge reported an unknown profile
          }
        }

        let loadedBridgeFontPack = false;
        const willLoadInitialLocal = Boolean(sess.hasLocalApp && sess.localAppUrl && !appUrl);
        if (sess.hasFontPack && sess.fontPackUrl) {
          try {
            const fontResp = await fetchWithTimeout(sess.fontPackUrl, { cache: "no-store" }, 15_000);
            if (fontResp.ok) {
              loadedBridgeFontPack = await applyCustomLanguageFontFile(
                new Uint8Array(await fontResp.arrayBuffer()),
                "sim-bridge-font-pack",
                { relaunch: !willLoadInitialLocal },
              );
            }
          } catch {
            // Non-fatal: continue loading local app & starting hot-reload poller
          }
        }

        let lastReloadKey = makeReloadKey(sess.serverId, sess.reloadToken ?? 1, sess.localAppSha256);
        let lastFailedReloadKey = "";
        if (willLoadInitialLocal && sess.localAppUrl) {
          try {
            const initLabel =
              sess.localAppFileName ||
              (sess.localAppUrl.toLowerCase().includes(".ccapp") ? "local-app.ccapp" : "local-app.mpxsim");
            await loadAndRunUrl(`${sess.localAppUrl}?t=${encodeURIComponent(lastReloadKey)}`, initLabel);
          } catch (err) {
            lastFailedReloadKey = lastReloadKey;
            lastReloadKey = "";
            const msg = err instanceof Error ? err.message : String(err);
            logs.push({
              sequence: logs.length + 1,
              timestampUs: 0,
              level: 4,
              source: "host",
              appId: "",
              message: `Failed to load local app: ${msg}`,
            });
            showToast(`Failed to load local app: ${msg}`, "err");
            scheduleDevtoolsRender();
          }
        }
        let lastBuildUpdatedAt = sess.buildState?.updatedAt ?? 0;
        let lastSentLogSeq = 0;
        let bridgePollBusy = false;
        const AGENT_ACTIVE_WINDOW_MS = 20_000;
        let lastAgentActivityAt = 0;
        let consecutivePollErrors = 0;
        let sawBridgeWorkflow = Boolean(sess.hasLocalApp || (sess.buildState?.status && sess.buildState.status !== "idle"));

        if (sess.buildState?.status === "building") {
          lastAgentActivityAt = Date.now();
          setBridgeBannerState("building");
        } else if (sess.buildState?.status === "error") {
          const firstLine = (sess.buildState.error || "Build failed").split("\n").find((l) => l.trim().length > 0) || "Build failed";
          setBridgeBannerState("error", firstLine.slice(0, 120));
        } else if (sess.buildState?.updatedAt && Date.now() / 1000 - sess.buildState.updatedAt < AGENT_ACTIVE_WINDOW_MS / 1000) {
          lastAgentActivityAt = Math.round(sess.buildState.updatedAt * 1000);
          setBridgeBannerState("iterating");
        } else if (sess.hasLocalApp) {
          setBridgeBannerState("ready");
        }

        const sleepMs = (ms: number) => new Promise<void>((r) => window.setTimeout(r, Math.max(0, Math.min(ms, 10_000))));

        const keyCodeFromName = (raw: string): number => {
          const codeMap: Record<string, number> = {
            up: KeyCode.MICROPIXEL_KEY_UP,
            down: KeyCode.MICROPIXEL_KEY_DOWN,
            left: KeyCode.MICROPIXEL_KEY_LEFT,
            right: KeyCode.MICROPIXEL_KEY_RIGHT,
            confirm: KeyCode.MICROPIXEL_KEY_CONFIRM,
            enter: KeyCode.MICROPIXEL_KEY_CONFIRM,
            back: KeyCode.MICROPIXEL_KEY_BACK,
            menu: KeyCode.MICROPIXEL_KEY_MENU,
            south: KeyCode.MICROPIXEL_KEY_GAMEPAD_SOUTH,
            east: KeyCode.MICROPIXEL_KEY_GAMEPAD_EAST,
            west: KeyCode.MICROPIXEL_KEY_GAMEPAD_WEST,
            north: KeyCode.MICROPIXEL_KEY_GAMEPAD_NORTH,
          };
          return codeMap[raw.toLowerCase()] ?? KeyCode.MICROPIXEL_KEY_CONFIRM;
        };

        window.setInterval(async () => {
          if (bridgePollBusy) return;
          bridgePollBusy = true;
          try {
            const newLogs = logs.filter((e) => e.sequence > lastSentLogSeq);
            if (newLogs.length > 0) lastSentLogSeq = newLogs[newLogs.length - 1].sequence;
            try {
              await fetchWithTimeout(
                "/api/sim/bridge/telemetry",
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ snapshot: latestSnapshot, logs: newLogs }),
                },
                4000,
              );
            } catch {
              // Ignore transient telemetry post errors and still poll for reloads/commands
            }

            const pollResp = await fetchWithTimeout("/api/sim/bridge/poll", { cache: "no-store" }, 4000);
            if (!pollResp.ok) {
              consecutivePollErrors++;
              if (sawBridgeWorkflow && consecutivePollErrors >= 4) {
                bridgeBannerDismissedReady = false;
                setBridgeBannerState("disconnected");
              }
              return;
            }
            consecutivePollErrors = 0;
            const pollData = (await pollResp.json()) as {
              serverId?: string;
              commands?: Array<{ id: string; type: string; payload: Record<string, unknown> }>;
              reloadToken?: number;
              hasLocalApp?: boolean;
              localAppUrl?: string | null;
              localAppFileName?: string | null;
              localAppFormat?: string | null;
              localAppSha256?: string | null;
              hasFontPack?: boolean;
              fontPackUrl?: string | null;
              board?: string;
              buildState?: { status?: string; updatedAt?: number; error?: string | null; appId?: string | null; title?: string | null; buildMs?: number };
            };

            const commands = pollData.commands ?? [];
            const hasExplicitReloadCmd = commands.some((c) => c.type === "reload");
            const nextReloadKey = makeReloadKey(pollData.serverId, pollData.reloadToken, pollData.localAppSha256);
            const shouldHotReload = Boolean(
              pollData.hasLocalApp &&
                pollData.localAppUrl &&
                (hasExplicitReloadCmd || (nextReloadKey !== lastReloadKey && nextReloadKey !== lastFailedReloadKey)),
            );

            // Notify build errors cleanly without breaking the running frame, and update live Agent banner
            const bs = pollData.buildState;
            const buildChanged = Boolean(bs?.updatedAt && bs.updatedAt !== lastBuildUpdatedAt);
            const firstBuildErr =
              bs && bs.status === "error"
                ? ((bs.error || "Build failed").split("\n").find((l) => l.trim().length > 0) || "Build failed").slice(0, 120)
                : "";
            if (bs && bs.status === "error" && buildChanged) {
              lastBuildUpdatedAt = bs.updatedAt!;
              showToast(`Build error: ${firstBuildErr}`, "err");
            } else if (bs && bs.updatedAt) {
              lastBuildUpdatedAt = bs.updatedAt;
            }

            if (pollData.hasLocalApp || commands.length > 0 || (bs?.status && bs.status !== "idle")) {
              sawBridgeWorkflow = true;
            }
            if (bs?.status === "building" || shouldHotReload || commands.length > 0 || (buildChanged && bs?.status === "ok")) {
              lastAgentActivityAt = Date.now();
              bridgeBannerDismissedReady = false;
            }
            if (bs?.status === "building") {
              setBridgeBannerState("building");
            } else if (bs?.status === "error") {
              bridgeBannerDismissedReady = false;
              setBridgeBannerState("error", firstBuildErr);
            } else if (lastAgentActivityAt > 0 && Date.now() - lastAgentActivityAt < AGENT_ACTIVE_WINDOW_MS) {
              setBridgeBannerState("iterating");
            } else if (sawBridgeWorkflow) {
              setBridgeBannerState(bridgeBannerDismissedReady ? "hidden" : "ready");
            } else {
              setBridgeBannerState("hidden");
            }

            // Load bridge-provided font pack if it became available after initial page load (e.g. CJK auto-detect)
            if (pollData.hasFontPack && pollData.fontPackUrl && !loadedBridgeFontPack) {
              try {
                const fontResp = await fetchWithTimeout(pollData.fontPackUrl, { cache: "no-store" }, 15_000);
                if (fontResp.ok) {
                  loadedBridgeFontPack = await applyCustomLanguageFontFile(
                    new Uint8Array(await fontResp.arrayBuffer()),
                    "sim-bridge-font-pack",
                    { relaunch: !shouldHotReload },
                  );
                }
              } catch {
                // Non-fatal
              }
            }

            // Dynamic hot-reload whenever a new local .mpxsim is built (even if simulator booted before project existed
            // or sim_bridge.py restarted with a fresh reloadToken)
            let reloadOk = true;
            let reloadError = "";
            if (shouldHotReload && pollData.localAppUrl) {
              try {
                const reloadLabel =
                  pollData.localAppFileName ||
                  (pollData.localAppUrl.toLowerCase().includes(".ccapp") ? "local-app.ccapp" : "local-app.mpxsim");
                await loadAndRunUrl(
                  `${pollData.localAppUrl}?t=${encodeURIComponent(nextReloadKey)}`,
                  reloadLabel,
                );
                lastReloadKey = nextReloadKey;
                lastFailedReloadKey = "";
                const msNote = bs?.buildMs ? ` (${bs.buildMs}ms)` : "";
                const loadedTitle = pocketLuaRunner.currentApp?.title || currentPkg?.title || "local app";
                showToast(`Hot-reloaded ${loadedTitle}${msNote}`, "ok");
              } catch (err) {
                reloadOk = false;
                reloadError = err instanceof Error ? err.message : String(err);
                lastFailedReloadKey = nextReloadKey;
                logs.push({
                  sequence: logs.length + 1,
                  timestampUs: 0,
                  level: 4,
                  source: "host",
                  appId: "",
                  message: `Hot-reload failed: ${reloadError}`,
                });
                showToast(`Hot-reload failed: ${reloadError}`, "err");
                scheduleDevtoolsRender();
              }
            }

            for (const cmd of commands) {
              if (cmd.type === "reload") {
                await fetchWithTimeout(
                  "/api/sim/bridge/respond",
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      id: cmd.id,
                      result: reloadOk ? { ok: true } : { ok: false, error: reloadError || "Reload failed" },
                    }),
                  },
                  4000,
                );
              } else if (cmd.type === "screenshot") {
                const shot = await presenter.capturePngWithHash();
                const buf = new Uint8Array(await shot.blob.arrayBuffer());
                let bin = "";
                for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
                await fetchWithTimeout(
                  "/api/sim/bridge/telemetry",
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      screenshotPngBase64: btoa(bin),
                      width: shot.width,
                      height: shot.height,
                    }),
                  },
                  8000,
                );
                await fetchWithTimeout(
                  "/api/sim/bridge/respond",
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ id: cmd.id, result: { ok: true, width: shot.width, height: shot.height, sha256: shot.sha256 } }),
                  },
                  4000,
                );
              } else if (cmd.type === "set_board") {
                const requestedBoard = String(cmd.payload.board ?? "").trim();
                try {
                  const nextBoard = getBoardProfile(requestedBoard);
                  if (nextBoard.id !== currentBoard.id) {
                    currentBoard = nextBoard;
                    boardSelect.value = currentBoard.id;
                    router.setBoard(currentBoard);
                    await renderBoardShell();
                    renderPeripheralsPanel();
                    syncUrlParams();
                    if (pocketLuaRunner.isRunning && lastPocketLuaSource) {
                      await launchPocketLuaBytes(
                        lastPocketLuaSource.bytes,
                        lastPocketLuaSource.fileName,
                        lastPocketLuaSource.catalogId,
                      );
                    } else if (currentPkg) {
                      await syncBoardSysUi(false);
                      setLauncherVisible(false);
                      router.setPresenterPaused(false);
                      await router.launchApp(currentPkg);
                    } else {
                      await syncBoardSysUi(true);
                    }
                  }
                  await fetchWithTimeout(
                    "/api/sim/bridge/respond",
                    {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        id: cmd.id,
                        result: {
                          ok: true,
                          board: currentBoard.id,
                          width: currentBoard.display?.width ?? 0,
                          height: currentBoard.display?.height ?? 0,
                        },
                      }),
                    },
                    4000,
                  );
                } catch (err) {
                  await fetchWithTimeout(
                    "/api/sim/bridge/respond",
                    {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ id: cmd.id, result: { ok: false, error: err instanceof Error ? err.message : String(err) } }),
                    },
                    4000,
                  );
                }
              } else if (cmd.type === "input") {
                const ops = (cmd.payload.operations as Array<Record<string, unknown>>) ?? [];
                const sendTouch = (phase: number, id: number, x: number, y: number, pressure = 0) => {
                  if (pocketLuaRunner.isRunning) {
                    pocketLuaRunner.injectTouch(phase, x, y);
                  } else {
                    router.injectTouch(phase, id, x, y, pressure);
                  }
                };
                for (const op of ops) {
                  const kind = String(op.type ?? "").toLowerCase();
                  if (kind === "wait") {
                    await sleepMs(Number(op.ms ?? op.durationMs ?? 100));
                  } else if (kind === "tap") {
                    const x = Number(op.x ?? 0);
                    const y = Number(op.y ?? 0);
                    const id = Number(op.id ?? 0);
                    const holdMs = Math.max(40, Number(op.holdMs ?? 85));
                    sendTouch(1, id, x, y, Number(op.pressurePerMille ?? 0));
                    await sleepMs(holdMs);
                    sendTouch(3, id, x, y, 0);
                    await sleepMs(40);
                  } else if (kind === "swipe") {
                    const x1 = Number(op.x1 ?? op.fromX ?? 0);
                    const y1 = Number(op.y1 ?? op.fromY ?? 0);
                    const x2 = Number(op.x2 ?? op.toX ?? 0);
                    const y2 = Number(op.y2 ?? op.toY ?? 0);
                    const id = Number(op.id ?? 0);
                    const steps = Math.max(2, Math.min(30, Number(op.steps ?? 8)));
                    const stepMs = Math.max(12, Math.round(Number(op.durationMs ?? 240) / steps));
                    sendTouch(1, id, x1, y1, 0);
                    await sleepMs(stepMs);
                    for (let s = 1; s <= steps; s++) {
                      const ratio = s / steps;
                      sendTouch(2, id, Math.round(x1 + (x2 - x1) * ratio), Math.round(y1 + (y2 - y1) * ratio), 0);
                      await sleepMs(stepMs);
                    }
                    sendTouch(3, id, x2, y2, 0);
                    await sleepMs(40);
                  } else if (kind === "touch") {
                    const p = op.phase === "down" ? 1 : op.phase === "move" ? 2 : op.phase === "up" ? 3 : 4;
                    sendTouch(p, Number(op.id ?? 0), Number(op.x ?? 0), Number(op.y ?? 0), Number(op.pressurePerMille ?? 0));
                    if (op.delayMs) await sleepMs(Number(op.delayMs));
                  } else if (kind === "key") {
                    const rawCode = String(op.code ?? "confirm").toLowerCase();
                    if (pocketLuaRunner.isRunning) {
                      const arrowMap: Record<string, string> = {
                        up: "ArrowUp",
                        down: "ArrowDown",
                        left: "ArrowLeft",
                        right: "ArrowRight",
                        confirm: "Enter",
                        enter: "Enter",
                      };
                      const keyName = arrowMap[rawCode];
                      if (keyName) pocketLuaRunner.injectArrowKey(keyName);
                      await sleepMs(40);
                    } else {
                      const code = keyCodeFromName(rawCode);
                      const phaseStr = String(op.phase ?? "press").toLowerCase();
                      if (phaseStr === "press") {
                        router.injectKey(code, 1, 0);
                        await sleepMs(Math.max(40, Number(op.holdMs ?? 85)));
                        router.injectKey(code, 3, 0);
                        await sleepMs(40);
                      } else {
                        const phase = phaseStr === "down" ? 1 : phaseStr === "repeat" ? 2 : phaseStr === "up" ? 3 : 4;
                        router.injectKey(code, phase, Number(op.repeatCount ?? 0));
                        if (op.delayMs) await sleepMs(Number(op.delayMs));
                      }
                    }
                  } else if (kind === "imu") {
                    const ax = Number(op.ax ?? 0);
                    const ay = Number(op.ay ?? 0);
                    const az = Number(op.az ?? 9.81);
                    router.sendCmd({ type: "sensor", kind: SensorKind.MICROPIXEL_SENSOR_ACCELERATION, values: [ax, ay, az, 0] });
                    if (op.gx !== undefined || op.gy !== undefined || op.gz !== undefined) {
                      router.sendCmd({
                        type: "sensor",
                        kind: SensorKind.MICROPIXEL_SENSOR_ANGULAR_VELOCITY,
                        values: [Number(op.gx ?? 0), Number(op.gy ?? 0), Number(op.gz ?? 0), 0],
                      });
                    }
                    if (op.delayMs) await sleepMs(Number(op.delayMs));
                  }
                }
                await fetchWithTimeout(
                  "/api/sim/bridge/respond",
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ id: cmd.id, result: { ok: true, count: ops.length } }),
                  },
                  4000,
                );
              }
            }
          } catch {
            consecutivePollErrors++;
            if (sawBridgeWorkflow && consecutivePollErrors >= 4) {
              bridgeBannerDismissedReady = false;
              setBridgeBannerState("disconnected");
            }
          } finally {
            bridgePollBusy = false;
          }
        }, 350);
      }
    } catch {
      // Pure static deployment without local `sim_bridge.py`
    }
  }
}

void init();
