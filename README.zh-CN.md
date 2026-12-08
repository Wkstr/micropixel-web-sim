# MicroPixel Web 模拟器

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/ci.yml/badge.svg)](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/ci.yml)
[![Deploy to GitHub Pages](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/deploy-pages.yml/badge.svg)](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/deploy-pages.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

面向 **免编译 Pocket Lua 5.4.9（`.lua` / `.ccapp`）** 与 [MicroPixel](https://micropixel.ai) Guest WebAssembly（ABI 2.0）应用的纯浏览器与 Node.js 无头模拟器——无需实体 ESP32 开发板、无需 C++ 编译器/WASI-SDK、无需 ESP-IDF 或 `wamrc` 即可开发、预览并一键下发应用。

**在线体验：** https://wkstr.github.io/micropixel-web-sim/

https://github.com/user-attachments/assets/b5e11390-ce47-4538-ad5f-9e965826ea42

## 一句话用 AI 开发免编译 Lua 应用（零配置 Vibe Coding）

无需实体开发板、无需 C++ 编译器 / WASI-SDK / `wamrc`、无需配置 MCP，直接把下面这段提示词复制给 **Claude Code / Cursor / Codex / Antigravity / pi**（首次自动克隆，后续自动复用本地仓库）：

```text
如果当前目录或 `./micropixel-web-sim` 已有仓库则直接复用（保留已有改动，无需重复克隆），否则用 `--depth 1` 克隆 https://github.com/Wkstr/micropixel-web-sim 。先阅读仓库内的 `AGENTS.md` 和 `.agents/skills/micropixel-vibe-coding/SKILL.md` 并严格按其中「Lua 优先、免编译」流程执行：默认使用纯 Lua 5.4.9 脚本（`lua/main.lua` -> `.ccapp`，无需编译，除非我明确要求才用 C++）。先检查 `workspace-apps/` 下的现有项目，再询问我要新建什么应用/游戏还是修改已有应用，以及目标板型（默认 reTerminal D1001），随后自主完成环境检查、Lua 开发、毫秒级 `.ccapp` 打包、模拟器视觉与交互自检并交付，未经确认不烧录真机。
```

> 如果你已经在克隆好的 `micropixel-web-sim` 目录中启动了 AI 工具，无需再贴整段提示词，直接说「帮我做一个 xxx 应用」或「修改 `workspace-apps/xxx`」即可（工具会自动读取 `AGENTS.md` 与 `.agents/skills/`，默认用免编译 Lua 开发）。

## 核心特性

- **免编译 Pocket Lua 5.4.9 Vibe Coding（默认主路径）**：内置 `artifacts/pocket-lua.wasm` 与 `artifacts/pocket-codecraft-sdk.json`，纯 Lua 脚本（`codecraft` / `codecraft.ui` / `pocket.*`）同时兼容 **reTerminal D1001（800×1280）** 与 **Seeed XIAO Pocket（480×480）**，毫秒级打包 `.ccapp` 热重载预览，并可直接通过 Web Serial 免编译下发到 D1001 真机（无需 `wamrc`）。
- **原生 Guest Wasm 沙箱执行（可选 C++23）**：在独立 Web Worker 中原生运行 `.wasm` / `.mpxsim` 应用（主路径 `SharedArrayBuffer` + `Atomics.wait`，静态托管由 `coi-serviceworker.js` 自动激活并支持 WebAssembly JSPI 回退），内置 3000 ms Watchdog 死循环强杀。
- **真机同源 LVGL 9.6 D1001 系统 UI**：`artifacts/micropixel-sysui.wasm` 直接编译自 MicroPixel `portrait_800x1280` 的真实 `SquareSystemUi`（3 列应用大厅、顶部下拉控制中心、系统设置、3 套主题、5 语言切换，以及底部上滑/Home 挂起返回大厅——保留实时画面缩略图与零状态丢失秒级恢复）。
- **同源渲染与音频内核**：`artifacts/micropixel-core.wasm` 由 MicroPixel 真机零 ESP 依赖 C++23 源码直接编译，完整复用 `GuestScene`、`AppSurfaceCompositor`、`SoftwarePixelCompositor`、全部 10 种 DirectSurface `raster_kernels`、字体光栅化与 4 波形 `AudioMixer`。
- **D1001 外设仿真与调试工具**：内置 LSM6DS3TR-C 6 轴 IMU 二维倾角交互面板（含 8 字形轨迹与 CSV/JSON 轨迹回放）、Suspend/Resume（冻结单调时钟）、虚拟 GPIO/电池/震动马达/游戏手柄、PNG 截图、60 FPS 录屏、IndexedDB 私有 KV 持久化（严格复现 `runtime_nvs` 配额）及按需采样的 DevTools。
- **确定性无头测试**：通过 `@micropixel/cli-headless` 在 Node.js 中执行确定性场景剧本与 9 个内置应用的 SHA-256 黄金帧回归校验。

## 支持板型

| 板型 ID | 设备名称 | 芯片 | 分辨率与格式 | 屏幕形态 / 安全区 | 特征外设 |
|---|---|---|---|---|---|
| `reterminal-d1001` *(默认)* | Seeed reTerminal D1001 | ESP32-P4 | 800×1280 (RGB565) | 竖屏，自带 SVG 外壳 | 3 点触控、LSM6DS3TR-C 6 轴 IMU、ES8311 音频、电池、电源键、免编译 Lua + WAMR 双引擎 |
| `xiao-pocket` | Seeed XIAO Pocket | ESP32-S3 | 480×480 (RGB565) | 方形 | 触控、6 轴 IMU、音频、电池、原生 Pocket Lua 5.4.9 |
| `metalio-claw4` | Metalio-Claw4 | ESP32-P4 | 720×720 (BGR888) | 方形 | 5 点触控、加速度+磁力计、马达、电池、GPIO |
| `m5stack-tab5` | M5Stack Tab5 | ESP32-P4 | 720×1280 (RGB565) | 竖屏 | 5 点触控、6 轴 IMU、电池、20 路 GPIO |
| `ksdiy-p4c5` / `ksdiy-p4c5-landscape` | KSDIY ESP32-P4C5 | ESP32-P4 | 480×800 / 800×480 | 竖屏 / 横屏 | 触控、6 轴 IMU、电池 |
| `esp-mosaico` | ESP-Mosaico | ESP32-S31 | 480×480 (RGB565) | 圆角（24 px 安全区） | 5 点触控、6 轴 IMU+磁力计、马达、电池、GPIO |
| `sensecap-watcher` | SenseCAP Watcher | ESP32-S3 | 412×412 (RGB565) | 圆形（60 px 安全区） | 触控、旋转编码器+按压、电池 |
| `esp-box-3` | ESP32-S3-BOX-3 | ESP32-S3 | 320×240 (RGB565 大端) | 横屏 | 触控、6 轴 IMU、12 路 GPIO |
| `szpi-esp32s3` | 立创实战派 ESP32-S3 | ESP32-S3 | 320×240 (RGB565 大端) | 横屏 | 触控、6 轴 IMU、2 路 GPIO |
| `m5stack-cores3` | M5Stack CoreS3 | ESP32-S3 | 320×240 (RGB565 大端) | 横屏 | 触控、6 轴 IMU、电池 |
| `null` | Null 无头门禁 | ESP32-P4 | 无 | 无头 | 全部可选外设不可用 |

## 使用方式

打开 [在线模拟器](https://wkstr.github.io/micropixel-web-sim/)，在顶栏 **Built-in Apps** 中可直接体验 9 个内置示例应用（`blocks`、`snake`、`jump-jump`、`maze-evil`、`tomb-explorer`、`gravity-balls`、`tilt`、`sdk-demo`、`chinese-demo`），可在设备内 **设置 → 语言** 中按真机同款流程下载并安装官方 Noto `MPXBNDL` 语言包，也可以将本地 `.wasm`、`.mpxsim` 或 `.bundle.bin` / `.ttf` 语言包直接拖入窗口运行。

### 键盘快捷键

| 按键 | MicroPixel 语义键 |
|---|---|
| `方向键` | 上 / 下 / 左 / 右 |
| `Enter` / `Space` | 确认（Confirm） |
| `Esc` / `Backspace` | 返回（Back） |
| `M` | 菜单（Menu） |
| `Z` / `X` / `A` / `S` | 手柄 South / East / West / North |

同时支持通过浏览器 Gamepad API 接入实体游戏手柄。

### URL 参数

- `?board=<board-id>` — 指定初始板型（例如 `?board=sensecap-watcher`）
- `?app=<app-id>` — 自动启动指定内置应用（例如 `?app=snake`）
- `?embed=1` — 精简嵌入模式，适用于 `<iframe>`

## 本地开发

环境要求：Node.js >= 22、pnpm 10+。

```bash
pnpm install
pnpm run build
pnpm run serve
# 浏览器访问 http://127.0.0.1:4178
```

前端热更新开发模式：

```bash
pnpm run dev
```

## AI Vibe Coding（Lua 免编译通用 Skill + `scripts/vibe.py`）

不依赖任何 MCP 配置，也无需安装 C++ 编译器，适用于 **pi / Claude Code / Cursor / Codex / Antigravity / OpenCode** 等任意本地 AI 编程工具（仓库自带 `AGENTS.md`、`CLAUDE.md` 与 `.agents/skills/micropixel-vibe-coding/SKILL.md`）：

1. **一句话开干**：直接把顶部的一句话提示词发给你的 AI 工具即可，AI 会默认编写纯 **Pocket Lua 5.4.9**（`lua/main.lua`），调用 `python3 scripts/vibe.py` 毫秒级免编译打包 `.ccapp`、热重载浏览器预览并完成截屏视觉与交互自检。
2. **手动监听模式（可选）**：也可以直接监听某个本地 Lua 项目并自动打开浏览器：
   ```bash
   python3 server/sim_bridge.py --project /path/to/my-lua-app --watch --open
   ```
   预览满意后，点击浏览器顶栏 **部署到真机**：Lua `.ccapp` 应用无需 `wamrc` 编译，直接封装为 `MPXBNDL` 经 Web Serial 秒级下发至 D1001 真机（传统 C++ `.mpxsim` 应用仍保留浏览器内置 `wamrc-riscv32.wasm` 编译刷机能力）。
3. **远程 SSH 开发预览与刷机**：如果 AI 和模拟器跑在远程 Linux/SSH 服务器上，在本地电脑执行端口转发：
   ```bash
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4178:127.0.0.1:4178 USER@HOST
   ```
   随后在本地 Chrome / Edge 打开 `http://127.0.0.1:4178/`，即可同时获得本地实时预览和本机 USB Web Serial 一键刷机能力。

### 运行测试

```bash
pnpm run test                              # Vitest 单元测试（@micropixel/sim-core）
pnpm run test:apps                         # 9 个内置应用无头冒烟测试
python3 -m unittest tests/test_web_sim.py  # 打包与本地 COOP/COEP 服务桥单测
```

## 同步上游 MicroPixel 更新

本仓库已内置预编译的 `artifacts/micropixel-core.wasm`、官方 Noto 语言包与 9 个 `.mpxsim` 应用包，因此日常前端构建、CI 与静态部署均无需安装 WASI-SDK 或 ESP-IDF。

当上游 `micropixel` 仓库更新 ABI、板型配置、渲染/音频内核或示例应用时，可在本地（需安装 WASI-SDK）一键同步：

```bash
MICROPIXEL_ROOT=../micropixel pnpm run sync:upstream
pnpm run build && pnpm run test && pnpm run test:apps
```

如需同时编译并运行上游全部 23 项 ABI 一致性测试：

```bash
MICROPIXEL_ROOT=../micropixel pnpm run sync:conformance
pnpm run test:conformance
```

## 目录结构

```text
├── apps/web/                 # 浏览器前端（Vite、Web Worker、AudioWorklet、板型皮肤）
├── packages/sim-core/        # 同构 ABI 2.0 宿主运行时（浏览器 + Node.js 共享）
├── packages/cli-headless/    # Node.js 确定性场景与一致性测试运行器
├── artifacts/                # 预编译的 micropixel-core.wasm、micropixel-sysui.wasm、官方 Noto 语言包与 9 个内置 .mpxsim
├── core/                     # C++23 core_exports.cpp、垫片头与 WASI-SDK 构建脚本
├── sysui/                    # D1001 LVGL 9.6 SquareSystemUi WASI-SDK 垫片与构建脚本
├── scripts/                  # 上游同步脚本与 ABI/板型配置生成器
├── server/                   # 本地 COOP/COEP HTTP 服务与 CLI 控制桥
└── tests/                    # Python 打包与 HTTP 桥单元测试
```

## 许可证

采用 [Apache-2.0](LICENSE) 许可证。
