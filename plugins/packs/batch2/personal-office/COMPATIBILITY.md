# Compatibility matrix

| Surface | Support | Verification |
| --- | --- | --- |
| MaoQiu SDK | hostApi 1, standard Skill only | Actual host manifest parser checked. No host JS tools. |
| Node backend | Node 20.19+ | Tested on Linux Node v24.22.1 using real loopback HTTP. |
| Windows / macOS | unverified | Source is portable Node code, but no machine, account, TLS, or provider test was run. |
| Gmail / Outlook / Google Calendar / Graph | requires separately connected official service | OAuth, API scopes, real account reads/drafts/sends are not verified. |
| IMAP / SMTP / CalDAV / CardDAV | future worker boundary | No protocol implementation bundled; upstream choices reviewed separately. |
| Attachments / MaoQiu archive | unavailable in SDK v1 | Requires controlled attachment and file scope services. |
| Host background tasks | not exposed | Existing host automation and Watch & Notify own scheduling and mail triggers. |
