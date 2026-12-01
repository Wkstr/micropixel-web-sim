# Claude Code Instructions

Follow [AGENTS.md](AGENTS.md) and [.agents/skills/micropixel-vibe-coding/SKILL.md](.agents/skills/micropixel-vibe-coding/SKILL.md) for all MicroPixel Vibe Coding, simulator preview, visual verification, and hardware deployment workflows.

Quick reminders:
- Run `python3 scripts/vibe.py setup` before building apps to ensure the official MicroPixel Guest SDK, WASI-SDK, and simulator build are ready (no local `wamrc` or ESP-IDF needed).
- Create user apps under `workspace-apps/<app-name>` unless asked otherwise, and preserve unrelated changes.
- Always preview and inspect rendered PNG screenshots (`python3 scripts/vibe.py preview ...` or MCP `micropixel_build_and_preview`) and test interactions before reporting completion.
- Never flash hardware without explicit user confirmation.
