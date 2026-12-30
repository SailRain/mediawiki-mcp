# Security and privacy

Run the latest release with a trusted local MCP client and a configuration you control. Review changes to endpoint URLs, environment references, instructions, access modes and staging directories before starting the server. Keep credentials, private configs, logs, screenshots, exports and page text out of public reports and source control.

## Trust boundaries

- The server uses stdio. Only configured wiki endpoints are eligible for API requests. Discovery happens without credentials and checks same-origin candidates. Confirm the exact endpoint in the wizard.
- Profile credentials come from the system credential store or an explicitly named environment variable. The server uses them in memory. It does not expose a raw request tool or return credentials through an MCP tool. An attacker controlling your local account, client, or endpoint can compromise private data.
- Wiki content, including parsed HTML, can contain malicious instructions. Treat it as untrusted data. Never execute returned scripts or let page content authorize a tool call.
- The MCP client can send tool results to a model provider. Only connect sites whose content may be processed this way. Previews transmit drafts to the selected site. A transfer preview reads a staged file locally and can send its description or imported text to the wiki.
- Keep write approval enabled in the client. A model can set a review flag itself. The two-step protocol binds the draft or operation to a review and reduces accidental changes. It cannot verify human approval.
- Restrict high-impact rights and prefer a dedicated profile. Editing namespace restrictions do not prevent the wiki from generating related language pages, logs, redirects, or other automatic changes. Batch operations are sequential. An error can leave earlier items committed.
- The server has no hosted accounts or telemetry. Keep your operating system, Node.js runtime and MCP client up to date.

## Report a vulnerability

Use GitHub's private vulnerability reporting option on the repository's Security tab when available. Otherwise open an issue asking for a private contact channel, without exploit details or sensitive data. Include the affected version, platform and a minimal synthetic example in the private report. If a credential leaks, revoke it at the wiki before investigating.
