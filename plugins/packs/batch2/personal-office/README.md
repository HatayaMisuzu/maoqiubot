# Personal Office (`personal-office`)

This package supplies a standard Skill and a review worksheet for account scoped office workflows. Its standalone backend enforces separate account adapters, query/draft defaults, exact single-use write authorization, result size limits, revocation, cancellation, adapter close cleanup, and error redaction. Its conflict helper requires explicit timezone offsets, so results do not depend on the machine timezone. It does not connect or sign in to an external account.

## Delivery status

- **B — importable SDK v1 Skill:** use separately authorized official Gmail, Microsoft Graph, Google Calendar, task, contact, or note connectors already configured through MaoQiu's normal MCP flow. `config/accounts.example.json` is a review worksheet, not an executable MCP profile. No fabricated MCP command, URL, or tool name is included.
- **C — independent adapter backend:** `src/office.js` and `src/http-bridge.js` are testable outside MaoQiu. The current SDK has no OAuth callback, credential proxy, attachment service, or per-account authorization broker. These files are intentionally absent from the host registration path.
- **A:** none. The package has no host tools claiming full email, calendar, task, contact, or note connectivity.

The Skill describes mail search/read/draft/classification/send, calendar query/conflict review and changes, tasks, contacts, and notes. Actual service operations depend on the account's official connector and granted scopes. Read, query, and draft are the defaults. Sending, deleting, classifying on the server, editing meetings or inviting people, changing tasks/contacts, and writing notes each require separate authorization.

## Independent backend boundary

`createOfficeHub()` receives a trusted, already authenticated adapter for each account. It never accepts a password or token. Account IDs, allowed operations, lifecycle, and in-flight cancellation are separate. A write requires a fresh approval object tied to its account, operation, and a digest of the complete payload; its ID is consumed once even when the service later fails. This in-memory approval object is a local adapter contract, not an authorization that model text may mint. A future host must construct it only after a real approval.

The optional HTTP adapter calls one preauthorized fixed account route on an external authenticated bridge. It rejects URL credentials, follows no redirects, limits response bytes, and cancels on account revocation. It is not a universal HTTP proxy or an implementation of Gmail/Graph/IMAP/SMTP. The local tests run a real HTTP service that implements this narrow test contract; they do not demonstrate a third party provider connection.

Write uncertainty must be handled by inspecting the provider's real state before a retry. Aborting a send does not prove the provider never accepted it. Attachments and archival into MaoQiu remain unavailable until a host permission and attachment bridge exists. No background poller, scheduler, OAuth receiver, or mail trigger is created.

## Verification

```sh
npm ci --ignore-scripts --offline
npm test
```

See [test-results.txt](test-results.txt) for commands and actual results. The suite covers real loopback account routes, default denial, exact write approval and receipt, revocation of an in-flight HTTP request, secret error redaction, adapter close cleanup, and calendar conflicts with explicit timezone offsets. No real mail was sent and no account was logged in.

## Upstream options

Prefer provider official APIs or connectors. Optional future IMAP/SMTP workers should use vetted ImapFlow/Nodemailer releases rather than reimplementing those protocols. [UPSTREAM_REVIEW.md](UPSTREAM_REVIEW.md) records the versions, maintenance evidence, current public advisories, licenses, and platform limits checked on 2026-12-04. No third party package is installed or redistributed here.
