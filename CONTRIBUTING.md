# Contributing

Use Node.js 22.14 or later and npm. Install the locked dependencies and build locally.

```sh
git clone https://github.com/SailRain/mediawiki-mcp.git
cd mediawiki-mcp
npm ci --ignore-scripts
npm test
node dist/cli.js --help
```

The tests compile TypeScript, exercise the transport using synthetic data and run the MCP client against loopback fixtures. They do not need live credentials. To try the compiled server, set your MCP client's command to `node` and its arguments to the absolute path to `dist/cli.js` and `serve`.

- `npm run check:public` runs an optional read-only smoke test against mediawiki.org. It requires network access and sends a small example draft for preview and comparison.
- `npm run format` applies the project's Prettier configuration.
- `npm pack --dry-run` shows the distribution file list. Review the package contents and test installation in a clean directory before releasing.

Write user-facing text in US English. Keep the Chinese README aligned with the main README when changing the user workflow. Use fictional sites and synthetic data in tests. Tests must not need personal credentials, local accounts, or private content.

When adding tools, register capabilities explicitly. Include negative tests for wrong-site requests, missing rights, stale revisions and uncertain outcomes. Keep preparation separate from submission. Document what data leaves the computer and which operations have no atomic precondition.
