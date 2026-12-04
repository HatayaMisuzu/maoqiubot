# Compatibility and host interfaces

Audited Maoqiu baseline: `3331b3257d2a99457f68184b6cbeac0baf7dc1e4`, host API 1. The source `scripts/backup.ts` uses a consistent SQLite snapshot, sanitizes access grants and connector configuration, and verifies attachments. This package does not replace or call that code and does not read the host database.

| Module | State | Current behavior |
| --- | --- | --- |
| Standard storage/recovery Skill | B | Importable documentation; requests existing host permission and review workflows. |
| Connection planning template | B | Reviewable configuration guidance, not an executable host/MCP configuration. |
| Local rclone list/copy preview/copy | C | Real separately tested CLI adapter. Local paths only; no host file bridge. |
| Local restic init/backup/snapshots/check | C | Real separately tested encrypted repository adapter. External credential callback is required. |
| Content-only recovery with restic dump + SHA-256 | C | Real restored bytes verified against original backup receipt in this environment. No metadata restoration. |
| Full metadata restore with restic restore --verify | C | Implemented and attempted; this container denied lchown and the CLI returned failure. No successful full metadata restore claim. |
| Cloud/object-store remotes | C | Only a plan; account credentials and host authorization are missing, no cloud test performed. |
| Retention deletion, destructive sync, scheduler | Unavailable | Not implemented. No fake tools are registered. Use host automation after bridges are available; any destructive retention needs separate authorization. |

| Runtime/platform | Status |
| --- | --- |
| Node.js >=22 | Uses ESM, built-in filesystem, crypto and child_process; tested with Node 24.22.1 |
| Linux amd64 rclone 1.76.0/restic 0.20.0 | Real local tests pass for copy, snapshots, integrity and content-only recovery |
| Windows x64 | Upstreams publish binaries; no Windows execution performed |
| Maoqiu SDK v1 file/process/credential bridge | Absent; backend is not registered as a tool |
| Python/GPU/model weights | Not needed |

The backend's `authorize`, scope-root arrays and `passwordProvider` are explicit independent adapter inputs for a future bridge. They are not invented SDK methods. Callers must own the workspace exclusively; path checks reject symlinks and special files but are not an OS sandbox against a concurrently hostile filesystem actor. Production process budgets and cancellation ownership also require host integration.
