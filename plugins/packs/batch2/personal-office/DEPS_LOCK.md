# Dependency lock

- Runtime dependencies: none; Node.js built-ins only.
- Tests: `node:test`, built in to Node.
- Engine contract: Node.js `>=20.19.0`; workspace verification used v24.22.1.
- `package-lock.json` pins an empty npm graph. No npm install script, Python environment, browser, model, or native dependency is included.
- Optional external worker review targets, not package dependencies: ImapFlow 2.12.2, Nodemailer 10.6.3, python-caldav v3.7.0. Recheck advisories and pin a full transitive lock before deploying any worker.
