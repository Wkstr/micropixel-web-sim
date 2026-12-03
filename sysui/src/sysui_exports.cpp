// SPDX-License-Identifier: Apache-2.0
// Flat C ABI reactor exports for micropixel-sysui.wasm (Seeed reTerminal D1001 portrait_800x1280).
// Runs MicroPixel's real LVGL 9.6 SquareSystemUi completely isolated from the Guest Web Worker
// so there is zero WASM-in-WASM and zero lv_timer_handler() re-entrancy.

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#include "device/contracts/input.hpp"
#include "esp_timer.h"
#include "host/ui/lvgl/square_common/profiles/portrait_800x1280.hpp"
#include "host/ui/lvgl/square_common/square_presentation.hpp"
#include "host/ui/lvgl/square_common/square_system_ui.hpp"
#include "host/ui/lvgl/square_common/square_ui_state.hpp"
#include "host/ui/lvgl/square_common/status_layer_transition.hpp"
#include "host/ui/system_locale.hpp"
#include "host/ui/system_ui.hpp"
#include "lvgl.h"
#include "platform/lvgl/fonts/system_fonts.hpp"
#include "platform/lvgl/guest_graphics_engine.hpp"
#include "work/background_executor.hpp"

namespace micropixel::sysui_sim {
void SetMonotonicTimeUs(int64_t now_us);
void DrainBackgroundJobs();
bool InstallLanguageTtf(const uint8_t* bytes, uint32_t length);
}  // namespace micropixel::sysui_sim

namespace {

using namespace micropixel;
using namespace micropixel::host_ui;
using namespace micropixel::host_ui::lvgl::square_common;

constexpr uint32_t kWidth = 800U;
constexpr uint32_t kHeight = 1280U;
constexpr uint32_t kBpp = 4U;  // LV_COLOR_FORMAT_XRGB8888 (memory order B, G, R, X)

// Host events polled by JS HostRouter after each mp_sysui_tick().
enum HostEventType : uint32_t {
    kHostEventNone = 0U,
    kHostEventLaunchApp = 1U,        // arg0 = app_index
    kHostEventStopApp = 2U,          // arg0 = app_index
    kHostEventSuspendToHall = 3U,    // arg0 = 0
    kHostEventSetBrightness = 4U,    // arg0 = percent (0..100)
    kHostEventSetVolume = 5U,        // arg0 = percent (0..100)
    kHostEventSetTheme = 6U,         // arg0 = theme (0=PureBlack, 1=DeepBlue, 2=SoftIvory)
    kHostEventSetLocale = 7U,        // arg0 = locale index (0=en, 1=zh-CN, 2=zh-TW, 3=ja-JP, 4=ko-KR)
    kHostEventOpenStatusLayer = 8U,  // arg0 = 0 (overlay opened while in foreground)
    kHostEventCloseStatusLayer = 9U, // arg0 = 0
    kHostEventPowerOff = 10U,        // arg0 = 0
    kHostEventPerfOverlay = 11U,     // arg0 = 0/1
    kHostEventSetWifi = 12U,         // arg0 = enabled (0/1)
    kHostEventSetAutoSleep = 13U,    // arg0 = enabled (0/1), arg1 = minutes
    kHostEventUninstallApp = 14U,    // arg0 = app_index
    kHostEventFormatExternalStorage = 15U,  // arg0 = 0
    kHostEventLanguageSelect = 16U,  // arg0 = locale_idx (start preflight check)
    kHostEventLanguageConfirm = 17U, // arg0 = locale_idx (user confirmed download/install)
    kHostEventLanguageCancel = 18U,  // arg0 = 0 (user cancelled sheet / left language view)
};

struct HostEvent {
    uint32_t type{};
    uint32_t arg0{};
    uint32_t arg1{};
};

enum class ActivePage {
    kHall,
    kForeground,
    kSystemMenu,
    kAppearance,
    kSystemInfo,
    kPowerManagement,
    kAppManagement,
    kWifiSettings,
    kRemoteControl,
};

struct StoredAppEntry {
    std::string id;
    std::string app_id;
    std::string title;
    std::string version;
    uint32_t size_kib{128U};
    bool external_storage{false};
    std::vector<uint8_t> cover_rgb888;
    uint32_t cover_w{};
    uint32_t cover_h{};
    uint64_t cover_cache_key{};
};

// Minimal device::Input feeding browser pointer events directly into SystemGestureRouter.
class SimTouchInput final : public device::Input {
   public:
    int32_t GetInfo(micropixel_input_info_t& info) override {
        info = {};
        info.size = sizeof(info);
        info.capabilities = 0U;
        info.max_touch_points = 3U;
        return MICROPIXEL_STATUS_OK;
    }
    void BindTouchSink(device::TouchSink sink, void* context) override {
        sink_ = sink;
        ctx_ = context;
    }
    void UnbindTouchSink(void* context) override {
        if (ctx_ == context) {
            sink_ = nullptr;
            ctx_ = nullptr;
        }
    }

    void EmitTouch(device::TouchPhase phase, uint32_t id, int32_t x, int32_t y, uint64_t ts_us) {
        if (sink_ == nullptr) return;
        device::TouchSample sample{};
        sample.phase = phase;
        sample.id = id;
        sample.x = x;
        sample.y = y;
        sample.timestamp_us = ts_us;
        (void)sink_(ctx_, sample);
    }

   private:
    device::TouchSink sink_{};
    void* ctx_{};
};

class SimPresentation final : public SquarePresentation,
                              public BrightnessControl,
                              public VolumeControl {
   public:
    BrightnessControl* Brightness() override { return this; }
    VolumeControl* Volume() override { return this; }
    void ApplyBrightness(uint8_t percent) override { brightness_cb_ ? brightness_cb_(percent) : void(); }
    void ApplyVolume(uint8_t percent) override { volume_cb_ ? volume_cb_(percent) : void(); }

    void (*brightness_cb_)(uint8_t){};
    void (*volume_cb_)(uint8_t){};
};

struct ForwardedTouch {
    uint32_t phase{};
    uint32_t id{};
    int32_t x{};
    int32_t y{};
};

struct SysUiRuntime {
    bool initialized{};
    lv_display_t* display{};
    std::vector<uint8_t> draw_buf;
    std::vector<uint8_t> fb_xrgb;
    std::vector<uint8_t> rgba_scratch;

    bool dirty{};
    uint32_t dirty_min_x{kWidth};
    uint32_t dirty_min_y{kHeight};
    uint32_t dirty_max_x{0U};
    uint32_t dirty_max_y{0U};

    uint64_t last_tick_ms{0U};

    SimTouchInput touch_input{};
    platform::lvgl::GuestGraphicsEngine guest_graphics{};
    StaticStatusLayerTransition status_transition{};
    work::BackgroundExecutor bg_executor{"sysui_bg"};
    SimPresentation presentation{};
    std::unique_ptr<SquareSystemUiState> ui_state;
    std::unique_ptr<SquareSystemUi> sys_ui;

    // Host state models
    std::vector<StoredAppEntry> apps;
    int32_t running_app_index{-1};
    ActivePage active_page{ActivePage::kHall};
    bool app_actions_from_hall{false};
    bool status_layer_open{};
    bool status_layer_over_foreground{};
    bool foreground_touch_forwarded{};

    SystemThemeMode theme_mode{SystemThemeMode::kPureBlack};
    uint32_t locale_index{0U};
    bool language_view{false};
    bool language_sheet{false};
    uint32_t language_selected{0U};
    uint32_t language_download_bytes{0U};
    uint32_t language_required_bytes{0U};
    uint32_t language_free_bytes{0U};
    uint8_t language_progress{0U};
    LanguageDownloadState language_state{LanguageDownloadState::kIdle};
    uint8_t brightness_percent{85U};
    uint8_t volume_percent{80U};
    uint8_t battery_percent{85U};
    bool battery_charging{true};
    bool wifi_enabled{true};
    bool wifi_connected{true};
    bool perf_overlay_enabled{false};
    uint32_t guest_fps{0U};
    uint32_t guest_frame_us{0U};
    uint32_t guest_mem_kib{0U};
    uint32_t guest_frame_count{0U};
    uint8_t auto_sleep_minutes{5U};
    device::IdlePowerAction idle_action{device::IdlePowerAction::kSleep};
    std::array<char, 6U> time_text{'1', '2', ':', '0', '0', '\0'};

    std::vector<SystemUiAction> deferred_actions;
    std::vector<HostEvent> host_events;
    std::vector<ForwardedTouch> forwarded_touches;

    void MarkDirty(uint32_t x1, uint32_t y1, uint32_t x2, uint32_t y2) {
        dirty = true;
        dirty_min_x = std::min(dirty_min_x, x1);
        dirty_min_y = std::min(dirty_min_y, y1);
        dirty_max_x = std::max(dirty_max_x, x2 + 1U);
        dirty_max_y = std::max(dirty_max_y, y2 + 1U);
    }

    void PushHostEvent(uint32_t type, uint32_t arg0 = 0U, uint32_t arg1 = 0U) {
        host_events.push_back({type, arg0, arg1});
    }

    HallStatusBarModel BuildStatusBarModel() const {
        HallStatusBarModel sb{};
        sb.time_text = time_text;
        sb.wifi.available = true;
        sb.wifi.enabled = wifi_enabled;
        sb.wifi.connected = wifi_enabled && wifi_connected;
        sb.wifi.rssi = -52;
        std::snprintf(sb.wifi.ssid.data(), sb.wifi.ssid.size(), "MicroPixel-Sim");
        sb.battery.available = true;
        sb.battery.percent = battery_percent;
        sb.battery.charging = battery_charging;
        sb.cellular.available = false;
        return sb;
    }

    HallModel BuildHallModel() const {
        HallModel m{};
        m.app_count = std::min<uint32_t>(static_cast<uint32_t>(apps.size()), kMaxHallApps);
        m.status = m.app_count > 0U ? HallStatus::kReady : HallStatus::kNoApps;
        m.launch_enabled = true;
        m.status_bar = BuildStatusBarModel();
        for (uint32_t i = 0U; i < m.app_count; ++i) {
            const StoredAppEntry& src = apps[i];
            HallAppModel& dst = m.apps[i];
            dst.app_id = src.app_id.c_str();
            dst.display_name = src.title.c_str();
            dst.running = (static_cast<int32_t>(i) == running_app_index);
            if (!src.cover_rgb888.empty() && src.cover_w > 0U && src.cover_h > 0U) {
                dst.cover.data = src.cover_rgb888.data();
                dst.cover.size = static_cast<uint32_t>(src.cover_rgb888.size());
                dst.cover.width = src.cover_w;
                dst.cover.height = src.cover_h;
                dst.cover.stride = src.cover_w * 3U;
                dst.cover.format = HallCoverFormat::kRgb888;
                dst.cover.cache_key = src.cover_cache_key;
            }
        }
        return m;
    }

    CpuUsageSample BuildCpuSample() const {
        if (guest_fps == 0U && guest_frame_us == 0U) {
            return {.total_percent = 2U, .core_count = 2U, .per_core_percent = {2U, 1U}};
        }
        const uint8_t guest_core =
            static_cast<uint8_t>(std::min<uint32_t>(99U, std::max<uint32_t>(1U, (guest_frame_us * 100U) / 16667U)));
        const uint8_t sys_core = static_cast<uint8_t>(std::min<uint32_t>(45U, 4U + guest_core / 5U));
        const uint8_t total = static_cast<uint8_t>((static_cast<uint32_t>(sys_core) + guest_core) / 2U);
        return {.total_percent = total, .core_count = 2U, .per_core_percent = {sys_core, guest_core}};
    }

    uint32_t TotalAppsSizeKib() const {
        uint32_t total = 0U;
        for (const auto& app : apps) {
            total += app.size_kib;
        }
        return total;
    }

    StatusLayerModel BuildStatusLayerModel() const {
        StatusLayerModel m{};
        m.idle_power_action = idle_action;
        m.memory_used_kib = std::min<uint32_t>(32768U, 4200U + guest_mem_kib);
        m.memory_total_kib = 32768U;
        m.sram_used_kib = std::min<uint32_t>(512U, 180U + (guest_fps > 0U ? 36U : 0U));
        m.sram_total_kib = 512U;
        const uint32_t total_kib = TotalAppsSizeKib();
        m.storage_used_kib = total_kib > 0U ? total_kib : 7800U;
        m.storage_total_kib = 24576U + 65536U;
        m.battery_percent = battery_percent;
        m.brightness_percent = brightness_percent;
        m.volume_percent = volume_percent;
        m.auto_sleep_timeout_minutes = auto_sleep_minutes;
        m.theme_mode = theme_mode;
        m.wifi_available = true;
        m.wifi_enabled = wifi_enabled;
        m.wifi_connected = wifi_enabled && wifi_connected;
        m.battery_available = true;
        m.battery_charging = battery_charging;
        m.battery_discharging = !battery_charging;
        m.battery_charging_available = true;
        m.external_power_connected = battery_charging;
        m.external_power_available = true;
        m.performance_overlay_enabled = perf_overlay_enabled;
        return m;
    }

    static uint8_t ReadLanguageProgress(void* context) {
        const auto* rt = static_cast<const SysUiRuntime*>(context);
        return rt != nullptr ? rt->language_progress : 0U;
    }

    SystemMenuModel BuildSystemMenuModel() const {
        static constexpr std::array<const char*, 5U> kLocales = {"en", "zh-CN", "zh-TW", "ja-JP", "ko-KR"};
        const char* loc = kLocales[std::min<size_t>(locale_index, kLocales.size() - 1U)];
        SystemMenuModel m{};
        m.language_view = language_view;
        m.language_sheet = language_sheet;
        m.language_selected = language_sheet ? language_selected : locale_index;
        m.language_download_bytes = language_download_bytes;
        m.language_required_bytes = language_required_bytes;
        m.language_free_bytes = language_free_bytes;
        m.language_progress_reader = ReadLanguageProgress;
        m.language_progress_context = const_cast<SysUiRuntime*>(this);
        m.language_progress = language_progress;
        m.language_state = language_state;
        m.locale = loc;
        m.language = LocaleDisplayName(loc);
        m.installed_app_count = static_cast<uint32_t>(apps.size());
        m.auto_sleep_timeout_minutes = auto_sleep_minutes;
        m.idle_power_action = idle_action;
        m.theme_mode = theme_mode;
        m.wifi_available = true;
        m.wifi_enabled = wifi_enabled;
        m.wifi_connected = wifi_enabled && wifi_connected;
        m.remote_control_enabled = false;
        return m;
    }

    SystemInformationModel BuildSystemInfoModel() const {
        auto copy_str = [](auto& dst, const char* s) { std::snprintf(dst.data(), dst.size(), "%s", s); };
        SystemInformationModel m{};
        copy_str(m.firmware_version, "0.9.6-websim");
        copy_str(m.build_date, __DATE__);
        copy_str(m.build_time, __TIME__);
        copy_str(m.build_id, "d1001-sysui-wasm");
        copy_str(m.idf_version, "ESP-IDF 6.1 (LVGL 9.6 Web)");
        copy_str(m.host_chip, "ESP32-P4 (Simulated)");
        copy_str(m.cpu, "RV32 / WebAssembly JIT");
        copy_str(m.wifi_coprocessor, "ESP32-C6 (Virtual)");
        copy_str(m.wifi_mac, "02:D1:00:01:00:01");
        copy_str(m.flash_capacity, "32 MiB NOR + SDMMC");
        copy_str(m.panel, "JD9365 8\" MIPI-DSI");
        copy_str(m.display_interface, "MIPI-DSI 2-lane 51 Hz");
        copy_str(m.resolution, "800 x 1280 RGB565");
        copy_str(m.touch_controller, "GSL3670 (3-pt) + LSM6DS3TR-C");
        copy_str(m.graphics_acceleration, "Software + Web Canvas");
        const uint64_t up_s = static_cast<uint64_t>(esp_timer_get_time() / 1000000LL);
        std::snprintf(m.uptime.data(), m.uptime.size(), "%llus", static_cast<unsigned long long>(up_s));
        copy_str(m.last_reset, "Power-on");
        m.internal_sram = {512U, 332U, 310U, 256U};
        m.psram = {32768U, 28568U, 26000U, 16384U};
        m.app_data_total_bytes = 16384U;
        m.app_data_used_bytes = 1024U;
        m.app_data_available_bytes = 15360U;
        m.app_data_usage_available = true;
        return m;
    }

    AppManagementModel BuildAppManagementModel(uint32_t action_app_index = kMaxHallApps) const {
        AppManagementModel m{};
        m.app_count = std::min<uint32_t>(static_cast<uint32_t>(apps.size()), kMaxHallApps);
        uint32_t system_used_kib = 0U;
        uint32_t external_used_kib = 0U;
        for (uint32_t i = 0U; i < m.app_count; ++i) {
            m.apps[i].app_id = apps[i].app_id.c_str();
            m.apps[i].display_name = apps[i].title.c_str();
            m.apps[i].version = apps[i].version.c_str();
            m.apps[i].bundle_size_kib = apps[i].size_kib;
            m.apps[i].external_storage = apps[i].external_storage;
            if (apps[i].external_storage) {
                external_used_kib += apps[i].size_kib;
            } else {
                system_used_kib += apps[i].size_kib;
            }
        }
        m.external_storage_status = ExternalStorageStatus::kReady;
        m.system_storage = {system_used_kib, 24576U};
        m.external_storage = {external_used_kib, 65536U};
        m.storage_used_kib = system_used_kib + external_used_kib;
        m.storage_total_kib = 24576U + 65536U;
        m.launch_available = true;
        m.uninstall_available = true;
        m.format_available = true;
        m.action_app_index = action_app_index;
        return m;
    }

    WifiSettingsModel BuildWifiSettingsModel() const {
        WifiSettingsModel m{};
        m.available = true;
        m.enabled = wifi_enabled;
        m.connected = wifi_enabled && wifi_connected;
        m.connection_state = m.connected ? WifiConnectionState::kConnected : WifiConnectionState::kDisconnected;
        m.saved_network_count = 1U;
        std::snprintf(m.saved_networks[0].ssid.data(), m.saved_networks[0].ssid.size(), "MicroPixel-Sim");
        m.saved_networks[0].rssi = -52;
        m.saved_networks[0].band = WifiBand::k5Ghz;
        m.saved_networks[0].saved = true;
        m.saved_networks[0].connected = m.connected;
        return m;
    }

    RemoteControlModel BuildRemoteControlModel() const {
        RemoteControlModel m{};
        std::snprintf(m.service.data(), m.service.size(), "quic.micropixel.ai");
        std::snprintf(m.device_id.data(), m.device_id.size(), "d1001-web-simulator");
        std::snprintf(m.status_message.data(), m.status_message.size(), "Browser Simulator Mode");
        m.connection_state = RemoteControlConnectionState::kDisabled;
        return m;
    }

    void LeaveCurrentSubpage() {
        switch (active_page) {
            case ActivePage::kHall:
                sys_ui->LeaveHall();
                break;
            case ActivePage::kSystemMenu:
                sys_ui->LeaveSystemMenu();
                break;
            case ActivePage::kAppearance:
                sys_ui->LeaveAppearance();
                break;
            case ActivePage::kSystemInfo:
                sys_ui->LeaveSystemInformation();
                break;
            case ActivePage::kPowerManagement:
                sys_ui->LeavePowerManagement();
                break;
            case ActivePage::kAppManagement:
                sys_ui->LeaveAppManagement();
                if (app_actions_from_hall) {
                    app_actions_from_hall = false;
                    sys_ui->LeaveHall();
                }
                break;
            case ActivePage::kWifiSettings:
                sys_ui->LeaveWifiSettings();
                break;
            case ActivePage::kRemoteControl:
                sys_ui->LeaveRemoteControl();
                break;
            case ActivePage::kForeground:
                break;
        }
    }

    void ShowHallPage();
    void ShowSystemMenuPage(bool language_view = false);
    void HandleDeferredAction(const SystemUiAction& action);
};

SysUiRuntime* g_rt = nullptr;

SysUiRuntime& Rt() {
    if (g_rt == nullptr) {
        g_rt = new SysUiRuntime();
    }
    return *g_rt;
}

void ActionSinkCallback(void* context, const SystemUiAction& action) {
    auto* rt = static_cast<SysUiRuntime*>(context);
    if (rt != nullptr) {
        rt->deferred_actions.push_back(action);
    }
}

uint32_t EncodeTouchPhase(device::TouchPhase phase) {
    switch (phase) {
        case device::TouchPhase::kDown:   return 1U;
        case device::TouchPhase::kMove:   return 2U;
        case device::TouchPhase::kUp:     return 3U;
        case device::TouchPhase::kCancel: return 4U;
    }
    return 4U;
}

bool ForegroundTouchPassthrough(void* context, const device::TouchSample& sample) {
    auto* rt = static_cast<SysUiRuntime*>(context);
    if (rt != nullptr) {
        rt->foreground_touch_forwarded = true;
        rt->forwarded_touches.push_back(ForwardedTouch{
            EncodeTouchPhase(sample.phase),
            sample.id,
            sample.x,
            sample.y,
        });
    }
    return true;
}

void BindForegroundGestureRouter(SysUiRuntime& rt) {
    rt.ui_state->input_router.BindTouchSink(ForegroundTouchPassthrough, &rt);
    rt.ui_state->input_router.BindSystemActionSink(ActionSinkCallback, &rt);
}

void SysUiRuntime::ShowHallPage() {
    if (status_layer_open) {
        sys_ui->LeaveStatusLayer(static_cast<uint64_t>(esp_timer_get_time()));
        status_layer_open = false;
        status_layer_over_foreground = false;
    }
    if (active_page != ActivePage::kHall) {
        LeaveCurrentSubpage();
    }
    active_page = ActivePage::kHall;
    HallModel model = BuildHallModel();
    (void)sys_ui->ShowHall(model, ActionSinkCallback, this);
}

void SysUiRuntime::ShowSystemMenuPage(bool show_language_view) {
    if (status_layer_open) {
        sys_ui->LeaveStatusLayer(static_cast<uint64_t>(esp_timer_get_time()));
        status_layer_open = false;
        status_layer_over_foreground = false;
    }
    language_view = show_language_view;
    if (!show_language_view) {
        language_sheet = false;
        language_state = LanguageDownloadState::kIdle;
        language_progress = 0U;
    }
    LeaveCurrentSubpage();
    active_page = ActivePage::kSystemMenu;
    SystemMenuModel model = BuildSystemMenuModel();
    (void)sys_ui->ShowSystemMenu(model, ActionSinkCallback, this);
}

void SysUiRuntime::HandleDeferredAction(const SystemUiAction& action) {
    switch (action.type) {
        case SystemUiActionType::kLaunchApp:
        case SystemUiActionType::kLaunchInstalledApp: {
            if (action.app_index < apps.size()) {
                if (active_page != ActivePage::kHall) {
                    LeaveCurrentSubpage();
                } else {
                    sys_ui->LeaveHall();
                }
                active_page = ActivePage::kForeground;
                BindForegroundGestureRouter(*this);
                running_app_index = static_cast<int32_t>(action.app_index);
                PushHostEvent(kHostEventLaunchApp, action.app_index);
            }
            break;
        }
        case SystemUiActionType::kStopApp: {
            if (action.app_index < apps.size()) {
                if (running_app_index == static_cast<int32_t>(action.app_index)) {
                    running_app_index = -1;
                }
                PushHostEvent(kHostEventStopApp, action.app_index);
                if (active_page == ActivePage::kHall) {
                    ShowHallPage();
                }
            }
            break;
        }
        case SystemUiActionType::kSuspendToHall: {
            PushHostEvent(kHostEventSuspendToHall);
            break;
        }
        case SystemUiActionType::kOpenSystemMenu: {
            ShowSystemMenuPage(false);
            break;
        }
        case SystemUiActionType::kCloseSystemMenu: {
            const bool busy = language_sheet && (language_state == LanguageDownloadState::kDownloading ||
                                                 language_state == LanguageDownloadState::kApplying);
            if (busy) break;
            if (language_view) {
                if (language_sheet) {
                    PushHostEvent(kHostEventLanguageCancel);
                }
                language_view = false;
                language_sheet = false;
                language_state = LanguageDownloadState::kIdle;
                language_progress = 0U;
                ShowSystemMenuPage(false);
                break;
            }
            ShowHallPage();
            break;
        }
        case SystemUiActionType::kSelectSystemMenuItem: {
            const auto item = static_cast<SystemMenuItem>(action.value);
            if (item == SystemMenuItem::kLanguage) {
                language_sheet = false;
                language_state = LanguageDownloadState::kIdle;
                language_progress = 0U;
                ShowSystemMenuPage(true);
                break;
            }
            LeaveCurrentSubpage();
            switch (item) {
                case SystemMenuItem::kAppearance: {
                    active_page = ActivePage::kAppearance;
                    AppearanceModel m{.theme_mode = theme_mode};
                    (void)sys_ui->ShowAppearance(m, ActionSinkCallback, this);
                    break;
                }
                case SystemMenuItem::kSystemInformation: {
                    active_page = ActivePage::kSystemInfo;
                    SystemInformationModel m = BuildSystemInfoModel();
                    (void)sys_ui->ShowSystemInformation(m, ActionSinkCallback, this);
                    break;
                }
                case SystemMenuItem::kPowerManagement: {
                    active_page = ActivePage::kPowerManagement;
                    PowerManagementModel m{.auto_sleep_timeout_minutes = auto_sleep_minutes,
                                           .idle_power_action = idle_action};
                    (void)sys_ui->ShowPowerManagement(m, ActionSinkCallback, this);
                    break;
                }
                case SystemMenuItem::kManageApps: {
                    active_page = ActivePage::kAppManagement;
                    AppManagementModel m = BuildAppManagementModel();
                    (void)sys_ui->ShowAppManagement(m, ActionSinkCallback, this);
                    break;
                }
                case SystemMenuItem::kWifi: {
                    active_page = ActivePage::kWifiSettings;
                    WifiSettingsModel m = BuildWifiSettingsModel();
                    (void)sys_ui->ShowWifiSettings(m, ActionSinkCallback, this);
                    break;
                }
                case SystemMenuItem::kRemoteControl: {
                    active_page = ActivePage::kRemoteControl;
                    RemoteControlModel m = BuildRemoteControlModel();
                    (void)sys_ui->ShowRemoteControl(m, ActionSinkCallback, this);
                    break;
                }
                default:
                    ShowSystemMenuPage(false);
                    break;
            }
            break;
        }
        case SystemUiActionType::kCloseAppearance:
        case SystemUiActionType::kCloseSystemInformation:
        case SystemUiActionType::kClosePowerManagement:
        case SystemUiActionType::kCloseWifiSettings:
        case SystemUiActionType::kCloseRemoteControl: {
            ShowSystemMenuPage(false);
            break;
        }
        case SystemUiActionType::kCloseAppManagement: {
            if (app_actions_from_hall) {
                app_actions_from_hall = false;
                sys_ui->LeaveAppManagement();
                active_page = ActivePage::kHall;
                ShowHallPage();
            } else {
                ShowSystemMenuPage(false);
            }
            break;
        }
        case SystemUiActionType::kOpenAppActions: {
            if (action.app_index < apps.size() && active_page == ActivePage::kHall) {
                app_actions_from_hall = true;
                active_page = ActivePage::kAppManagement;
                AppManagementModel m = BuildAppManagementModel(action.app_index);
                (void)sys_ui->ShowAppManagement(m, ActionSinkCallback, this);
            }
            break;
        }
        case SystemUiActionType::kUninstallInstalledApp: {
            if (action.app_index < apps.size()) {
                PushHostEvent(kHostEventUninstallApp, action.app_index);
            }
            break;
        }
        case SystemUiActionType::kFormatExternalStorage: {
            PushHostEvent(kHostEventFormatExternalStorage);
            break;
        }
        case SystemUiActionType::kSetThemeMode: {
            theme_mode = static_cast<SystemThemeMode>(std::min<uint32_t>(action.value, 2U));
            sys_ui->ApplyTheme(theme_mode);
            if (active_page == ActivePage::kAppearance) {
                AppearanceModel m{.theme_mode = theme_mode};
                sys_ui->UpdateAppearance(m);
            }
            PushHostEvent(kHostEventSetTheme, static_cast<uint32_t>(theme_mode));
            break;
        }
        case SystemUiActionType::kSelectLanguage: {
            static constexpr size_t kLocaleCount = 5U;
            const bool busy = language_sheet && (language_state == LanguageDownloadState::kChecking ||
                                                 language_state == LanguageDownloadState::kDownloading ||
                                                 language_state == LanguageDownloadState::kApplying);
            if (!language_view || busy || action.value >= kLocaleCount) break;
            if (action.value == locale_index) break;
            language_selected = action.value;
            language_sheet = true;
            language_state = LanguageDownloadState::kChecking;
            language_download_bytes = 0U;
            language_required_bytes = 0U;
            language_progress = 0U;
            sys_ui->UpdateSystemMenu(BuildSystemMenuModel());
            PushHostEvent(kHostEventLanguageSelect, language_selected);
            break;
        }
        case SystemUiActionType::kConfirmLanguage: {
            if (!language_sheet || language_state != LanguageDownloadState::kConfirm) break;
            language_state = LanguageDownloadState::kDownloading;
            language_progress = 0U;
            sys_ui->UpdateSystemMenu(BuildSystemMenuModel());
            PushHostEvent(kHostEventLanguageConfirm, language_selected);
            break;
        }
        case SystemUiActionType::kCancelLanguage: {
            const bool busy = language_state == LanguageDownloadState::kDownloading ||
                              language_state == LanguageDownloadState::kApplying;
            if (!language_sheet || busy) break;
            language_sheet = false;
            language_state = LanguageDownloadState::kIdle;
            language_progress = 0U;
            PushHostEvent(kHostEventLanguageCancel);
            sys_ui->UpdateSystemMenu(BuildSystemMenuModel());
            break;
        }
        case SystemUiActionType::kSetAutoSleepTimeout: {
            auto_sleep_minutes = static_cast<uint8_t>(action.value);
            if (active_page == ActivePage::kPowerManagement) {
                PowerManagementModel m{.auto_sleep_timeout_minutes = auto_sleep_minutes,
                                       .idle_power_action = idle_action};
                sys_ui->UpdatePowerManagement(m);
            }
            if (status_layer_open) {
                sys_ui->UpdateStatusLayer(BuildStatusLayerModel());
            }
            PushHostEvent(kHostEventSetAutoSleep, idle_action != device::IdlePowerAction::kDisabled ? 1U : 0U,
                          auto_sleep_minutes);
            break;
        }
        case SystemUiActionType::kSetAutoSleepEnabled: {
            idle_action = action.value != 0U ? device::IdlePowerAction::kSleep : device::IdlePowerAction::kDisabled;
            if (active_page == ActivePage::kPowerManagement) {
                PowerManagementModel m{.auto_sleep_timeout_minutes = auto_sleep_minutes,
                                       .idle_power_action = idle_action};
                sys_ui->UpdatePowerManagement(m);
            }
            if (status_layer_open) {
                sys_ui->UpdateStatusLayer(BuildStatusLayerModel());
            }
            PushHostEvent(kHostEventSetAutoSleep, idle_action != device::IdlePowerAction::kDisabled ? 1U : 0U,
                          auto_sleep_minutes);
            break;
        }
        case SystemUiActionType::kOpenStatusLayer: {
            if (!status_layer_open) {
                status_layer_open = true;
                status_layer_over_foreground = (active_page == ActivePage::kForeground);
                StatusLayerModel m = BuildStatusLayerModel();
                (void)sys_ui->ShowStatusLayer(m, action.timestamp_us, ActionSinkCallback, this);
                PushHostEvent(kHostEventOpenStatusLayer);
            }
            break;
        }
        case SystemUiActionType::kCloseStatusLayer: {
            if (status_layer_open) {
                sys_ui->LeaveStatusLayer(action.timestamp_us);
                status_layer_open = false;
                status_layer_over_foreground = false;
                PushHostEvent(kHostEventCloseStatusLayer);
                if (active_page == ActivePage::kHall) {
                    ShowHallPage();
                } else if (active_page == ActivePage::kSystemMenu) {
                    ShowSystemMenuPage(false);
                } else if (active_page == ActivePage::kForeground) {
                    BindForegroundGestureRouter(*this);
                }
            }
            break;
        }
        case SystemUiActionType::kSetBrightness: {
            brightness_percent = static_cast<uint8_t>(std::min<uint32_t>(action.value, 100U));
            sys_ui->ApplyBrightness(brightness_percent);
            if (status_layer_open) {
                sys_ui->UpdateStatusLayer(BuildStatusLayerModel());
            }
            break;
        }
        case SystemUiActionType::kSetVolume: {
            volume_percent = static_cast<uint8_t>(std::min<uint32_t>(action.value, 100U));
            sys_ui->ApplyVolume(volume_percent);
            if (status_layer_open) {
                sys_ui->UpdateStatusLayer(BuildStatusLayerModel());
            }
            break;
        }
        case SystemUiActionType::kTogglePerformanceOverlay: {
            perf_overlay_enabled = !perf_overlay_enabled;
            sys_ui->UpdatePerformanceOverlay(perf_overlay_enabled, BuildCpuSample());
            if (status_layer_open) {
                sys_ui->UpdateStatusLayer(BuildStatusLayerModel());
            }
            PushHostEvent(kHostEventPerfOverlay, perf_overlay_enabled ? 1U : 0U);
            break;
        }
        case SystemUiActionType::kSetWifiEnabled: {
            wifi_enabled = action.value != 0U;
            if (status_layer_open) {
                sys_ui->UpdateStatusLayer(BuildStatusLayerModel());
            }
            if (active_page == ActivePage::kWifiSettings) {
                sys_ui->UpdateWifiSettings(BuildWifiSettingsModel());
            }
            if (active_page == ActivePage::kHall) {
                sys_ui->UpdateHallStatusBar(BuildStatusBarModel());
            }
            PushHostEvent(kHostEventSetWifi, wifi_enabled ? 1U : 0U);
            break;
        }
        case SystemUiActionType::kOpenWifiSettings: {
            if (status_layer_open) {
                sys_ui->LeaveStatusLayer(action.timestamp_us);
                status_layer_open = false;
                status_layer_over_foreground = false;
                PushHostEvent(kHostEventCloseStatusLayer);
            }
            LeaveCurrentSubpage();
            active_page = ActivePage::kWifiSettings;
            WifiSettingsModel m = BuildWifiSettingsModel();
            (void)sys_ui->ShowWifiSettings(m, ActionSinkCallback, this);
            break;
        }
        case SystemUiActionType::kPresentActionSheet: {
            sys_ui->PresentPendingActionSheet();
            break;
        }
        case SystemUiActionType::kPowerOffRequested: {
            PushHostEvent(kHostEventPowerOff);
            break;
        }
        default:
            break;
    }
}

void DisplayFlushCb(lv_display_t* disp, const lv_area_t* area, uint8_t* px_map) {
    auto* rt = static_cast<SysUiRuntime*>(lv_display_get_user_data(disp));
    if (rt == nullptr || area == nullptr || px_map == nullptr) {
        lv_display_flush_ready(disp);
        return;
    }
    const int32_t x1 = std::max<int32_t>(0, area->x1);
    const int32_t y1 = std::max<int32_t>(0, area->y1);
    const int32_t x2 = std::min<int32_t>(static_cast<int32_t>(kWidth) - 1, area->x2);
    const int32_t y2 = std::min<int32_t>(static_cast<int32_t>(kHeight) - 1, area->y2);
    if (x2 >= x1 && y2 >= y1) {
        const uint32_t area_w = static_cast<uint32_t>(area->x2 - area->x1 + 1);
        const uint32_t copy_w = static_cast<uint32_t>(x2 - x1 + 1);
        const uint32_t src_x_off = static_cast<uint32_t>(x1 - area->x1);
        const uint32_t src_y_off = static_cast<uint32_t>(y1 - area->y1);
        for (int32_t y = y1; y <= y2; ++y) {
            const uint8_t* src_row =
                px_map + (static_cast<size_t>(src_y_off + static_cast<uint32_t>(y - y1)) * area_w + src_x_off) * kBpp;
            uint8_t* dst_row =
                rt->fb_xrgb.data() + (static_cast<size_t>(y) * kWidth + static_cast<size_t>(x1)) * kBpp;
            std::memcpy(dst_row, src_row, static_cast<size_t>(copy_w) * kBpp);
        }
        rt->MarkDirty(static_cast<uint32_t>(x1), static_cast<uint32_t>(y1), static_cast<uint32_t>(x2),
                      static_cast<uint32_t>(y2));
    }
    lv_display_flush_ready(disp);
}

void OnBrightnessApplied(uint8_t percent) {
    Rt().PushHostEvent(kHostEventSetBrightness, percent);
}

void OnVolumeApplied(uint8_t percent) {
    Rt().PushHostEvent(kHostEventSetVolume, percent);
}

// Tiny zero-dependency line parser: each line is `id\tapp_id\ttitle\tversion\tsize_kib[\texternal]`
void ParseAppsTsv(SysUiRuntime& rt, const char* data, uint32_t len) {
    rt.apps.clear();
    std::string text(data, len);
    size_t pos = 0U;
    while (pos < text.size() && rt.apps.size() < kMaxHallApps) {
        size_t nl = text.find('\n', pos);
        if (nl == std::string::npos) nl = text.size();
        std::string line = text.substr(pos, nl - pos);
        pos = nl + 1U;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) continue;

        std::array<std::string, 6U> cols{};
        size_t col_idx = 0U;
        size_t start = 0U;
        while (col_idx < cols.size()) {
            size_t tab = line.find('\t', start);
            if (tab == std::string::npos || col_idx == cols.size() - 1U) {
                cols[col_idx++] = line.substr(start);
                break;
            }
            cols[col_idx++] = line.substr(start, tab - start);
            start = tab + 1U;
        }
        if (cols[0].empty()) continue;
        StoredAppEntry entry{};
        entry.id = cols[0];
        entry.app_id = cols[1].empty() ? ("micropixel." + cols[0]) : cols[1];
        entry.title = cols[2].empty() ? cols[0] : cols[2];
        entry.version = cols[3].empty() ? "0.1.0" : cols[3];
        entry.size_kib = cols[4].empty() ? 256U : static_cast<uint32_t>(std::strtoul(cols[4].c_str(), nullptr, 10));
        entry.external_storage = (!cols[5].empty() && cols[5] != "0");
        rt.apps.push_back(std::move(entry));
    }
}

}  // namespace

extern "C" {

__attribute__((export_name("mp_sysui_alloc"))) uint8_t* mp_sysui_alloc(uint32_t size) {
    return static_cast<uint8_t*>(std::malloc(size == 0U ? 1U : size));
}

__attribute__((export_name("mp_sysui_free"))) void mp_sysui_free(uint8_t* ptr) { std::free(ptr); }

__attribute__((export_name("mp_sysui_init"))) uint32_t mp_sysui_init(void) {
    SysUiRuntime& rt = Rt();
    if (rt.initialized) return 1U;

    lv_init();
    (void)platform::lvgl::InitializeSystemFonts();

    rt.fb_xrgb.assign(static_cast<size_t>(kWidth) * kHeight * kBpp, 0U);
    rt.rgba_scratch.assign(static_cast<size_t>(kWidth) * kHeight * 4U, 0U);
    // 1/4-screen partial draw buffer (~1 MiB) keeps LVGL software rendering crisp & fast.
    rt.draw_buf.assign(static_cast<size_t>(kWidth) * (kHeight / 4U) * kBpp, 0U);

    rt.display = lv_display_create(static_cast<int32_t>(kWidth), static_cast<int32_t>(kHeight));
    if (rt.display == nullptr) return 0U;
    lv_display_set_color_format(rt.display, LV_COLOR_FORMAT_XRGB8888);
    lv_display_set_user_data(rt.display, &rt);
    lv_display_set_flush_cb(rt.display, DisplayFlushCb);
    lv_display_set_buffers(rt.display, rt.draw_buf.data(), nullptr, static_cast<uint32_t>(rt.draw_buf.size()),
                           LV_DISPLAY_RENDER_MODE_PARTIAL);

    rt.presentation.brightness_cb_ = OnBrightnessApplied;
    rt.presentation.volume_cb_ = OnVolumeApplied;

    rt.ui_state = std::make_unique<SquareSystemUiState>(
        rt.touch_input, rt.guest_graphics, rt.status_transition, profiles::portrait_800x1280::kSystemUiProfile);
    rt.ui_state->BindBackgroundExecutor(rt.bg_executor);
    if (rt.ui_state->InitializeLocked(rt.display) != ESP_OK) {
        return 0U;
    }

    rt.sys_ui = std::make_unique<SquareSystemUi>(*rt.ui_state, rt.presentation);
    rt.sys_ui->ApplyTheme(rt.theme_mode);
    rt.initialized = true;
    rt.ShowHallPage();
    lv_timer_handler();
    return 1U;
}

__attribute__((export_name("mp_sysui_set_apps_tsv"))) void mp_sysui_set_apps_tsv(const char* tsv, uint32_t len) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized || tsv == nullptr) return;
    ParseAppsTsv(rt, tsv, len);
    if (rt.running_app_index >= static_cast<int32_t>(rt.apps.size())) {
        rt.running_app_index = -1;
    }
    if (rt.active_page == ActivePage::kHall) {
        rt.ShowHallPage();
    } else if (rt.active_page == ActivePage::kAppManagement) {
        rt.sys_ui->LeaveAppManagement();
        if (rt.app_actions_from_hall) {
            rt.app_actions_from_hall = false;
            rt.active_page = ActivePage::kHall;
            rt.ShowHallPage();
        } else {
            AppManagementModel m = rt.BuildAppManagementModel();
            (void)rt.sys_ui->ShowAppManagement(m, ActionSinkCallback, &rt);
        }
    } else if (rt.active_page == ActivePage::kSystemMenu) {
        rt.sys_ui->UpdateSystemMenu(rt.BuildSystemMenuModel());
    }
    if (rt.status_layer_open) {
        rt.sys_ui->UpdateStatusLayer(rt.BuildStatusLayerModel());
    }
}

__attribute__((export_name("mp_sysui_set_app_cover_rgb888"))) uint32_t mp_sysui_set_app_cover_rgb888(
    uint32_t app_index, const uint8_t* rgb888, uint32_t width, uint32_t height, uint32_t cache_key_lo,
    uint32_t cache_key_hi) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized || app_index >= rt.apps.size() || rgb888 == nullptr || width == 0U || height == 0U) {
        return 0U;
    }
    const size_t bytes = static_cast<size_t>(width) * height * 3U;
    StoredAppEntry& app = rt.apps[app_index];
    app.cover_rgb888.assign(rgb888, rgb888 + bytes);
    app.cover_w = width;
    app.cover_h = height;
    app.cover_cache_key = (static_cast<uint64_t>(cache_key_hi) << 32U) | cache_key_lo;
    if (rt.active_page == ActivePage::kHall) {
        rt.ShowHallPage();
    }
    return 1U;
}

__attribute__((export_name("mp_sysui_set_running_app"))) void mp_sysui_set_running_app(int32_t app_index) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    rt.running_app_index = app_index;
    if (rt.active_page == ActivePage::kHall) {
        rt.ShowHallPage();
    }
}

__attribute__((export_name("mp_sysui_set_status"))) void mp_sysui_set_status(
    uint32_t battery_pct, uint32_t charging, uint32_t brightness_pct, uint32_t volume_pct, uint32_t hour,
    uint32_t minute, uint32_t wifi_connected) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    rt.battery_percent = static_cast<uint8_t>(std::min<uint32_t>(battery_pct, 100U));
    rt.battery_charging = charging != 0U;
    rt.brightness_percent = static_cast<uint8_t>(std::min<uint32_t>(brightness_pct, 100U));
    rt.volume_percent = static_cast<uint8_t>(std::min<uint32_t>(volume_pct, 100U));
    rt.wifi_connected = wifi_connected != 0U;
    std::snprintf(rt.time_text.data(), rt.time_text.size(), "%02u:%02u", hour % 24U, minute % 60U);
    if (rt.active_page == ActivePage::kHall) {
        rt.sys_ui->UpdateHallStatusBar(rt.BuildStatusBarModel());
    }
    if (rt.status_layer_open) {
        rt.sys_ui->UpdateStatusLayer(rt.BuildStatusLayerModel());
    }
}

__attribute__((export_name("mp_sysui_set_locale"))) void mp_sysui_set_locale(uint32_t locale_idx) {
    static constexpr std::array<const char*, 5U> kLocales = {"en", "zh-CN", "zh-TW", "ja-JP", "ko-KR"};
    SysUiRuntime& rt = Rt();
    if (!rt.initialized || locale_idx >= kLocales.size()) return;
    rt.locale_index = locale_idx;
    SetDisplayLocale(kLocales[locale_idx]);
    if (rt.active_page == ActivePage::kHall) {
        rt.ShowHallPage();
    } else if (rt.active_page == ActivePage::kSystemMenu) {
        rt.ShowSystemMenuPage(false);
    }
}

__attribute__((export_name("mp_sysui_set_theme"))) void mp_sysui_set_theme(uint32_t mode) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    rt.theme_mode = static_cast<SystemThemeMode>(std::min<uint32_t>(mode, 2U));
    rt.sys_ui->ApplyTheme(rt.theme_mode);
    if (rt.active_page == ActivePage::kHall) {
        rt.ShowHallPage();
    } else if (rt.active_page == ActivePage::kSystemMenu) {
        rt.ShowSystemMenuPage(false);
    } else if (rt.active_page == ActivePage::kAppearance) {
        AppearanceModel m{.theme_mode = rt.theme_mode};
        rt.sys_ui->UpdateAppearance(m);
    }
    if (rt.status_layer_open) {
        rt.sys_ui->UpdateStatusLayer(rt.BuildStatusLayerModel());
    }
}

__attribute__((export_name("mp_sysui_install_language_ttf"))) uint32_t mp_sysui_install_language_ttf(
    const uint8_t* ttf_bytes, uint32_t len) {
    const bool ok = sysui_sim::InstallLanguageTtf(ttf_bytes, len);
    SysUiRuntime& rt = Rt();
    if (ok && rt.initialized) {
        if (rt.active_page == ActivePage::kHall) {
            rt.ShowHallPage();
        } else if (rt.active_page == ActivePage::kSystemMenu) {
            rt.ShowSystemMenuPage(rt.language_view);
        } else if (rt.display != nullptr) {
            lv_obj_invalidate(lv_screen_active());
        }
        if (rt.status_layer_open) {
            rt.sys_ui->UpdateStatusLayer(rt.BuildStatusLayerModel());
        }
    }
    return ok ? 1U : 0U;
}

__attribute__((export_name("mp_sysui_set_language_pack_state"))) void mp_sysui_set_language_pack_state(
    uint32_t sheet_open, uint32_t state, uint32_t selected_idx, uint32_t download_bytes, uint32_t required_bytes,
    uint32_t free_bytes, uint32_t progress) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    rt.language_sheet = sheet_open != 0U;
    rt.language_state = static_cast<LanguageDownloadState>(
        std::min<uint32_t>(state, static_cast<uint32_t>(LanguageDownloadState::kCurrent)));
    if (selected_idx < 5U) {
        rt.language_selected = selected_idx;
    }
    rt.language_download_bytes = download_bytes;
    rt.language_required_bytes = required_bytes;
    rt.language_free_bytes = free_bytes;
    rt.language_progress = static_cast<uint8_t>(std::min<uint32_t>(progress, 100U));
    if (rt.active_page == ActivePage::kSystemMenu) {
        rt.sys_ui->UpdateSystemMenu(rt.BuildSystemMenuModel());
    }
}

__attribute__((export_name("mp_sysui_apply_language_pack"))) uint32_t mp_sysui_apply_language_pack(
    uint32_t locale_idx, const uint8_t* ttf_bytes, uint32_t len) {
    static constexpr std::array<const char*, 5U> kLocales = {"en", "zh-CN", "zh-TW", "ja-JP", "ko-KR"};
    SysUiRuntime& rt = Rt();
    if (!rt.initialized || locale_idx >= kLocales.size()) return 0U;

    const std::span<const uint8_t> span =
        (locale_idx != 0U && ttf_bytes != nullptr && len > 0U)
            ? std::span<const uint8_t>{ttf_bytes, len}
            : std::span<const uint8_t>{};
    if (locale_idx != 0U && span.empty()) {
        rt.language_state = LanguageDownloadState::kFailed;
        if (rt.active_page == ActivePage::kSystemMenu) {
            rt.sys_ui->UpdateSystemMenu(rt.BuildSystemMenuModel());
        }
        return 0U;
    }
    if (!platform::lvgl::PrepareSystemLanguageFont(span)) {
        platform::lvgl::AbortSystemLanguageFont();
        rt.language_state = LanguageDownloadState::kFailed;
        if (rt.active_page == ActivePage::kSystemMenu) {
            rt.sys_ui->UpdateSystemMenu(rt.BuildSystemMenuModel());
        }
        return 0U;
    }
    if (!platform::lvgl::CommitSystemLanguageFont(nullptr, nullptr)) {
        platform::lvgl::AbortSystemLanguageFont();
        rt.language_state = LanguageDownloadState::kFailed;
        if (rt.active_page == ActivePage::kSystemMenu) {
            rt.sys_ui->UpdateSystemMenu(rt.BuildSystemMenuModel());
        }
        return 0U;
    }

    rt.locale_index = locale_idx;
    SetDisplayLocale(kLocales[locale_idx]);
    rt.language_sheet = false;
    rt.language_state = LanguageDownloadState::kIdle;
    rt.language_progress = 100U;

    // Mirror host_controller.cpp: rebuild the active SystemMenu (staying in language view) or Hall
    // so every label re-renders immediately in the newly activated locale & Noto font without reboot.
    if (rt.active_page == ActivePage::kSystemMenu) {
        rt.ShowSystemMenuPage(rt.language_view);
    } else if (rt.active_page == ActivePage::kHall) {
        rt.ShowHallPage();
    } else if (rt.display != nullptr) {
        lv_obj_invalidate(lv_screen_active());
    }
    if (rt.status_layer_open) {
        rt.sys_ui->UpdateStatusLayer(rt.BuildStatusLayerModel());
    }
    return 1U;
}

__attribute__((export_name("mp_sysui_get_language_state"))) uint32_t mp_sysui_get_language_state(void) {
    SysUiRuntime& rt = Rt();
    return (static_cast<uint32_t>(rt.locale_index & 0xFFU)) |
           (static_cast<uint32_t>(rt.language_state) << 8U) |
           ((rt.language_view ? 1U : 0U) << 16U) |
           ((rt.language_sheet ? 1U : 0U) << 17U);
}

__attribute__((export_name("mp_sysui_set_perf_metrics"))) void mp_sysui_set_perf_metrics(
    uint32_t fps, uint32_t frame_us, uint32_t linear_mem_kib, uint32_t frame_count) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    rt.guest_fps = fps;
    rt.guest_frame_us = frame_us;
    rt.guest_mem_kib = linear_mem_kib;
    rt.guest_frame_count = frame_count;
    if (rt.perf_overlay_enabled) {
        rt.sys_ui->UpdatePerformanceOverlay(true, rt.BuildCpuSample());
    }
    if (rt.status_layer_open) {
        rt.sys_ui->UpdateStatusLayer(rt.BuildStatusLayerModel());
    }
}

__attribute__((export_name("mp_sysui_set_perf_overlay"))) void mp_sysui_set_perf_overlay(uint32_t enabled) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    rt.perf_overlay_enabled = enabled != 0U;
    rt.sys_ui->UpdatePerformanceOverlay(rt.perf_overlay_enabled, rt.BuildCpuSample());
    if (rt.status_layer_open) {
        rt.sys_ui->UpdateStatusLayer(rt.BuildStatusLayerModel());
    }
}

__attribute__((export_name("mp_sysui_is_perf_overlay_enabled"))) uint32_t mp_sysui_is_perf_overlay_enabled(void) {
    return Rt().perf_overlay_enabled ? 1U : 0U;
}

__attribute__((export_name("mp_sysui_set_wifi_enabled"))) void mp_sysui_set_wifi_enabled(
    uint32_t enabled, uint32_t connected) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    rt.wifi_enabled = enabled != 0U;
    rt.wifi_connected = connected != 0U;
    if (rt.active_page == ActivePage::kHall) {
        rt.sys_ui->UpdateHallStatusBar(rt.BuildStatusBarModel());
    } else if (rt.active_page == ActivePage::kWifiSettings) {
        rt.sys_ui->UpdateWifiSettings(rt.BuildWifiSettingsModel());
    } else if (rt.active_page == ActivePage::kSystemMenu) {
        rt.sys_ui->UpdateSystemMenu(rt.BuildSystemMenuModel());
    }
    if (rt.status_layer_open) {
        rt.sys_ui->UpdateStatusLayer(rt.BuildStatusLayerModel());
    }
}

__attribute__((export_name("mp_sysui_set_auto_sleep"))) void mp_sysui_set_auto_sleep(
    uint32_t enabled, uint32_t timeout_minutes) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    rt.idle_action = enabled != 0U ? device::IdlePowerAction::kSleep : device::IdlePowerAction::kDisabled;
    if (timeout_minutes > 0U && timeout_minutes <= 60U) {
        rt.auto_sleep_minutes = static_cast<uint8_t>(timeout_minutes);
    }
    if (rt.active_page == ActivePage::kPowerManagement) {
        PowerManagementModel m{.auto_sleep_timeout_minutes = rt.auto_sleep_minutes,
                               .idle_power_action = rt.idle_action};
        rt.sys_ui->UpdatePowerManagement(m);
    } else if (rt.active_page == ActivePage::kSystemMenu) {
        rt.sys_ui->UpdateSystemMenu(rt.BuildSystemMenuModel());
    }
    if (rt.status_layer_open) {
        rt.sys_ui->UpdateStatusLayer(rt.BuildStatusLayerModel());
    }
}

__attribute__((export_name("mp_sysui_enter_hall"))) void mp_sysui_enter_hall(void) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    rt.ShowHallPage();
}

__attribute__((export_name("mp_sysui_enter_foreground"))) void mp_sysui_enter_foreground(void) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    if (rt.status_layer_open) {
        rt.sys_ui->LeaveStatusLayer(static_cast<uint64_t>(esp_timer_get_time()));
        rt.status_layer_open = false;
        rt.status_layer_over_foreground = false;
    }
    if (rt.active_page != ActivePage::kForeground) {
        rt.LeaveCurrentSubpage();
        rt.active_page = ActivePage::kForeground;
    }
    BindForegroundGestureRouter(rt);
}

__attribute__((export_name("mp_sysui_open_status_layer"))) void mp_sysui_open_status_layer(void) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized || rt.status_layer_open) return;
    SystemUiAction act{};
    act.type = SystemUiActionType::kOpenStatusLayer;
    act.timestamp_us = static_cast<uint64_t>(esp_timer_get_time());
    rt.deferred_actions.push_back(act);
}

__attribute__((export_name("mp_sysui_close_status_layer"))) void mp_sysui_close_status_layer(void) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized || !rt.status_layer_open) return;
    SystemUiAction act{};
    act.type = SystemUiActionType::kCloseStatusLayer;
    act.timestamp_us = static_cast<uint64_t>(esp_timer_get_time());
    rt.deferred_actions.push_back(act);
}

__attribute__((export_name("mp_sysui_back"))) void mp_sysui_back(void) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return;
    if (rt.status_layer_open) {
        mp_sysui_close_status_layer();
        return;
    }
    rt.sys_ui->Back();
}

__attribute__((export_name("mp_sysui_inject_touch"))) uint32_t mp_sysui_inject_touch(
    uint32_t phase, uint32_t id, int32_t x, int32_t y) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return 0U;
    device::TouchPhase p = device::TouchPhase::kCancel;
    if (phase == 1U) p = device::TouchPhase::kDown;
    else if (phase == 2U) p = device::TouchPhase::kMove;
    else if (phase == 3U) p = device::TouchPhase::kUp;
    const bool in_fg_guest = (rt.active_page == ActivePage::kForeground && !rt.status_layer_open);
    rt.foreground_touch_forwarded = false;
    rt.forwarded_touches.clear();
    rt.touch_input.EmitTouch(p, id, x, y, static_cast<uint64_t>(esp_timer_get_time()));
    if (!in_fg_guest) {
        rt.forwarded_touches.clear();
        if (lv_indev_t* indev = rt.ui_state->host_pointer.indev(); indev != nullptr) {
            lv_indev_read(indev);
        }
        return 1U;
    }
    return rt.foreground_touch_forwarded ? 0U : 1U;
}

__attribute__((export_name("mp_sysui_tick"))) uint32_t mp_sysui_tick(uint32_t now_ms) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized) return 0U;

    const uint64_t cur_ms = now_ms;
    const uint32_t delta_ms =
        rt.last_tick_ms == 0U ? 16U : (cur_ms >= rt.last_tick_ms ? static_cast<uint32_t>(cur_ms - rt.last_tick_ms) : 0U);
    rt.last_tick_ms = cur_ms;
    sysui_sim::SetMonotonicTimeUs(static_cast<int64_t>(cur_ms) * 1000LL);
    if (delta_ms > 0U) {
        lv_tick_inc(std::min<uint32_t>(delta_ms, 200U));
    }

    if (lv_indev_t* indev = rt.ui_state->host_pointer.indev(); indev != nullptr) {
        lv_indev_read(indev);
    }

    // Run LVGL once, then safely drain deferred actions & background cover decode jobs outside LVGL callbacks.
    lv_timer_handler();

    if (!rt.deferred_actions.empty()) {
        std::vector<SystemUiAction> batch = std::move(rt.deferred_actions);
        rt.deferred_actions.clear();
        for (const auto& act : batch) {
            rt.HandleDeferredAction(act);
        }
        lv_timer_handler();
    }

    sysui_sim::DrainBackgroundJobs();
    if (!rt.deferred_actions.empty()) {
        std::vector<SystemUiAction> batch = std::move(rt.deferred_actions);
        rt.deferred_actions.clear();
        for (const auto& act : batch) {
            rt.HandleDeferredAction(act);
        }
        lv_timer_handler();
    }

    return rt.dirty ? 1U : 0U;
}

__attribute__((export_name("mp_sysui_take_dirty_rect"))) uint32_t mp_sysui_take_dirty_rect(uint32_t* out_xywh) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized || !rt.dirty || rt.dirty_max_x <= rt.dirty_min_x || rt.dirty_max_y <= rt.dirty_min_y) {
        return 0U;
    }
    if (out_xywh != nullptr) {
        out_xywh[0] = rt.dirty_min_x;
        out_xywh[1] = rt.dirty_min_y;
        out_xywh[2] = rt.dirty_max_x - rt.dirty_min_x;
        out_xywh[3] = rt.dirty_max_y - rt.dirty_min_y;
    }
    rt.dirty = false;
    rt.dirty_min_x = kWidth;
    rt.dirty_min_y = kHeight;
    rt.dirty_max_x = 0U;
    rt.dirty_max_y = 0U;
    return 1U;
}

__attribute__((export_name("mp_sysui_copy_dirty_rgba"))) const uint8_t* mp_sysui_copy_dirty_rgba(
    uint32_t x, uint32_t y, uint32_t w, uint32_t h) {
    SysUiRuntime& rt = Rt();
    if (!rt.initialized || x >= kWidth || y >= kHeight || w == 0U || h == 0U || x + w > kWidth || y + h > kHeight) {
        return nullptr;
    }
    uint8_t* dst = rt.rgba_scratch.data();
    for (uint32_t row = 0U; row < h; ++row) {
        const uint8_t* src_row = rt.fb_xrgb.data() + (static_cast<size_t>(y + row) * kWidth + x) * kBpp;
        uint8_t* dst_row = dst + static_cast<size_t>(row) * w * 4U;
        for (uint32_t col = 0U; col < w; ++col) {
            // LVGL XRGB8888 little-endian memory order: [B, G, R, X] -> Canvas RGBA: [R, G, B, 255]
            dst_row[col * 4U + 0U] = src_row[col * 4U + 2U];
            dst_row[col * 4U + 1U] = src_row[col * 4U + 1U];
            dst_row[col * 4U + 2U] = src_row[col * 4U + 0U];
            dst_row[col * 4U + 3U] = 255U;
        }
    }
    return dst;
}

__attribute__((export_name("mp_sysui_copy_full_rgba"))) const uint8_t* mp_sysui_copy_full_rgba(void) {
    return mp_sysui_copy_dirty_rgba(0U, 0U, kWidth, kHeight);
}

__attribute__((export_name("mp_sysui_poll_host_event"))) uint32_t mp_sysui_poll_host_event(uint32_t* out_triad) {
    SysUiRuntime& rt = Rt();
    if (rt.host_events.empty()) return 0U;
    HostEvent ev = rt.host_events.front();
    rt.host_events.erase(rt.host_events.begin());
    if (out_triad != nullptr) {
        out_triad[0] = ev.type;
        out_triad[1] = ev.arg0;
        out_triad[2] = ev.arg1;
    }
    return ev.type;
}

__attribute__((export_name("mp_sysui_poll_forwarded_touch"))) uint32_t mp_sysui_poll_forwarded_touch(
    uint32_t* out_quad) {
    SysUiRuntime& rt = Rt();
    if (rt.forwarded_touches.empty()) return 0U;
    const ForwardedTouch ev = rt.forwarded_touches.front();
    rt.forwarded_touches.erase(rt.forwarded_touches.begin());
    if (out_quad != nullptr) {
        out_quad[0] = ev.phase;
        out_quad[1] = ev.id;
        out_quad[2] = static_cast<uint32_t>(ev.x);
        out_quad[3] = static_cast<uint32_t>(ev.y);
    }
    return 1U;
}

__attribute__((export_name("mp_sysui_is_status_layer_open"))) uint32_t mp_sysui_is_status_layer_open(void) {
    return Rt().status_layer_open ? 1U : 0U;
}

__attribute__((export_name("mp_sysui_get_active_page"))) uint32_t mp_sysui_get_active_page(void) {
    return static_cast<uint32_t>(Rt().active_page);
}

}  // extern "C"
