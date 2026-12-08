# Claude Code Instructions

Follow [AGENTS.md](AGENTS.md) and [.agents/skills/micropixel-vibe-coding/SKILL.md](.agents/skills/micropixel-vibe-coding/SKILL.md) for all MicroPixel & XIAO Pocket Vibe Coding, simulator preview, visual verification, and hardware deployment workflows.

Quick reminders:
- **Default to zero-compile Pocket Lua 5.4.9 (`lua/main.lua` → `.ccapp`)**: do NOT use C++, WASI-SDK, or `wamrc` unless the user explicitly asks for C++23 Wasm.
- Run `python3 scripts/vibe.py setup` to verify the Web Simulator and bundled `pocket-lua.wasm` runtime (zero compiler download).
- Create user apps under `workspace-apps/<app-name>` using `python3 scripts/vibe.py init ...` unless asked otherwise, and preserve unrelated changes.
- Always preview and inspect rendered PNG screenshots (`python3 scripts/vibe.py preview ...`) and test interactions before reporting completion.
- Never flash hardware without explicit user confirmation.
