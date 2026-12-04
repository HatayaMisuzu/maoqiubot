# Compatibility matrix

| Component | Status | Notes |
| --- | --- | --- |
| MaoQiu Plugin SDK | hostApi 1 global entry + Skill | A metadata event relay/checker uses only actual SDK registration, event subscription, and dataDir; C file/network backends are not registered. |
| Node.js backend | Node 20.19+ | Tested with the workspace Node version recorded in `test-results.txt`; uses only built-ins. |
| Linux | source implementation | Real local filesystem watcher and loopback webhook exercised in tests. |
| Windows | unverified | `fs.watch` event delivery and atomic file replacement differ by filesystem; no Windows machine test was run. |
| macOS | unverified | No macOS filesystem watcher test was run. |
| changedetection.io / Uptime Kuma / Apprise | configuration only | No service is bundled or contacted by this package. Connect and verify each through the host's normal MCP flow. |
| RSS / GitHub / process health / desktop notification | not integrated | Requires a connected service or a future host authorization bridge. |
| Project-scoped installation | rejected by host | Global event adapters/checkers cannot be registered by a project package; checker calls still enforce their thread/project scope. |
