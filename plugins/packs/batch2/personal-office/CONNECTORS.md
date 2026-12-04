# Connecting an account later

This delivery does not install a connector or authenticate an account. Use the owner's normal MaoQiu MCP connection setup, then keep one account service profile per account whenever the provider supports it.

1. Select the provider's official API or a separately reviewed connector. Review its transport, tool list, license, dependency lock, OAuth scopes, and data retention before entering a connection in MaoQiu.
2. The user completes the official OAuth login in their own browser. Do not copy a password or access/refresh token into this package, a model prompt, or `accounts.example.json`.
3. Use query scopes for the initial test account. Discover actual tools through MaoQiu's normal “test and discover” flow. Select the smallest useful set and keep sends, deletes, invitations, and mutations disabled initially.
4. Fill the review worksheet with the real host connection ID, account alias, and allowed operations. This worksheet is documentation for review; the current SDK does not read it as configuration or grant permissions.
5. Test one narrow account read and a draft with nonprivate test content. Record the provider receipt and redact tokens and private content from evidence. Actual sends require an explicitly authorized test recipient and content.
6. Revoke the provider grant and disable the host connection to verify permissions are withdrawn before enabling a real account. No such real account test was performed during this delivery.

Official references for a later deployment:

- Gmail API scope reference: https://developers.google.com/workspace/gmail/api/auth/scopes
- Google Calendar API authorization: https://developers.google.com/workspace/calendar/api/auth
- Microsoft Graph permissions reference: https://learn.microsoft.com/en-us/graph/permissions-reference
- Microsoft Graph authentication overview: https://learn.microsoft.com/en-us/graph/auth/

These are documentation references, not a claim that a particular hosted MCP endpoint exists. Check the current provider documentation while configuring the chosen service. For external notes and task/contact services, select the actual provider first; no catch-all connector with access to every account is created.
