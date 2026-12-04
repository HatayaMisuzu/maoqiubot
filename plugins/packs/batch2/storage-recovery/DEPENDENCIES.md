# Locked dependency and tool review

The ZIP has no npm runtime dependencies or CLI binaries. `package-lock.json` v3 locks this private JavaScript package only. The test tools are external artifacts kept outside the ZIP in the batch workspace `.tools/` directory.

| Tool | Tested version and official artifact | Verified SHA-256 |
| --- | --- | --- |
| rclone | `v1.76.0`, `rclone-v1.76.0-linux-amd64.zip` | `b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7` |
| restic | `v0.20.0`, `restic_0.20.0_linux_amd64.bz2` | `0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7` |

Hashes were compared with the official `SHA256SUMS` for the same tagged releases downloaded over HTTPS. This is a checksum consistency check, not an independently authenticated signing-key verification. Release binaries were not modified. Their executed version output was rclone `v1.76.0` compiled with Go `1.27.3`, restic `0.20.0` compiled with Go `1.27.4`, Linux amd64.

Review date: 2026-12-04. rclone's latest-release API reported v1.76.0 published 2026-11-06. restic's latest-release GitHub API returned HTTP 403; its public release page linked v0.20.0, which was downloaded by exact official release URL. The failure is retained as a limit on metadata review, not retried through another API.

Official sources reviewed:

- <https://github.com/rclone/rclone/releases/tag/v1.76.0>
- <https://github.com/rclone/rclone/releases/download/v1.76.0/SHA256SUMS>
- <https://raw.githubusercontent.com/rclone/rclone/v1.76.0/COPYING> — MIT license text retrieved.
- <https://rclone.org/commands/rclone_copy/> — copy semantics and dry-run option.
- <https://github.com/restic/restic/releases/tag/v0.20.0>
- <https://github.com/restic/restic/releases/download/v0.20.0/SHA256SUMS>
- <https://raw.githubusercontent.com/restic/restic/v0.20.0/LICENSE> — BSD-2-Clause text retrieved.
- <https://restic.readthedocs.io/en/stable/050_restore.html> and the exact binary `restore --help` — `--verify`, explicit target, and ownership behavior.

The follow-up checked official Windows AMD64 ZIPs against the release checksums. `rclone-v1.76.0-windows-amd64.zip` matched `8b4fd2737ade4e70c057ef4a49deb7cffe94b0fb9d7587c189d149823f21a1dc`; `restic_0.20.0_windows_amd64.zip` matched `bba9061c3dce081701ab353ec8cb73a78be73b71a538aad560f2d1067602b7fe`. The 1.0.1 content recovery adapter now resolves Windows local drive paths in the restic snapshot tree. Provider authentication, cloud backend compatibility, quotas, and cloud retention remain outside the local test scope.

No third-party source or binary is redistributed in this ZIP. If a future distribution bundles rclone, preserve its MIT notice and review the exact binary's Go dependency license inventory. If it bundles restic, preserve the BSD-2-Clause notices and review its bundled dependencies. The CLI use here does not license this plugin to redistribute arbitrary upstream dependencies without their notices.

No CLI vulnerability database or Go dependency advisory scan completed in this session. Version recency and successful local tests are not proof of vulnerability absence. Review upstream release/security notes and the exact target platform build before production approval; no “clean” CLI vulnerability claim is made.
