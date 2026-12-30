import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { registerHistory } from '../dist/history.js';

function fixture(handler, rights = []) {
  const calls = [];
  const w = {
    site: 'sample',
    config: { mode: 'admin' },
    auth: async () => ({
      host: 'docs.example.org',
      wikiId: 'examplewiki',
      username: 'Editor',
      authenticated: true,
      rights: [...rights, 'read'],
    }),
    request: async (params) => {
      calls.push(params);
      assert.equal(params.action, 'query');
      return handler(params);
    },
  };
  const api = { calls, w };
  registerHistory((name, _, schema, run, writes = false) => {
    assert.equal(writes, false);
    assert.doesNotThrow(() => z.toJSONSchema(z.strictObject(schema)));
    api[name] = async (args) => run(w, z.strictObject(schema).parse(args));
  });
  return api;
}
const base = { title: 'Example', pageid: 21, lastrevid: 34, ns: 0, protection: [] };
const stamp = '2026-01-01T00:00:00Z';
test('batch lookup checks project, exact distinct pages and effective high-volume rights', async () => {
  const f = fixture(() => ({ query: { pages: [{ title: 'New page', missing: true, ns: 0 }, base] } }));
  assert.deepEqual(
    (await f.get_page_states({ titles: ['Example', 'New_page'] })).pages.map((p) => p.revisionId),
    [34, 0],
  );
  await assert.rejects(f.get_page_states({ titles: ['Example', 'Other'] }));
  await assert.rejects(f.get_page_states({ titles: ['A_B', 'A B'] }), /Duplicate/);
  await assert.rejects(f.get_page_states({ titles: ['A|B'] }));
  await assert.rejects(
    f.get_page_states({ titles: Array.from({ length: 51 }, (_, i) => 'A' + i) }),
    /apihighlimits/,
  );
  f.w.auth = async () => ({ authenticated: false, rights: ['read'] });
  await assert.rejects(f.get_deleted_history({ title: 'Example' }), /deletedhistory/);
  assert.equal(f.calls.length, 2);
});
test('recent changes checks patrol, large queries, continuation and redaction', async () => {
  const f = fixture(
    (p) => ({
      query: {
        recentchanges: [
          { title: 'Example', commenthidden: true, comment: 'private', userhidden: true, user: 'other' },
        ],
      },
      ...(!p.rccontinue ? { continue: { rccontinue: 'next', continue: '-||' } } : {}),
    }),
    ['apihighlimits', 'patrol'],
  );
  const args = { title: 'Example', limit: 500, unpatrolledOnly: true };
  const first = await f.list_recent_changes(args);
  assert.equal(first.changes[0].comment, undefined);
  assert.equal(first.changes[0].user, undefined);
  assert.equal(f.calls[0].rcshow, '!patrolled');
  await assert.rejects(f.list_recent_changes({ ...args, title: 'B', cursor: first.nextCursor }), /cursor/);
  assert.equal((await f.list_recent_changes({ ...args, cursor: first.nextCursor })).nextCursor, null);
  assert.equal(f.calls[1].rccontinue, 'next');
  await assert.rejects(fixture(() => {}).list_recent_changes({ unpatrolledOnly: true }), /Patrol/);
});
test('archive metadata never reveals text, exact pinned content is checked', async () => {
  const rev = { timestamp: stamp, revid: 45, slots: { main: { content: 'text', contentmodel: 'wikitext' } } };
  const f = fixture(
    () => ({ query: { pages: [{ ...base, deletedrevisions: [rev] }] } }),
    ['deletedhistory', 'deletedtext'],
  );
  const a = { title: 'Example', readRevision: { timestamp: stamp, revisionId: 45 } };
  const result = await f.get_deleted_history({ title: 'Example' });
  assert.ok(!JSON.stringify(result).includes('wikitext'));
  assert.equal((await f.get_deleted_history(a)).source, 'text');
  assert.equal(f.calls[1].drvstart, stamp);
  assert.equal(f.calls[1].drvend, stamp);
  assert.equal(f.calls[1].drvlimit, 1);
  await assert.rejects(
    f.get_deleted_history({ ...a, readRevision: { timestamp: stamp, revisionId: 44 } }),
    /matching/,
  );
  rev.suppressed = true;
  await assert.rejects(f.get_deleted_history(a), /matching/);
  await assert.rejects(fixture(() => {}).get_deleted_history(a), /deletedtext/);
});
test('normal history and logs check identity before returning results', async () => {
  const f = fixture((p) =>
    p.list
      ? { query: { logevents: [{ title: 'B', type: 'delete' }] } }
      : { query: { pages: [{ ...base, revisions: [{ revid: 34 }] }] } },
  );
  assert.equal((await f.get_page_history({ title: 'Example' })).revisionId, 34);
  await assert.rejects(f.get_page_history({ title: 'B' }));
  await assert.rejects(f.get_page_logs({ title: 'Example' }));
});
test('file archive query is limited to the exact approved local File title', async () => {
  const title = 'File:A B.jpg';
  const f = fixture(
    (p) =>
      p.list
        ? { query: { filearchive: [{ title, id: 1 }] } }
        : { query: { pages: [{ ...base, title, ns: 6, imageinfo: [{ sha1: 'abc' }] }] } },
    ['deletedhistory'],
  );
  assert.equal((await f.get_file_history({ title })).versions[0].sha1, 'abc');
  assert.equal((await f.get_file_history({ title, deleted: true })).versions[0].id, 1);
  assert.equal(f.calls[2].fafrom, 'A_B.jpg');
  assert.equal(f.calls[2].fato, 'A_B.jpg');
});

test('a continuation cannot switch sites or inject query keys, even for public reads', async () => {
  const f = fixture((p) => ({
    query: { recentchanges: [{ title: 'Example', comment: 'Hello' }] },
    continue: { rccontinue: 'next', continue: '-||' },
  }));
  f.w.auth = async () => ({ authenticated: false, rights: ['read'] });
  const args = { title: 'Example' };
  const { nextCursor } = await f.list_recent_changes(args);
  f.w.site = 'another';
  await assert.rejects(f.list_recent_changes({ ...args, cursor: nextCursor }), /cursor/);
  const forged = Buffer.from(JSON.stringify({ action: 'edit', rccontinue: 'next' })).toString('base64url');
  await assert.rejects(f.list_recent_changes({ ...args, cursor: forged }), /cursor/);
  assert.equal(f.calls.length, 1);
});

test('archived files and deleted text require admin mode even with an elevated account', async () => {
  const f = fixture(() => {}, ['deletedhistory', 'deletedtext']);
  f.w.config.mode = 'edit';
  await assert.rejects(f.get_deleted_history({ title: 'Example' }), /admin/);
  await assert.rejects(f.get_file_history({ title: 'File:Example.jpg', deleted: true }), /admin/);
  assert.equal(f.calls.length, 0);
});

test('an empty normalized title cannot become an unfiltered recent change query', async () => {
  const f = fixture(() => {});
  await assert.rejects(f.list_recent_changes({ title: '___' }), /non-empty/);
  assert.equal(f.calls.length, 0);
});
