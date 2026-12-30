import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('stdio end to end: multi-wiki isolation, tool discovery, review, write, verification and replay prevention', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wiki-stdio-'));
  const path = join(dir, 'config.json');
  let rev = 7,
    text = 'Atlas',
    writes = 0;
  const errors = [];
  const token = 'fictional-test-key';
  const mock = createServer(async (req, res) => {
    try {
      const read = req.url === '/reference/api.php';
      assert.equal(req.headers.authorization, read ? undefined : 'Bearer ' + token);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const args = Object.fromEntries(new URLSearchParams(raw));
      const { action, meta } = args;
      const json = (v) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(v));
      };
      if (meta === 'siteinfo|userinfo') {
        const wikiid = read ? 'reference' : 'local';
        return json({
          query: {
            general: { sitename: 'Atlas', generator: 'MediaWiki 1.44', wikiid },
            namespaces: {
              0: { id: 0, name: '' },
              6: { id: 6, name: 'File' },
              1234: { id: 1234, name: 'Translations', canonical: 'Translations' },
            },
            userinfo: read
              ? { id: 0, anon: true, rights: ['read'] }
              : {
                  id: 10,
                  name: 'Editor',
                  rights: [
                    'read',
                    'edit',
                    'createpage',
                    'delete',
                    'upload',
                    'importupload',
                    'deletedhistory',
                    'translate',
                    'pagetranslation',
                  ],
                },
          },
        });
      }
      if (action === 'paraminfo')
        return json({ paraminfo: { modules: args.modules.split('|').map((path) => ({ path })) } });
      if (meta === 'tokens') return json({ query: { tokens: { csrftoken: 'fixture-csrf' } } });
      if (action === 'query')
        return json({
          query: {
            pages: [
              {
                ns: 0,
                title: 'Atlas',
                pageid: 88,
                lastrevid: rev,
                contentmodel: 'wikitext',
                revisions: [
                  {
                    revid: rev,
                    parentid: rev - 1,
                    timestamp: '2025-02-01T00:00:00Z',
                    tags: [],
                    slots: { main: { contentmodel: 'wikitext', content: text } },
                  },
                ],
              },
            ],
          },
        });
      if (action === 'compare')
        return json({
          compare: { fromrevid: rev, fromtitle: 'Atlas', fromid: 88, body: '<ins> index</ins>' },
        });
      if (action === 'parse')
        return json({
          parse: { title: 'Atlas', pageid: 88, revid: rev, text: '<p>' + (args.text ?? text) + '</p>' },
        });
      assert.equal(read, false);
      assert.equal(action, 'edit');
      assert.equal(args.title, 'Atlas');
      assert.equal(args.token, 'fixture-csrf');
      assert.equal(args.assertuser, 'Editor');
      assert.equal(args.summary, 'Add index (assisted)');
      assert.equal(args.baserevid, '7');
      assert.equal(args.nocreate, '1');
      text = args.text;
      rev++;
      writes++;
      return json({ edit: { result: 'Success', title: 'Atlas', pageid: 88, newrevid: rev } });
    } catch (e) {
      errors.push(e);
      res.statusCode = 500;
      res.end();
    }
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const url = 'http://127.0.0.1:' + mock.address().port;
  const sites = {
    reference: { apiUrl: url + '/reference/api.php' },
    local: {
      apiUrl: url + '/local/api.php',
      auth: 'oauth',
      credentialEnv: 'MW_MCP_TEST',
      mode: 'admin',
      username: 'Editor',
      summarySuffix: '(assisted)',
      uploadDir: dir,
    },
  };
  await writeFile(path, JSON.stringify({ sites }));
  const client = new Client({ name: 'test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    mock.close();
    await rm(dir, { recursive: true, force: true });
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['dist/cli.js', 'serve', '--config', path],
      env: { MW_MCP_TEST: token },
    }),
  );
  const { tools } = await client.listTools();
  assert.equal(tools.length, 27);
  const writesList = tools.filter((t) => t.annotations?.readOnlyHint === false);
  assert.equal(writesList.length, 6);
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const response = await call('list_wikis');
  assert.ok(!JSON.stringify(response).includes(token));
  assert.ok(!response.structuredContent.sites[0].tools.includes('commit_edit'));
  assert.equal((await call('auth_status')).isError, true);
  assert.equal(
    (await call('read_page', { site: 'local', title: 'Atlas', maxChars: 2 })).structuredContent.nextOffset,
    2,
  );
  const draft = {
    title: 'Atlas',
    text: 'Atlas index',
    summary: 'Add index',
    kind: 'edit',
    baseRevisionId: rev,
  };
  assert.equal((await call('prepare_edit', { ...draft, site: 'reference' })).isError, true);
  const prepared = await call('prepare_edit', { ...draft, site: 'local' });
  assert.ok(prepared.structuredContent?.diffHtml, JSON.stringify(prepared));
  assert.equal(writes, 0);
  const approve = { reviewId: prepared.structuredContent.reviewId, reviewed: true, site: 'local' };
  assert.equal((await call('commit_edit', { ...approve, site: 'reference' })).isError, true);
  const result = await call('commit_edit', approve);
  assert.deepEqual(errors, []);
  assert.equal(result.structuredContent?.verified, true, JSON.stringify(result));
  assert.equal(result.structuredContent.revisionId, 8);
  assert.equal((await call('commit_edit', approve)).isError, true);
  assert.equal(writes, 1);
});
