# MicroPixel Web 模拟器

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/ci.yml/badge.svg)](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/ci.yml)
[![Deploy to GitHub Pages](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/deploy-pages.yml/badge.svg)](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/deploy-pages.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

面向 [MicroPixel](https://micropixel.ai) Guest WebAssembly 应用（ABI 2.0）的纯浏览器与 Node.js 无头模拟器——无需实体 ESP32 开发板、ESP-IDF 或 `wamrc` 即可运行与调试应用。

**在线体验：** https://wkstr.github.io/micropixel-web-sim/

## 一句话用 AI 开发 MicroPixel 应用（零配置 Vibe Coding）

无需实体开发板、无需手动安装 `wamrc` 或配置 MCP，直接把下面这段提示词复制给 **Claude Code / Cursor / Codex / Antigravity** 即可开始：

```text
请直接下载完整项目源码：https://github.com/Wkstr/micropixel-web-sim 。基于这个项目，先询问我要开发什么 MicroPixel 应用或游戏，以及目标开发板（默认 reTerminal D1001）。
先阅读仓库根目录的 AGENTS.md 和 skills/micropixel-vibe-coding/SKILL.md，运行 `python3 scripts/vibe.py setup` 自行准备 MicroPixel SDK、WASI-SDK 与模拟器环境（无需安装本地 wamrc）。
保留已有修改，在 `workspace-apps/` 下新建项目开发。参考 SDK 接口重新设计原创应用界面与交互，不照搬 demo；适配目标屏幕安全区，中文界面检查字体覆盖。关键需求不明确时询问，其余自主完成。
使用 `python3 scripts/vibe.py preview` 热重载预览并自行查看截屏与交互测试结果，修复视觉和逻辑问题后，交付可运行的 `.mpxsim` 与本地预览链接，说明测试结果与未验证项。完成后主动询问是否要到网页点击「部署到真机」进行刷机测试，未经确认不烧录。
```

## 核心特性

- **原生 Guest Wasm 沙箱执行**：在独立 Web Worker 中原生运行 `.wasm` / `.mpxsim` 应用（主路径 `SharedArrayBuffer` + `Atomics.wait`，静态托管由 `coi-serviceworker.js` 自动激活并支持 WebAssembly JSPI 回退），内置 3000 ms Watchdog 死循环强杀。
- **真机同源 LVGL 9.6 D1001 系统 UI**：`artifacts/micropixel-sysui.wasm` 直接编译自 MicroPixel `portrait_800x1280` 的真实 `SquareSystemUi`（3 列应用大厅、顶部下拉控制中心、系统设置、3 套主题、5 语言切换，以及底部上滑/Home 挂起返回大厅——保留实时画面缩略图与零状态丢失秒级恢复）。
- **同源渲染与音频内核**：`artifacts/micropixel-core.wasm` 由 MicroPixel 真机零 ESP 依赖 C++23 源码直接编译，完整复用 `GuestScene`、`AppSurfaceCompositor`、`SoftwarePixelCompositor`、全部 10 种 DirectSurface `raster_kernels`、字体光栅化与 4 波形 `AudioMixer`。
- **D1001 外设仿真与调试工具**：内置 LSM6DS3TR-C 6 轴 IMU 二维倾角交互面板（含 8 字形轨迹与 CSV/JSON 轨迹回放）、Suspend/Resume（冻结单调时钟）、虚拟 GPIO/电池/震动马达/游戏手柄、PNG 截图、60 FPS 录屏、IndexedDB 私有 KV 持久化（严格复现 `runtime_nvs` 配额）及按需采样的 DevTools。
- **确定性无头测试**：通过 `@micropixel/cli-headless` 在 Node.js 中执行确定性场景剧本与 9 个内置应用的 SHA-256 黄金帧回归校验。

## 支持板型

| 板型 ID | 设备名称 | 芯片 | 分辨率与格式 | 屏幕形态 / 安全区 | 特征外设 |
|---|---|---|---|---|---|
| `reterminal-d1001` *(默认)* | Seeed reTerminal D1001 | ESP32-P4 | 800×1280 (RGB565) | 竖屏，自带 SVG 外壳 | 3 点触控、LSM6DS3TR-C 6 轴 IMU、ES8311 音频、电池、电源键 |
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

## AI Vibe Coding（Claude Code / Cursor / Codex / Antigravity）

支持让本地 AI 编程工具直接驱动模拟器完成 **「一句话生成 → 增量编译与浏览器自动热重载 → AI 截屏自检与交互修 Bug → 网页一键刷真机」**，开发阶段无需实体开发板，也不需要本地安装 `wamrc`：

1. **接入内置零依赖 Stdio MCP Server**（`server/vibe_mcp.py`）：
   - **Claude Code**：
     ```bash
     claude mcp add micropixel-sim -- python3 /绝对路径/micropixel-web-sim/server/vibe_mcp.py
     ```
   - **Cursor**（`.cursor/mcp.json`）/ **Antigravity**（`mcp_config.json`）：
     ```json
     {
       "mcpServers": {
         "micropixel-sim": {
           "command": "python3",
           "args": ["/绝对路径/micropixel-web-sim/server/vibe_mcp.py"]
         }
       }
     }
     ```
   - **Codex**（`~/.codex/config.toml`）：
     ```toml
     [mcp_servers.micropixel-sim]
     command = "python3"
     args = ["/绝对路径/micropixel-web-sim/server/vibe_mcp.py"]
     ```
2. **加载 Skill**：将 [skills/micropixel-vibe-coding/SKILL.md](skills/micropixel-vibe-coding/SKILL.md) 放入对应 AI 工具的 skills 目录。
3. **手动监听模式（可选）**：也可以直接监听某个本地项目并自动打开浏览器：
   ```bash
   python3 server/sim_bridge.py --project /path/to/my-app --watch --open
   ```
   预览满意后，点击浏览器顶栏 **部署到真机**，页面将按需懒加载纯浏览器 `wamrc-riscv32.wasm`（支持 Cache Storage 离线缓存）并经 Web Serial 直接刷入 RISC-V 开发板（D1001 / Claw4 / Tab5 / P4C5 / Mosaico）。
4. **远程 SSH 开发预览与刷机**：如果 AI 和模拟器跑在远程 Linux/SSH 服务器上，在本地电脑执行端口转发：
   ```bash
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4178:127.0.0.1:4178 USER@HOST
   ```
   随后在本地 Chrome / Edge 打开 `http://127.0.0.1:4178/`，即可同时获得本地实时预览和本机 USB Web Serial 一键刷机能力（仓库已内置 `.mcp.json`、`.cursor/mcp.json`、`.codex/config.toml`、`CLAUDE.md` 与 `.agents/skills/` 自动发现配置）。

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
