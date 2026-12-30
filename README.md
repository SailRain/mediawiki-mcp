# MediaWiki MCP Workbench

**English (US)** · [简体中文](README.zh-CN.md) · [Release downloads](https://github.com/SailRain/mediawiki-mcp/releases) · [MIT](LICENSE)

Connect a local AI client to one or more MediaWiki sites. Read the original wikitext, review a rendered preview and diff, then save the exact draft you reviewed. The server also supports the Translate extension, file uploads, and administrative work.

**Try it without a login.** Choose anonymous access in the setup wizard and enter `https://www.mediawiki.org`. Ask your client to read the latest revision of `API:Siteinfo` and list its French translation units.

## Install

Install [Node.js](https://nodejs.org/) 22.14 or later. The release archive includes compiled JavaScript for macOS, Windows, and Linux. No separate server process or incoming network port is required.

```sh
npm install -g https://github.com/SailRain/mediawiki-mcp/releases/download/v1.0.0/mediawiki-mcp-workbench-1.0.0.tgz
mediawiki-mcp init
mediawiki-mcp doctor
```

Or [build from source](CONTRIBUTING.md). The command-line interface and tool descriptions use US English. Wiki content can be in any language the site supports.

1. Pick a short local site ID such as `atlas` and enter the wiki URL. Confirm the exact API address **before** entering credentials. If discovery fails, use the full `api.php` address from `Special:Version`.
2. Choose an authentication method below. The wizard verifies the wiki and account and stores credentials in your system credential manager.
3. Pick a local access level. Start with `read`. The `doctor` command checks the connection without saving a page.

| Authentication | What to provide |
| --- | --- |
| OAuth 2.0 | An [owner-only access token](https://www.mediawiki.org/wiki/OAuth/Owner-only_consumers) from your wiki or its central registration site. Paste only the token at the hidden prompt. |
| Bot password | A dedicated `User@BotName` login and [bot password](https://www.mediawiki.org/wiki/Manual:Bot_passwords) where enabled. Keep your regular password out of this tool. |
| Anonymous | A public wiki URL. All write tools stay disabled. |

Each user supplies their own credentials. Grant only the permissions you intend to use. See [configuration](docs/configuration.md) for headless use, environment variables, multiple sites, tags, and namespace restrictions.

## Connect an MCP client

Set the command to `mediawiki-mcp` and pass `serve` as the only argument. The client starts the server over standard input and output. For clients that use `mcpServers`, merge this entry into the existing configuration.

```json
{
  "mcpServers": {
    "mediawiki": { "command": "mediawiki-mcp", "args": ["serve"] }
  }
}
```

Use [Codex TOML](examples/clients.toml), [Claude Desktop or Cursor JSON](examples/clients.json), or [VS Code JSON](examples/vscode.json) as a starting point. If the desktop client cannot find the command, use an absolute executable path. For Windows clients that cannot launch a command shim, [run the compiled CLI with Node](docs/configuration.md#launching-with-node).

Restart the MCP connection after changing the configuration. Call `list_wikis` for the tools available on each site, then `auth_status` to check the account. With multiple sites, supply a site ID on every site-specific call.

## What you can do

The server offers up to **27 tools**, including six operations that can write to a wiki. Local mode, site features, and account permissions determine what is available. The wiki also enforces permissions on individual pages.

| Mode | Available work |
| --- | --- |
| `read` | Search, retrieve revision-pinned source, follow dependencies, check recent changes, inspect history, preview drafts, compare changes, and list available translations. |
| `edit` | Also create and update wikitext pages, edit translation units, mark source revisions, and upload or replace files when a staging directory is configured. |
| `admin` | Also move, protect, patrol, roll back, merge histories, restore, change visibility, delete, shorten local links, inspect archived content, and import a limited XML revision. |

### Review a change

> On the atlas wiki, read the current source of “World atlas”. Prepare a one-sentence clarification in the introduction. Show me the rendered preview and diff. Wait for my approval before saving.

1. `read_page` returns the source and revision ID. For a new page, check `get_page_states` and use revision `0`.
2. `prepare_edit` returns a preview, diff and a single-use review ID. The wiki receives the draft for rendering. No revision is saved.
3. After approval, `commit_edit` rechecks the target and saves the reviewed text. Review IDs expire after ten minutes or when the server exits. If the revision changed, read it again and prepare a fresh draft.
4. Check the returned revision and rendering with `verify_page`. If a write times out, inspect history and logs before deciding what to do next.

A review ID binds the draft. It cannot prove that a person approved the action. Configure your client to require approval for writes. See [security and privacy](SECURITY.md) before connecting a private wiki.

## Guides

- [Configuration and troubleshooting](docs/configuration.md)
- [Translation units and page marking](docs/translation.md)
- [Files and XML imports](docs/transfers.md)
- [Administration and history](docs/administration.md)
- [Contributing and tests](CONTRIBUTING.md) · [Release notes](CHANGELOG.md)

This is an independent open-source project built on the [MediaWiki Action API](https://www.mediawiki.org/wiki/API:Main_page) and the [Model Context Protocol](https://modelcontextprotocol.io/).
