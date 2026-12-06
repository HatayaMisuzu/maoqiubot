# Repository Judgment Rules

Rules enforced by code, types, tests, or CI are not repeated here (see `package.json`, `scripts/check-repo-invariants.mjs`, and `.github/workflows/check.yml`).

- Check `git status --short` before editing; never run `git commit`, `git push`, or destructive cleanup commands unless explicitly requested.
- Before replacing an installed desktop package in `dist/`, exit any running desktop workbench using that directory from the system tray.
- Keep edits minimal and local; follow existing TypeScript types, `fail(msg, status)` error idioms, and SQLite `inTransaction` boundaries.
- Never log, echo, or commit secrets, tokens, or `*.local.json` files.
