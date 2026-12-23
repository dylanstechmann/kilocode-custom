# Colab MCP server (`colab`)

## What it is

A local stdio MCP server, `/workspace/.agent-tools/mcp/colab_mcp.py`, that wraps the
official `google-colab-cli`. It lets the agent run code on remote Colab VMs (CPU, GPU,
or TPU) using the owner's own Colab compute units. Sessions run on Google
infrastructure, **not** in this container.

## Prerequisites (already done)

- `google-colab-cli` installed via `uv tool` (binary at `/home/vscode/.local/bin/colab`).
- Application Default Credentials re-issued with the `colaboratory` scope:

  ```
  gcloud auth application-default login --no-launch-browser --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory
  ```

- Server registered in `kilo.jsonc` as `colab`.

The tunnel API is used because the `colaboratory.googleapis.com` public API returns
403 for this consumer account (`COLAB_CLI_PUBLIC_API=0` is set by the server).

## Tools

- `colab_usage` — show compute-unit burn rate and remaining balance.
- `colab_auth_status` — report the authenticated account and scopes (`whoami`).
- `colab_sessions` — list active sessions.
- `colab_status` — show one session's state and endpoint.
- `colab_new` — create a session; omit `gpu`/`tpu` for CPU, pass one for an accelerator
  (`gpu`: T4/L4/G4/H100/A100, case-insensitive; `tpu`: v5e1/v6e1, case-insensitive;
  optional `high_mem`). Takes up to ~4 minutes.
- `colab_exec` — run Python on the VM in the session; the kernel keeps state between
  calls.
- `colab_ls` — list files on the VM.
- `colab_upload` — copy a local file to the VM.
- `colab_download` — copy a remote file back to this container.
- `colab_rm` — delete a remote file.
- `colab_install` — pip-install packages in the session (pip forms such as
  `["-r", "requirements.txt"]` work).
- `colab_restart_kernel` — restart a session's kernel when a cell is wedged.
- `colab_stop` — stop one session or `all=true` (not both).

Typical flow:
`colab_usage` -> `colab_new` -> `colab_install`/`colab_upload` -> `colab_exec` ->
`colab_download` -> `colab_stop`.

**Always stop sessions when done: a running session keeps billing compute units.**

## Auth renewal

Access tokens refresh automatically, but the ADC refresh token can be revoked or expire
after long disuse. If `colab_auth_status` or `colab_usage` fail with auth errors, rerun:

```
gcloud auth application-default login --no-launch-browser --scopes=openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory
```

Open the printed URL, authorize, and paste the resulting code back into the terminal
(the same copy-paste flow used during setup). Verify with `colab --auth adc whoami`.

## After config changes

After adding or changing MCP configuration, reload the Kilo window / restart the
extension so the `colab` server's tools appear. `kilo.jsonc` changes are not picked up
live.

## Cost and limits

- Every running session bills compute units; check `colab_usage` before and after.
- Free/Pro quotas and accelerator availability apply (some accelerators are Pro-only).
- `colab_exec` takes an idle `timeout` (CLI `--timeout`, default 600 s) and a hard
  `max_wait` ceiling (client-side subprocess limit, default `min(max(timeout*2, 900),
  3540)` s). A client timeout or cancellation does **not** necessarily kill the remote
  cell; it may keep running on the VM. A second `colab_exec` queues behind the running
  cell, so only `colab_status` shows progress meanwhile. For a wedged kernel, use
  `colab_restart_kernel`; otherwise wait or stop the session.
- Local paths in `colab_upload`/`colab_download` resolve against `COLAB_LOCAL_ROOT`
  (default `/workspace`) and may not escape it when given relative. Downloads refuse
  to clobber an existing local file unless `overwrite=true`.
- The runtime proxy token (`colab-runtime-proxy-token=...`) is redacted from tool
  output before truncation.

## Troubleshooting

- **403 with `--public-api`** — expected for this account; use the default tunnel API
  (the server already does).
- **Auth errors mentioning missing scope** — the token lacks `colaboratory`; redo the
  login command above with the full scope list.
- **`Session not found`** — the session was stopped or expired; create a new one with
  `colab_new`.
- **Ports/keyring** — not needed; ADC is file-based under
  `~/.config/gcloud/application_default_credentials.json`.
