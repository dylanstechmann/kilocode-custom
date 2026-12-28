# Custom Kilo Code backup

This public repository preserves a personal hobby and learning fork of [Kilo Code](https://github.com/Kilo-Org/kilocode) (built on [OpenCode](https://github.com/anomalyco/opencode)), along with sanitized configuration and workflow notes. Changes in this fork include AI-assisted development and automated test/build verification; live VS Code extension host behavior after a window reload is verified separately by the owner.

## Upstream credits

- Upstream project: [Kilo-Org/kilocode](https://github.com/Kilo-Org/kilocode) (MIT)
- Core runtime foundation: OpenCode (`@opencode-ai/*`) and open-source workspace dependencies

## Preserved branch & release naming

- Source branch: `custom/dev-build`
- Extension base version: `7.8.44`
- Snapshot install identity: `7.8.44-snapshot+<shortsha>.dylan-stechmann` (built to `/tmp/kilo-vscode-snapshots/kilo-vscode-snapshot-<shortsha>-dylan-stechmann.vsix`)
- Release asset naming: `custom-kilo-code-<version>-<shortsha>.vsix`, `custom-kilo-code-<version>-<shortsha>.vsix.sha256`, and optional `manifest.json` release metadata matched to `HEAD` on `custom/dev-build`.

The Git history contains the complete customized source, including:

- **Per-tab isolated settings & semantic indexing**: subfolder-scoped indexing per tab, shared folder-unit workers across tabs using the same folder and embedding profile, Live vs. Manual watcher mode, and profile-mismatch warnings.
- **Globe Vector Database Manager**: view, create, start/pause, re-scan, compact, prune, clear, delete, and merge (virtual live multi-store or physical snapshot copy) LanceDB stores, with zero-reembed auto-slice from existing parent indexes.
- **OpenRouter provider sorting & advanced routing**: provider sorting (inherited by OpenRouter embeddings), quantization filters, ZDR, data collection, fallback policy, throughput/latency thresholds, and allow/ignore lists.
- **Compaction & custom provider controls**: per-tab context window & threshold percentage overrides, custom-provider editing with write-only secret redaction on config HTTP APIs, and partial token-limit preservation.
- **Container & WSL runtime resilience**: Playwright Chromium fallback (`wsl`, `dev-container`, `attached-container`, `ssh-remote`, `codespaces`, and local containers), async user-namespace sandbox detection, UTF-8 locale normalization, versioned `0600` live `kilo serve` discovery lifecycle, and narrow-sidebar/accessibility UI fixes.

The `backup/` directory contains sanitized settings, custom skills, and a hardened settings restore helper. Matching release `.vsix` + `.sha256` artifacts are uploaded as public GitHub release assets on `dylanstechmann/kilocode-custom` (and ignored from Git via `.gitignore`).

## Recover after a VS Code extension update

1. Open this repository's **Releases** page on `dylanstechmann/kilocode-custom` and download `custom-kilo-code-<version>-<shortsha>.vsix` and its `.sha256` checksum file.
2. Verify the download with `sha256sum -c custom-kilo-code-<version>-<shortsha>.vsix.sha256` in the download directory.
3. Reinstall it using your VS Code CLI:

   ```bash
   code --force --install-extension /path/to/custom-kilo-code-<version>-<shortsha>.vsix
   ```

4. Reload or restart VS Code when convenient (do not run a reload while an important extension-host operation is active).

If automatic updates replace the custom build again, repeat these steps. You can also disable automatic extension updates in VS Code; the available per-extension controls depend on the VS Code version.

## Restore settings

Credentials are deliberately **not** stored in Git. **Never put real API keys into Git-tracked files under `backup/`.** Run the restore script first, then replace `REPLACE_WITH_...` placeholders **only** in the restored user file at `$HOME/.config/kilo/kilo.jsonc`. Authentication stored by Kilo, GitHub, Google, or other applications is not included.

Review the machine-specific paths and server addresses in the restored files before using them on another machine.

```bash
# Set KILO_WORKSPACE first if your workspace is not /workspace:
bash backup/restore-settings.sh
```

The helper sets `umask 077`, canonicalizes `HOME` and `KILO_WORKSPACE`, refuses symlinked destinations, archives any pre-existing files it would replace under `~/.local/share/kilocode-custom-settings-restore/<timestamp>/` (`0700`), and overwrites the following 7 files (`0600`) plus custom skills:

> **Security note on permissive defaults:** `backup/settings/kilo/kilo.jsonc` includes `"permission": { "bash": "allow", "browser_open": "allow", "doom_loop": "allow" }` for personal sandboxed container workflows, and `backup/settings/vscode/settings.json` sets `"kimi.yoloMode": true`. Review and tighten those permissions before using the restored files on untrusted repositories.

| Target path | Source in repo | Notes |
|---|---|---|
| `$HOME/.config/kilo/kilo.jsonc` | `backup/settings/kilo/kilo.jsonc` | Replace `REPLACE_WITH_...` placeholders here after restoring (`"share": "manual"` by default); review `"permission"` entries |
| `$HOME/.config/kilo/opencode.json` | `backup/settings/kilo/opencode.json` | Sanitized OpenCode settings |
| `$HOME/.config/kilo/tui.json` | `backup/settings/kilo/tui.json` | Sanitized TUI settings |
| `$HOME/.config/kilo/colab-mcp.md` | `backup/settings/kilo/colab-mcp.md` | Colab MCP workflow notes |
| `$workspace/.vscode/settings.json` | `backup/settings/vscode/settings.json` | Overwrites workspace VS Code settings (sets `"kimi.yoloMode": true`) |
| `$workspace/.vscode/mcp.json` | `backup/settings/vscode/mcp.json` | Workspace MCP server definitions |
| `$workspace/.kilo/kilo.jsonc` | `backup/workspace/kilo.jsonc` | Workspace Kilo configuration |
| `$HOME/.kilo/skills/*` | `backup/settings/skills/*` | Custom local skills (copied per skill directory) |

### Local embedding proxy alignment & model ID casing

When sharing LanceDB indexes with the local caching embedding proxy:

- **Proxy base URL**: `http://127.0.0.1:8311/v1` (configured under `indexing["openai-compatible"].baseUrl`)
- **Model ID**: `qwen/qwen3-embedding-8b` (dimension `1024`)
- **Case-sensitive hash warning**: LanceDB store directory hashes include the exact embedding model string. `qwen/qwen3-embedding-8b` (lowercase, matching OpenRouter & the local proxy) and `Qwen/Qwen3-Embedding-8B` (mixed case, as used by DeepInfra directly in the sample `backup/settings/kilo/kilo.jsonc`) hash to **different** LanceDB stores and will not share vectors. Keep the exact casing consistent across your global Kilo config, Globe DBs, and local proxy.

After restoring:

1. Edit `$HOME/.config/kilo/kilo.jsonc` (never `backup/settings/kilo/kilo.jsonc`) to fill in your current `REPLACE_WITH_...` API keys.
2. Review `$workspace/.vscode/settings.json` (in particular `"kimi.yoloMode": true`) and machine-specific MCP paths.
3. Restart Kilo/VS Code and re-authenticate through each provider's normal application flow rather than storing credentials in this repository.

## Container Runtime & Live Discovery

### Live `kilo serve` discovery file

When the extension starts its managed `kilo serve --port 0` child process, `ServerManager` writes an atomic discovery record (POSIX `0700` directory, `0600` file) and removes it on child exit or extension disposal:

- Path: `${XDG_STATE_HOME:-$HOME/.local/state}/kilo/vscode-server-<extensionHostPid>.json`
- Schema (`version: 1`):
  ```json
  {
    "version": 1,
    "pid": 12345,
    "childPid": 12399,
    "port": 41999,
    "username": "kilo",
    "password": "<64-hex-random-password>",
    "directory": "/workspace",
    "startedAt": "2026-12-26T17:00:00.000Z"
  }
  ```

### Container & WSL browser fallback and environment overrides

In Linux containers and WSL (including `wsl`, `dev-container`, `attached-container`, `ssh-remote`, `codespaces`, and local containers) when `kilo-code.new.agentManager.browser.useSystemChrome` has no explicit user override:

- `BrowserBroker` falls back from missing system Chrome to an installed Playwright Chromium / headless shell.
- Linux user-namespace sandbox availability is probed asynchronously via `unshare -U true`. When unavailable, Chromium launches with `--no-sandbox` (logged explicitly) and is restricted to local loopback (`http://localhost` / `http://127.0.0.1`) unless explicitly opted in.
- Supported environment overrides:

| Environment variable | Effect |
|---|---|
| `CHROME_PATH` | Explicit path to system Chrome/Chromium binary |
| `PLAYWRIGHT_BROWSERS_PATH` | Override Playwright browser cache directory (defaults to `$HOME/.cache/ms-playwright`) |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | Explicit Playwright Chromium executable path |
| `KILO_BROWSER_ALLOW_UNSANDBOXED_PUBLIC=1` | Explicitly allow public `https://` browsing when Chromium runs with `--no-sandbox` |
| `KILO_BWRAP_PATH` | Override bundled Bubblewrap (`bwrap`) binary path for CLI sandboxing |
| `KILO_SKIP_BUNDLED_BWRAP=1` | Skip compiling bundled Bubblewrap with Zig when building a compiled Linux CLI binary without Zig installed |

`ServerManager` also normalizes unset or ASCII-only locales (`C`, `POSIX`) to `C.UTF-8` on Linux (`en_US.UTF-8` on macOS) so UTF-8 tool output and filenames work cleanly inside minimal containers.

## Rebuild & package from source

With Bun and repository dependencies installed, build the SDK and **compiled** CLI binary before running typecheck, production bundle checks, and `vsce package` (omitting `--compiled` allows `local-bin.ts` to emit a non-portable local-dev bash wrapper pointing to this checkout; set `KILO_SKIP_BUNDLED_BWRAP=1` on Linux if Zig is not installed):

```bash
export PATH="$HOME/.bun/bin:$PATH"
git checkout custom/dev-build
bun install

# Fast local dev snapshot (builds to /tmp/kilo-vscode-snapshots/kilo-vscode-snapshot-<shortsha>-<user>.vsix):
KILO_SKIP_BUNDLED_BWRAP=1 bun run --cwd packages/kilo-vscode snapshot:build
# Or build + install locally without reloading VS Code:
# KILO_SKIP_BUNDLED_BWRAP=1 bun run --cwd packages/kilo-vscode snapshot:install

# 1. Prepare workspace SDK and compile the portable standalone CLI binary:
bun run --cwd packages/kilo-vscode prepare:sdk
KILO_SKIP_BUNDLED_BWRAP=1 bun --cwd packages/kilo-vscode script/local-bin.ts --compiled

# 2. Verify types, lint, and production bundles:
bun run --cwd packages/kilo-vscode typecheck
bun run --cwd packages/kilo-vscode build:check:production

# 3. Package matching portable release VSIX + SHA-256 at repo root (plus optional manifest.json for release tracking):
SHORT_SHA="$(git rev-parse --short HEAD)"
VERSION="$(bun -e 'console.log(require("./packages/kilo-vscode/package.json").version)')"
(cd packages/kilo-vscode && ./node_modules/.bin/vsce package --no-dependencies --skip-license -o "../../custom-kilo-code-${VERSION}-${SHORT_SHA}.vsix")
sha256sum "custom-kilo-code-${VERSION}-${SHORT_SHA}.vsix" > "custom-kilo-code-${VERSION}-${SHORT_SHA}.vsix.sha256"

# Optional: stage-install locally without reloading VS Code:
code --force --install-extension "custom-kilo-code-${VERSION}-${SHORT_SHA}.vsix"
```

The source commit (`git rev-parse --short HEAD`), packaged VSIX, `.sha256`, and any release `manifest.json` should remain matched. Do not push to upstream `origin` (`Kilo-Org/kilocode.git`); push personal fork updates only to `backup` (`dylanstechmann/kilocode-custom.git`).
