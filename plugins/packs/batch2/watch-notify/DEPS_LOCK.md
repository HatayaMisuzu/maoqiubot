# Dependency lock

- Runtime dependency packages: none.
- Test dependency packages: none; tests use `node:test`.
- Node.js engine: `>=20.19.0` (built-in `fetch`, ESM, AbortController, and current `fs.watch` behavior).
- `package-lock.json` records an empty npm dependency graph. `npm ci --ignore-scripts` should require no third party download.
- No Chromium, Python environment, native module, model, or external server is included.
