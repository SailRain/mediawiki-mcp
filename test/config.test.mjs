import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialKey, endpoint, readConfig, saveConfig, secretFor, siteSchema } from '../dist/config.js';
import { discover } from '../dist/discover.js';

const apiUrl = 'https://library.example.org/library/api.php';
test('discovery accepts only the same origin and never transmits credentials', async () => {
  const calls = [];
  const api = await discover('https://library.example.org', async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, undefined);
    assert.equal(new URL(url).host, 'library.example.org');
    calls.push(String(url));
    if (calls.length === 1)
      return new Response(
        '<link rel="EditURI" href="https://other.example.org/w/api.php?action=rsd"><link rel="EditURI" href="/library/api.php?action=rsd">',
      );
    return Response.json({ error: { code: 'readapidenied' } });
  });
  assert.equal(api, apiUrl);
  assert.equal(calls.length, 2);
  assert.equal(
    await discover(apiUrl, async () => {
      assert.fail('No request needed');
    }),
    apiUrl,
  );
});
test('unsafe addresses, invalid authentication and inline secrets are rejected', () => {
  for (const address of [
    'http://example.org/api.php',
    'file:///api.php',
    apiUrl + '?a=1',
    apiUrl + '#x',
    'https://user@host/api.php',
    'https://example.org/index.php',
  ])
    assert.throws(() => endpoint(address));
  assert.equal(endpoint('http://127.0.0.1:8080/api.php'), 'http://127.0.0.1:8080/api.php');
  for (const options of [
    { mode: 'admin' },
    { auth: 'bot' },
    { token: 'example' },
    { auth: 'oauth', credentialEnv: 'PATH' },
  ])
    assert.equal(siteSchema.safeParse({ apiUrl, ...options }).success, false);
});
test('system credentials are scoped by site ID, endpoint, account, and wiki', () => {
  const config = { auth: 'oauth', apiUrl, username: 'Editor', wikiId: 'library' };
  const key = credentialKey('docs', config);
  for (const change of [
    { username: 'Other' },
    { wikiId: 'other' },
    { apiUrl: 'https://other.example.org/api.php' },
  ]) {
    assert.notEqual(key, credentialKey('docs', { ...config, ...change }));
  }
  assert.notEqual(key, credentialKey('archive', config));
});
test('config round trip and environment lookup keep secrets out of files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wiki-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const profile = siteSchema.parse({ apiUrl, auth: 'oauth', credentialEnv: 'MW_MCP_EXAMPLE_TEST' });
  await saveConfig({ sites: { example: profile } }, path);
  const { sites } = await readConfig(path);
  assert.equal(sites.example.mode, 'read');
  process.env.MW_MCP_EXAMPLE_TEST = 'dummy-value';
  try {
    assert.equal(await secretFor('example', sites.example), 'dummy-value');
    assert.ok(!(await readFile(path, 'utf8')).includes('dummy-value'));
  } finally {
    delete process.env.MW_MCP_EXAMPLE_TEST;
  }
  await writeFile(path, '{"sites":{"constructor":{"apiUrl":"https://wiki.example.org/api.php"}}}');
  await assert.rejects(readConfig(path), /Invalid configuration/);
});
