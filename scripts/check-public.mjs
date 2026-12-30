// Opt-in read-only smoke test for the public example configuration.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const client = new Client({ name: 'smoke-test', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/cli.js', 'serve', '--config', 'examples/public.json'],
});
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.length && tools.every((t) => t.annotations?.readOnlyHint));
  console.log('Anonymous tools:', tools.length);
  async function call(name, args = {}) {
    const response = await client.callTool({ name, arguments: args });
    if (response.isError) throw new Error(response.content[0].text.slice(0, 180));
    console.log('PASS', name);
    return response.structuredContent;
  }
  const { sites } = await call('list_wikis');
  assert.equal(sites[0].mode, 'read');
  assert.equal((await call('auth_status')).authenticated, false);
  const title = 'API:Siteinfo';
  const state = await call('get_page_states', { titles: [title] });
  const { revisionId } = state.pages[0];
  const page = await call('read_page', { title, revisionId, maxChars: 500 });
  assert.equal(page.revisionId, revisionId);
  await call('search_pages', { query: 'MediaWiki', limit: 2 });
  await call('get_page_history', { title, limit: 2 });
  await call('get_dependencies', { title, kind: 'links', limit: 2 });
  await call('preview_edit', { title: 'Example', text: "''Example''" });
  await call('compare_edit', { title, baseRevisionId: revisionId, text: 'Illustrative draft.' });
  if (tools.some((t) => t.name === 'get_translations'))
    await call('get_translations', { title, language: 'fr', limit: 2 });
} finally {
  await client.close();
}
