# Custom Kilo Code backup

This private repository preserves the owner's modified Kilo Code source and configuration.

## Preserved version

- Source branch: `custom/dev-build`
- Source commit: `7c60b98bd0f8032c7509af539b520d979e512810`
- Extension base version: `7.8.44`
- Installed build identity: `7.8.44-snapshot+7c60b98bd0.dylan-stechmann`

The Git history contains the complete customized source. The `backup/` directory contains settings, custom skills, and a settings restore helper. The matching VSIX is stored as a private GitHub release asset so it can be reinstalled without rebuilding.

## Recover after a VS Code extension update

1. Open this repository's **Releases** page and download the custom VSIX and its `.sha256` file.
2. Verify the download with `sha256sum -c <checksum-file>` in the download directory.
3. Reinstall it using your VS Code CLI:

   ```bash
   code --install-extension /path/to/custom-kilo-code.vsix --force
   ```

4. Fully restart VS Code. Do not run this while an important extension-host operation is active.

If automatic updates replace the custom build again, repeat these steps. You can also disable automatic extension updates in VS Code; the available per-extension controls depend on the VS Code version.

## Restore settings

Credentials are deliberately **not** stored in Git. In `backup/settings/kilo/kilo.jsonc`, replace every `REPLACE_WITH_...` placeholder with the corresponding current credential before restoring. Authentication stored by Kilo, GitHub, Google, or other applications is not included.

Review the machine-specific paths and server addresses in the snapshot before using it on another machine.

```bash
bash backup/restore-settings.sh
```

The helper saves any files it would replace under `~/.local/share/kilocode-custom-settings-restore/<timestamp>/`, then restores the sanitized global Kilo configuration, custom skills, workspace Kilo configuration, and workspace VS Code MCP settings. Set `KILO_WORKSPACE` first if the workspace is not `/workspace`.

Restart Kilo/VS Code after restoration. Re-authenticate through each provider's normal application flow rather than adding credentials to this repository.

## Rebuild instead of using the VSIX

With Bun and the repository dependencies installed:

```bash
git checkout custom/dev-build
bun install
bun run --cwd packages/kilo-vscode package
cd packages/kilo-vscode
bunx vsce package --out ../../custom-kilo-code.vsix
```

The source commit and packaged VSIX should remain matched. Do not publish this private backup or its machine-specific configuration publicly without reviewing it first.
