---
name: storage-recovery
description: Prepare and review scoped rclone transfer or restic snapshot and recovery work without bypassing Maoqiu file, credential, or background authorization.
---

# Storage transfer and snapshot recovery

This package provides configuration guidance and a separately tested backend. It registers no file, process, credential, cloud, or backup tool in Maoqiu SDK v1.

1. Establish the exact source, destination, account, read/write actions, file scope, and purpose. Distinguish copying, synchronization, and recoverable snapshots. Do not equate synchronization with backup.
2. Use an existing official connector for ordinary shared cloud files when available. For rclone/restic, have the owner install reviewed CLI versions and authenticate through the official provider flow outside model-visible text. Never ask the user to paste a password, token, or full secret config.
3. Use File Workbench's existing directory permission path when available. This SDK v1 package cannot call it itself. Do not use a raw local process or credential file to bypass missing permission bridges.
4. Preview copies using `rclone copy --dry-run` against explicit reviewed paths/remotes. Do not use `sync`, `move`, delete, purge, forget, prune, repository unlock, or retention deletion as part of this package's default workflow.
5. Database backups must come from the host's existing consistent backup mechanism. Do not copy an active SQLite database or its WAL files and call that a complete backup. This local adapter rejects direct database files, secret files, browser profile material, symlinks, and special files.
6. For snapshots, record the explicit snapshot ID and file content manifest from the completed backup receipt. Use `restic check --read-data` for full repository data integrity. Retention recommendations are written plans only; no history is deleted by this package.
7. Restore to a new authorized destination. Full `restic restore --verify` restores metadata and may require OS privileges. If the owner chooses content-only recovery, `restoreContents` uses `restic dump` and validates every recovered file's byte count and SHA-256 against the retained original receipt; it does not restore ownership, ACLs, timestamps, or empty directories.
8. Report actual receipts, restored-file checks, CLI errors, cancellation, and unverified cloud/platform behavior. Hand periodic work and reports to the host's existing automation only after its background file/credential/process authorization bridges exist. Do not start a parallel scheduler.

The local adapter requires an explicit revocable authorization callback, file scope roots, and external credential callback. Those callbacks are independent test seams, not Maoqiu SDK APIs. Full production cloud access and background execution remain unavailable until the host supplies those interfaces.
