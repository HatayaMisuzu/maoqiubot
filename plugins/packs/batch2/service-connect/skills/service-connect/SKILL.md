---
name: service-connect
description: Inspect a supplied OpenAPI JSON document, create a small reviewable httpTools draft, or guide the user to an already configured MCP/API connection.
license: MIT
compatibility: Maoqiu Plugin SDK hostApi 1; requires the existing web/API or MCP connection to be configured for live calls.
metadata:
  category: service-integration
  status: candidate
---

# Service Connect

Use `service-connect__openapi_operation_to_http_tool` only with an OpenAPI 3 JSON object the user provided in the current request. Select one `operationId`, convert it, and show the generated endpoint, method, input fields, and auth requirement for review.

Before the user imports a draft, verify the exact service host, operation, HTTP method, path, parameter mapping, response field selection, and owner approval for write operations. Keep credentials in the host's configured environment variable; never ask for or repeat a secret value. The converter accepts only fixed public HTTPS hostnames and a small scalar subset.

For live service calls, use an already configured and authorized MCP or declarative API tool. Do not fetch arbitrary OpenAPI URLs, probe hosts, scan ports, follow redirects, run shell commands, or forward credentials through this Skill. Ask the owner to configure a specific HTTPS URL, method, and access scope through the host connection settings.

The standalone DNS/HTTP/TLS diagnostic adapter in the package is C status and is not a host tool. It requires an exact URL allowlist and an explicit private-network grant for private targets.
