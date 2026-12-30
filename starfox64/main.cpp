#include <array>
#include <atomic>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <stdexcept>

#include <emscripten.h>
#include <emscripten/proxying.h>
#include <emscripten/threading.h>

#include "librecomp/game.hpp"
#include "ovl_patches.hpp"

extern "C" void recomp_entrypoint(uint8_t* rdram, recomp_context* ctx);
gpr get_entrypoint_address();
extern RspUcodeFunc aspMain;

EM_JS(int, init_renderer, (), { return Module.browser.initRenderer(); });
EM_JS(void, display_list, (const uint8_t* ram, uint32_t address), {
    Module.browser.draw(HEAPU8, ram, address);
});
EM_JS(void, present_frame, (uint32_t origin, uint32_t horizontal), {
    Module.browser.present(origin, horizontal);
});
EM_JS(void, queue_pcm, (const int16_t* samples, size_t count), {
    Module.browser.queueAudio(HEAP16, samples >> 1, count);
});
EM_JS(void, set_frequency, (uint32_t frequency), { Module.browser.setFrequency(frequency); });
EM_JS(uint32_t, frames_remaining, (), { return Module.browser.audioFramesRemaining(); });
EM_JS(void, report_status, (const char* message, int error), {
    Module.browser.status(UTF8ToString(message), !!error);
});
EM_JS(void, save_to_browser, (), { Module.browser.persistSave(Module.FS); });

namespace {
constexpr auto game_id = u8"sf64.n64.us.1.1";
constexpr uint32_t disconnected = 0x80000000u;
std::array<std::atomic<uint32_t>, 4> input_state{0, disconnected, disconnected, disconnected};
emscripten::ProxyingQueue page_queue;

void page_sync(const std::function<void()>& action) {
    if (emscripten_is_main_runtime_thread()) {
        action();
    } else if (!page_queue.proxySync(emscripten_main_runtime_thread_id(), action)) {
        throw std::runtime_error("The browser thread could not process a game callback.");
    }
}

class BrowserRenderer final : public ultramodern::renderer::RendererContext {
public:
    explicit BrowserRenderer(uint8_t* rdram) : ram(rdram) {
        bool initialized;
        page_sync([&] { initialized = init_renderer(); });
        using SetupResult = ultramodern::renderer::SetupResult;
        setup_result = initialized ? SetupResult::Success : SetupResult::GraphicsDeviceNotFound;
        chosen_api = ultramodern::renderer::GraphicsApi::Auto;
    }

    bool valid() override { return setup_result == ultramodern::renderer::SetupResult::Success; }
    bool update_config(const ultramodern::renderer::GraphicsConfig&,
                       const ultramodern::renderer::GraphicsConfig&) override { return true; }
    void enable_instant_present() override {}
    void shutdown() override {}
    uint32_t get_display_framerate() const override { return 60; }
    float get_resolution_scale() const override { return 1; }

    void send_dl(const OSTask* task) override {
        const uint32_t address = osVirtualToPhysical(task->t.data_ptr);
        page_sync([&] { display_list(ram, address); });
    }

    void update_screen() override {
        const auto* vi = ultramodern::renderer::get_vi_regs();
        page_sync([&] { present_frame(vi->VI_ORIGIN_REG, vi->VI_H_START_REG); });
    }

private:
    uint8_t* ram;
};

void runtime_error(const char* message) {
    page_sync([&] { report_status(message, 1); });
}
}

extern "C" EMSCRIPTEN_KEEPALIVE void set_controller(unsigned port, uint32_t state) {
    if (port < input_state.size()) input_state[port].store(state, std::memory_order_relaxed);
}

void web_persist_save() {
    page_sync([] { save_to_browser(); });
}

extern "C" EMSCRIPTEN_KEEPALIVE bool prepare_rom() {
    static const bool registered = recomp::register_game({
        .rom_hash = 0x163fd3fc3813f54eULL,
        .internal_name = "STARFOX64",
        .game_id = game_id,
        .save_type = recomp::SaveType::Eep4k,
        .is_enabled = true,
        .entrypoint_address = get_entrypoint_address(),
        .entrypoint = recomp_entrypoint,
    });
    recomp::register_config_path("/");
    std::u8string id = game_id;
    const auto validation = recomp::select_rom("/selected.rom", id);
    std::filesystem::remove("/selected.rom");
    return registered && validation == recomp::RomValidationError::Good;
}

int main() {
    zelda64::register_overlays();
    page_sync([] { report_status("Starting Star Fox 64…", 0); });
    recomp::start_game(game_id);
    recomp::start({
        .project_version = {0, 1, 0, ""},
        .rsp_callbacks = {
            .get_rsp_microcode = [](const OSTask* task) -> RspUcodeFunc* {
                return task->t.type == M_AUDTASK ? aspMain : nullptr;
            },
        },
        .renderer_callbacks = {
            .create_render_context = [](uint8_t* ram, auto, bool)
                -> std::unique_ptr<ultramodern::renderer::RendererContext> {
                return std::make_unique<BrowserRenderer>(ram);
            },
        },
        .audio_callbacks = {
            .queue_samples = [](int16_t* samples, size_t count) {
                page_sync([&] { queue_pcm(samples, count); });
            },
            .get_frames_remaining = []() -> size_t {
                uint32_t frames;
                page_sync([&] { frames = frames_remaining(); });
                return frames;
            },
            .set_frequency = [](uint32_t frequency) {
                page_sync([&] { set_frequency(frequency); });
            },
        },
        .input_callbacks = {
            .get_input = [](int port, uint16_t* buttons, float* x, float* y) {
                const uint32_t state = input_state[port].load(std::memory_order_relaxed);
                if (state == disconnected) return false;
                *buttons = static_cast<uint16_t>(state);
                *x = static_cast<int8_t>(state >> 16) / 127.0f;
                *y = static_cast<int8_t>(state >> 24) / 127.0f;
                return true;
            },
            .get_connected_device_info = [](int port) -> ultramodern::input::connected_device_info_t {
                using namespace ultramodern::input;
                const bool connected = input_state[port].load(std::memory_order_relaxed) != disconnected;
                return {connected ? Device::Controller : Device::None, Pak::None};
            },
        },
        .gfx_callbacks = {
            .create_window = [](ultramodern::gfx_callbacks_t::gfx_data_t)
                -> ultramodern::renderer::WindowHandle { return nullptr; },
        },
        .error_handling_callbacks = {.message_box = runtime_error},
    });
}
