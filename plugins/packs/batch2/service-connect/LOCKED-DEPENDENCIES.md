# Locked dependencies

The package has no npm runtime or development dependencies. `package-lock.json` is npm lockfile version 3 with an empty package graph. Tests use only Node's built-in `node:test`, assertion, DNS, and HTTP modules. No install script, native module, generated client, or large runtime is included.

Recreate/check the lock metadata with:

```sh
npm install --package-lock-only --ignore-scripts --offline
```
