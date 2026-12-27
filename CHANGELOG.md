# Changelog

## 1.2.1 - Unreleased

- Use plain text for after-message summaries and `/cost` prompts so Copilot dialogs, saved sessions and non-terminal clients no longer show ANSI escape codes. The terminal footer keeps its colours.

## 1.2.0 - Unreleased

- Add a `pi` session surface that imports historical GitHub Copilot usage from the Pi coding agent (`~/.pi/agent/sessions/**/*.jsonl`, honouring `PI_CODING_AGENT_DIR`) into the session ledger and rolling 24h/7d/30d windows.
- Fold only `provider: "github-copilot"` turns, using each turn's authoritative `cost.total` (USD) converted to nano-AIU, with tokens and per-model metrics; ignore non-Copilot providers. Discovery walks both top-level session files and nested subagent `run-*/session.jsonl` files.
- Show retained cost and session counts split by Copilot CLI, VS Code, and Pi in the `/cost` overview and Diagnostics.

## 1.1.2 - Unreleased

- Prefer Copilot's displayed context window over smaller request/billing thresholds when rendering `Ctx`, matching Copilot CLI's `/context` view for models that expose both values.
- Keep GPT-5.4/GPT-5.5 `272_000` values as pricing-tier thresholds only, not displayed context-window caps.

## 1.1.0 - Unreleased

- Use Copilot CLI 1.0.62 plugin-shipped native extension support instead of the legacy setup skill and generated user-extension shim.
- Configure the custom footer/statusline from the native extension on startup, preserving prior footer/statusline settings for `/cost` uninstall.
- Migrate existing users by removing the old generated `~/.copilot/extensions/copilot-cost` shim when it has the known managed marker and clearing stale `ext-cost-setup` disabled-skill entries.
- Remove `ext-cost-setup`, setup scripts, shim installer/uninstaller code, and setup-script tests.
- Update install, update, uninstall, development, architecture, and native-extension reference docs for the native plugin extension flow.

## 1.0.1 - 2026-06-14

- Release `copilot-cost` as a marketplace plugin package with aligned plugin, extension, lockfile, and marketplace metadata versions.

## 1.0.0 - 2026-06-14

- Initial `copilot-cost` release.
- Show Copilot CLI message, conversation, session, context, cache, and rolling usage metrics after messages and in the statusline footer.
- Provide `/cost` overview, settings, format customization, diagnostic export, clear-data, and uninstall flows.
