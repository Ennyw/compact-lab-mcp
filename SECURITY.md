# Security policy

## Reporting a vulnerability

Please report security issues privately through GitHub Security Advisories:
<https://github.com/Ennyw/compact-lab-mcp/security/advisories/new>.

Do not open a public issue for a vulnerability. Include the affected version,
platform, a minimal reproduction (command or MCP tool call) and the impact you
believe it has. You can expect an initial response within a few days.

## Scope and design

Compact Lab runs local developer tooling. Useful context for reviewers:

- The MCP transport is local stdio only; there is no hosted service and no
  telemetry.
- The only network requests are read-only health probes to the node, indexer and
  proof-server URLs you configure (`devnet_status` / `devnet`). Tokens and
  credentials in URLs are redacted from all output.
- Compiler invocations use argv arrays, never shell interpolation, except when a
  command is explicitly run inside WSL (the script is POSIX single-quoted). The
  `COMPACT_LAB_COMPILER` and `COMPACT_LAB_ZKIR` overrides execute the file you
  point them at; only set them to executables you trust.
- `.cmd`/`.bat` compiler wrappers are executed through `cmd.exe /d /s /c` with
  quoted arguments on Windows, as required by the platform. Arguments that contain
  quotes or line breaks are refused.
- The compile cache lives in a per-user directory under the operating system temp
  directory (ignored if another user owns it or can write to it) and is keyed by
  the absolute output path plus a fingerprint of `contract-info.json`,
  `contract-manifest.json` and the `.zkir` files.
- Output capture is bounded (4 MB per compiler stream, 2 MB per zkir stream) with
  timeouts on compiler and network operations.

## Supported versions

Security fixes are applied to the latest released version on `main`.
