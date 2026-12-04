# Testing record

All commands below ran in the isolated package directory on Node `v24.22.1`, npm `10.9.4`, Linux x64. No external service or credential was used.

| Command | Result |
| --- | --- |
| `npm test` | Passed: 11 tests. Covers SDK v1 activation and a real local converter call; OpenAPI path/query/body mapping; bearer environment-variable references without secret values; rejection of unsupported refs, auth, parameter types, and HTTP/IP endpoints; request-body composition/unsupported top-level constraint rejection; operation/path/document server precedence and an explicit base URL override; actual localhost DNS resolution; a bounded GET to an actual temporary loopback HTTP server; exact URL allowlisting; redirect rejection; rejection of the explicitly listed common metadata hostnames/IPs, including DNS aliases when private-network access is authorized; and in-flight cancellation. |
| `node --experimental-strip-types test/verify-host.mjs /home/hatch/workspace/maoqiubot` | Passed against the read-only host source: stage, validate, activate, call the generated converter tool, validate generated `httpTools`, disable, restart, reimport, and uninstall. Test data was created under this package's `.work` directory and cleaned afterward. |

Not tested: public DNS, external HTTPS/TLS certificate validation, webhook receipt, live MCP services, write operations against a service, Windows, production credential handling, or host grant revocation. The SDK converter itself has no network or stored credentials to revoke.
