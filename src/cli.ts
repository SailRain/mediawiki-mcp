#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { connect } from './api.js';
import { createServer, version } from './server.js';
import {
  configSchema,
  credentialKey,
  siteSchema,
  siteName,
  defaultPath,
  readConfig,
  saveConfig,
  secretFor,
  storeSecret,
  eraseSecret,
  type Config,
} from './config.js';
import { discover } from './discover.js';

const help = [
  'MediaWiki MCP Workbench ' + version,
  '',
  'mediawiki-mcp [serve] [--config PATH]   Start a local stdio MCP server',
  'mediawiki-mcp init [--config PATH]      Add or replace a site interactively',
  'mediawiki-mcp doctor [--config PATH]    Verify site identities and permissions without saving',
  'mediawiki-mcp forget SITE               Remove a site and its local credential',
  'mediawiki-mcp --version                 Print the installed version',
  '',
  'Default config: ~/.config/mediawiki-mcp/config.json',
  'Credentials belong in the system store or a dedicated environment variable.',
].join('\n');

async function init(path: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Run init from an interactive terminal.');
  const { input, password, select, confirm } = await import('@inquirer/prompts');
  const config: Config = existsSync(path) ? await readConfig(path) : { sites: {} };
  const name = await input({
    message: 'Local site ID',
    default: 'wiki',
    validate: (n) =>
      siteName.safeParse(n).success ||
      'Use lowercase letters, digits, underscores or dashes. Start with a letter.',
  });
  const prior = config.sites[name];
  if (!prior && Object.keys(config.sites).length >= 25)
    throw new Error('A configuration supports at most 25 sites.');
  if (
    prior &&
    !(await confirm({
      message: 'Replace all settings for ' + name + '? Other sites will be preserved.',
      default: false,
    }))
  )
    return;
  const apiUrl = await discover(
    await input({ message: 'Wiki or api.php URL', default: prior?.apiUrl, required: true }),
  );
  if (!(await confirm({ message: 'Trust this exact API endpoint? ' + apiUrl, default: false }))) return;
  const auth = await select({
    message: 'Authentication',
    choices: [
      { name: 'OAuth 2.0 access token', value: 'oauth' as const },
      { name: 'Bot password', value: 'bot' as const },
      { name: 'Anonymous (read only)', value: 'anonymous' as const },
    ],
  });
  const botLogin =
    auth === 'bot' ? await input({ message: 'Bot login (User@BotName)', required: true }) : undefined;
  const secret =
    auth !== 'anonymous'
      ? await password({
          message: auth === 'oauth' ? 'Access token (hidden)' : 'Bot password (hidden)',
          validate: (s) => !!s.trim(),
        })
      : undefined;
  const profile = siteSchema.safeParse({ apiUrl, auth, botLogin });
  if (!profile.success) throw new Error('Check the bot login and endpoint.');
  const { info } = await connect(name, profile.data, secret);
  console.log(
    'Site: %s (%s) | Account: %s',
    info.general.sitename,
    info.wikiId,
    info.username ?? 'anonymous',
  );
  const mode =
    auth === 'anonymous'
      ? 'read'
      : await select({
          message: 'Local access limit (also subject to wiki permissions)',
          choices: [
            { name: 'Read only', value: 'read' as const },
            { name: 'Reviewed edits and translations', value: 'edit' as const },
            { name: 'Reviewed edits and administration', value: 'admin' as const },
          ],
        });
  const complete = siteSchema.parse({
    ...profile.data,
    mode,
    username: info.username ?? undefined,
    wikiId: info.wikiId,
  });
  if (
    !(await confirm({ message: 'Save ' + name + ' in ' + path + ' using ' + mode + ' mode?', default: true }))
  )
    return;
  config.sites[name] = complete;
  configSchema.parse(config);
  if (secret) await storeSecret(name, complete, secret);
  await saveConfig(config, path);
  if (
    prior &&
    prior.auth !== 'anonymous' &&
    !prior.credentialEnv &&
    (complete.auth === 'anonymous' || credentialKey(name, prior) !== credentialKey(name, complete))
  ) {
    if (
      await confirm({
        message:
          'Delete the previous credential from the system store? This can affect other configurations with the same site ID and account.',
        default: false,
      })
    )
      await eraseSecret(name, prior);
  }
  console.log('Saved. Run mediawiki-mcp doctor, then connect your client to mediawiki-mcp serve.');
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.version) return console.log(version);
  if (values.help) return console.log(help);
  const [command = 'serve', name] = positionals;
  const path = values.config ? resolve(values.config) : defaultPath();
  if (positionals.length > (command === 'forget' ? 2 : 1))
    throw new Error('Unexpected arguments. Run --help.');
  if (command === 'init') return init(path);
  if (!['serve', 'doctor', 'forget'].includes(command)) throw new Error('Unknown command. Run --help.');
  const config = await readConfig(path);
  if (command === 'forget') {
    if (!name || !Object.hasOwn(config.sites, name))
      throw new Error('Specify the configured site ID to forget.');
    if (!process.stdin.isTTY || !process.stdout.isTTY)
      throw new Error('Run forget in an interactive terminal.');
    const { confirm } = await import('@inquirer/prompts');
    const entry = config.sites[name];
    const last = Object.keys(config.sites).length === 1;
    const keyring = entry.auth !== 'anonymous' && !entry.credentialEnv;
    const warning =
      (keyring
        ? ' The matching local credential will be removed for every configuration that shares it.'
        : '') + (last ? ' This removes the last site and deletes the config file.' : '');
    if (!(await confirm({ message: 'Remove ' + name + ' from ' + path + '?' + warning, default: false })))
      return;
    if (keyring) await eraseSecret(name, entry);
    delete config.sites[name];
    if (last) await unlink(path);
    else await saveConfig(config, path);
    console.log('Removed locally. Revoke credentials separately on the wiki.');
    return;
  }
  const connections = await Promise.all(
    Object.entries(config.sites).map(async ([site, profile]) => {
      try {
        return await connect(site, profile, await secretFor(site, profile));
      } catch (e) {
        throw new Error(site + ': ' + (e instanceof Error ? e.message : 'Connection failed.'));
      }
    }),
  );
  if (command === 'doctor') {
    for (const { site, info, config } of connections)
      console.log(
        JSON.stringify({
          site,
          host: info.host,
          wikiId: info.wikiId,
          mode: config.mode,
          username: info.username,
          version: info.general.generator,
          modules: info.modules,
          rights: info.rights,
        }),
      );
    return;
  }
  await createServer(connections).connect(new StdioServerTransport());
}
main().catch((e) => {
  const message =
    e?.name === 'ExitPromptError'
      ? 'Canceled.'
      : e instanceof Error && !('code' in e) && e.name === 'Error'
        ? e.message
        : 'Command failed. Check the options and local configuration.';
  console.error('mediawiki-mcp: ' + message);
  process.exitCode = 1;
});
