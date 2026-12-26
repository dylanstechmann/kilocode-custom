# Custom Kilo Code backup

This private repository preserves a personal hobby and learning fork of [Kilo Code](https://github.com/Kilo-Org/kilocode) (built on [OpenCode](https://github.com/anomalyco/opencode)), along with sanitized configuration and workflow notes. Changes in this fork include AI-assisted development and automated test/build verification; live VS Code extension host behavior after a window reload is verified separately by the owner.

## Upstream credits

- Upstream project: [Kilo-Org/kilocode](https://github.com/Kilo-Org/kilocode) (MIT)
- Core runtime foundation: OpenCode (`@opencode-ai/*`) and open-source workspace dependencies

## Preserved branch & release naming

- Source branch: `custom/dev-build`
- Extension base version: `7.8.44`
- Snapshot install identity: `7.8.44-snapshot+<shortsha>.dylan-stechmann` (built to `/tmp/kilo-vscode-snapshots/kilo-vscode-snapshot-<shortsha>-dylan-stechmann.vsix`)
- Release asset naming: `custom-kilo-code-<version>-<shortsha>.vsix` and `custom-kilo-code-<version>-<shortsha>.vsix.sha256` (e.g. `custom-kilo-code-7.8.44-<shortsha>.vsix`), matched to `HEAD` on `custom/dev-build`.

The Git history contains the complete customized source (including container Playwright Chromium fallback + gated sandbox detection, UTF-8 locale normalization, container sandbox diagnostics, `0600` live `kilo serve` discovery lifecycle, and narrow-sidebar/accessibility UI fixes). The `backup/` directory contains sanitized settings, custom skills, and a settings restore helper. Matching release `.vsix` + `.sha256` artifacts are uploaded as private GitHub release assets on `dylanstechmann/kilocode-custom` (and ignored from Git via `.gitignore`).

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

Credentials are deliberately **not** stored in Git. In `backup/settings/kilo/kilo.jsonc`, replace every `REPLACE_WITH_...` placeholder with the corresponding current credential before restoring. Authentication stored by Kilo, GitHub, Google, or other applications is not included.

Review the machine-specific paths and server addresses in the snapshot before using it on another machine.

```bash
bash backup/restore-settings.sh
```

The helper saves any files it would replace under `~/.local/share/kilocode-custom-settings-restore/<timestamp>/`, then restores the sanitized global Kilo configuration, custom skills, workspace Kilo configuration, and workspace VS Code MCP settings. Set `KILO_WORKSPACE` first if the workspace is not `/workspace`.

Restart Kilo/VS Code after restoration. Re-authenticate through each provider's normal application flow rather than adding credentials to this repository.

## Rebuild & package from source

With Bun and the repository dependencies installed:

```bash
export PATH="$HOME/.bun/bin:$PATH"
git checkout custom/dev-build
bun install
bun run --cwd packages/kilo-vscode typecheck
bun run --cwd packages/kilo-vscode build:check:production

# Stage-install snapshot without reloading VS Code:
bun run --cwd packages/kilo-vscode snapshot:install

# Package matching release VSIX + SHA-256 at repo root:
SHORT_SHA="$(git rev-parse --short HEAD)"
VERSION="$(bun -e 'console.log(require("./packages/kilo-vscode/package.json").version)')"
(cd packages/kilo-vscode && bunx vsce package --no-dependencies --skip-license -o "../../custom-kilo-code-${VERSION}-${SHORT_SHA}.vsix")
sha256sum "custom-kilo-code-${VERSION}-${SHORT_SHA}.vsix" > "custom-kilo-code-${VERSION}-${SHORT_SHA}.vsix.sha256"
```

The source commit (`git rev-parse --short HEAD`) and packaged VSIX should remain matched. Do not push to upstream `origin` (`Kilo-Org/kilocode.git`); push personal fork updates only to `backup` (`dylanstechmann/kilocode-custom.git`).
