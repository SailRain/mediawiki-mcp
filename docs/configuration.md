# Configuration

The interactive wizard writes `~/.config/mediawiki-mcp/config.json` in your home directory. Run `mediawiki-mcp init` again with another site ID to add a wiki. To keep workspaces isolated, use `--config /absolute/path/to/config.json` with `init`, `doctor`, `serve` and `forget`. Restart the client after changes. All configured sites must connect at startup. If one is offline, fix the connection or use a separate config file.

## Authentication

**OAuth.** Open `Special:OAuthConsumerRegistration/propose/oauth2` on the appropriate registration wiki. Wiki farms may register applications centrally. Choose an owner-only consumer, limit it to the intended wiki, and request only the actions you need. Copy the access token into the wizard's hidden prompt. The client sends it as an HTTP Bearer credential. A client ID, client secret, or OAuth 1.0 token pair will not work. Replace revoked or expired credentials by rerunning the wizard.

**Bot password.** Where supported, create a restricted credential at `Special:BotPasswords`. Enter the full bot login including the suffix. The server logs in through the Action API and keeps cookies in memory for that site only. Restart the connection to refresh an expired session.

**Anonymous.** Choose a publicly readable site. The [public example](../examples/public.json) can be used directly from the repository.

```sh
mediawiki-mcp doctor --config examples/public.json
mediawiki-mcp serve --config examples/public.json
```

## Local settings

The configuration contains a `sites` object with 1–25 named entries. Each ID begins with a lowercase ASCII letter and can contain lowercase letters, digits, underscores, and dashes. Up to 48 characters are supported. Use a different ID for each profile.

```json
{
  "sites": {
    "atlas": {
      "apiUrl": "https://wiki.example.org/w/api.php",
      "auth": "oauth",
      "credentialEnv": "MW_MCP_ATLAS",
      "mode": "edit",
      "summarySuffix": "(AI-assisted)",
      "editNamespaces": [0, 2]
    }
  }
}
```

Set `MW_MCP_ATLAS` through your local secret manager or the MCP client's protected environment. Use a unique variable per endpoint. The configuration stores only its name. Do not put a token in command arguments or a repository. See [multiple sites](../examples/multiple.json).

| Field | Meaning |
| --- | --- |
| `apiUrl` | Exact trusted HTTPS Action API URL ending in `/api.php`. Plain HTTP is accepted on loopback only for local testing. Redirects are rejected. |
| `auth` | `anonymous` (default), `oauth` or `bot`. |
| `mode` | `read` (default), `edit` or `admin`. Anonymous mode is read-only. |
| `username`, `wikiId` | Expected actor and wiki. The wizard fills these in automatically. With environment credentials, run `doctor` to find these values and pin them for future sessions. |
| `botLogin` | Required only for `bot`. Use the full bot login here and the actual account name in `username`. |
| `credentialEnv` | Optional environment variable beginning with `MW_MCP_`, followed by uppercase letters, digits or underscores. Without it, authenticated profiles use the system credential store. |
| `tag` | Optional active change tag that the site allows this account to apply manually. Tagging translation marks also requires permission to change tags. |
| `summarySuffix` | Optional text appended to edit summaries and reasons when supported. The resulting text must fit in 500 UTF-8 bytes. |
| `instructions` | Trusted plain text included in the MCP instructions for this site. It guides the model. It does not enforce permissions. |
| `editNamespaces` | Optional list of permitted numeric namespace IDs for direct edit and maintenance targets. Include translation units and files separately where needed. It does not filter reads or control automatic site-side effects. |
| `uploadDir` | Dedicated absolute staging directory. Omitting it disables uploads, replacements and XML imports. |

The CLI uses the macOS Keychain, Windows Credential Manager or Linux Secret Service. On headless systems, use an environment credential if no persistent credential store is available. A stored entry is tied to the profile ID, endpoint, auth type, bot login, account and wiki ID. Changing these values may require a new login. `mediawiki-mcp forget atlas` removes that profile and its local keyring entry after confirmation. It removes the config file if this was its last profile. Revoke access separately on the wiki.

## Launching with Node

A desktop application may inherit a different PATH than your terminal. For a global npm installation, run `npm root -g` to find the module directory. Set the client's command to the absolute path of the Node executable and its arguments to the absolute path of `mediawiki-mcp-workbench/dist/cli.js` under that directory, followed by `serve`. For a source build, use the checkout's `dist/cli.js` instead.

## Troubleshooting

- **No tools appear.** Run `doctor` from the same environment and check the client startup timeout. A configured site must support JSON format version 2, multi-content revisions and the `paraminfo` API.
- **Discovery fails.** Use the exact Action API endpoint shown on `Special:Version`. Check the TLS certificate and any login proxy. The API must respond without interactive redirects.
- **A write tool is missing.** Check the local mode, upload directory, token grants, account rights, site modules and namespace limits. Restart after changing permissions. An advertised tool can still be rejected by individual page protections.
- **A review expired.** Read the page again and request a fresh review. Conservative checks reject line loss, missing template or translation markers, extensive whitespace changes and broad rewrites. Submit intentionally broad changes through the site's own editor.
- **A write may have succeeded.** Check history, logs and the rendered page before acting again. A site may transform submitted text or update translated pages asynchronously.
