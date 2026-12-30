import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { registerMaintenance } from '../dist/maintenance.js';

const standard = { title: 'A', baseRevisionId: 10, reason: 'Requested' };
const deletion = { action: 'delete', ...standard };
const approved = ({ reviewId, confirmation }) => ({ reviewId, confirmation, reviewed: true });
const entry = (title, pageid, lastrevid) => ({
  title,
  pageid,
  lastrevid,
  ns: 0,
  protection: [],
  contentmodel: 'wikitext',
});
function harness() {
  const pages = { A: entry('A', 1, 10), B: entry('B', 2, 20), C: entry('C', 3, 30) };
  const calls = [],
    tools = {};
  const rights = [
    'delete',
    'undelete',
    'protect',
    'move',
    'patrol',
    'rollback',
    'mergehistory',
    'deleterevision',
    'deletelogentry',
    'urlshortener-create-url',
  ];
  const modules = [
    'delete',
    'undelete',
    'protect',
    'move',
    'patrol',
    'rollback',
    'mergehistory',
    'revisiondelete',
    'shortenurl',
  ];
  rights.push('applychangetags');
  const wiki = {
    config: { apiUrl: 'https://docs.example.org/w/api.php', tag: 'reviewed', mode: 'admin' },
    info: {
      general: { articlepath: '/wiki/$1' },
      namespaces: { 0: { id: 0, name: '' }, 6: { id: 6, name: 'File' }, 12: { id: 12, name: 'Help' } },
    },
    attributed: (note) => (wiki.config.summarySuffix ? note + ' ' + wiki.config.summarySuffix : note),
    auth: async () => ({
      username: 'Editor',
      wikiId: 'example',
      authenticated: true,
      host: 'docs.example.org',
      rights,
      modules,
    }),
    request: async (q) => {
      const p = pages[q.titles] ?? { title: q.titles, missing: true, ns: 0, protection: [] };
      if (q.action === 'parse') {
        const t = Object.values(pages).find((r) => r.lastrevid === q.oldid) ?? pages.A;
        return { parse: { title: t.title, pageid: t.pageid, revid: q.oldid, text: '<p>Preview</p>' } };
      }
      if (q.action === 'compare')
        return {
          compare: {
            fromid: 1,
            toid: 1,
            fromtitle: 'A',
            totitle: 'A',
            fromrevid: q.fromrev,
            torevid: q.torev,
            body: 'diff',
          },
        };
      if (q.list === 'recentchanges')
        return {
          query: {
            recentchanges: [
              { title: 'A', pageid: 1, revid: 10, rcid: 5, patrolled: wiki.patrolled ?? false },
            ],
          },
        };
      return { query: { pages: [structuredClone(p)] } };
    },
    post: async (f, tokenType) => {
      assert.equal(
        tokenType,
        ['rollback', 'patrol'].includes(f.action) ? f.action : f.action === 'shortenurl' ? 'none' : 'csrf',
      );
      calls.push(f);
      if (wiki.perform) return { [f.action]: await wiki.perform(f) };
      assert.equal(f.action, 'delete');
      delete pages[f.title];
      return { delete: { title: f.title, logid: 1, echo: 'discard me' } };
    },
  };
  registerMaintenance((key, _, schema, run, writes = false) => {
    assert.equal(writes, key.startsWith('commit_'));
    const s = z.strictObject(schema);
    assert.doesNotThrow(() => z.toJSONSchema(s));
    tools[key] = async (args, site = 'docs') => run(wiki, s.parse(args), site);
  });
  const prep = (operation, site) => tools.prepare_maintenance({ operation }, site);
  const commit = (ticket) => tools.commit_maintenance(approved(ticket));
  return { tools, wiki, pages, calls, rights, modules, prep, commit };
}

test('maintenance tickets are isolated, exact, single use, and bind authoritative metadata', async () => {
  const { calls, prep, commit } = harness();
  const first = await prep(deletion);
  assert.ok(first.changes[0].rendered.html);
  await assert.rejects(harness().commit(first), /expired/);
  await assert.rejects(commit({ ...first, confirmation: 'delete' }), /mismatch/);
  await assert.rejects(commit(first), /expired/);
  assert.equal(calls.length, 0);
  const second = await prep(deletion);
  second.changes[0].fields.title = 'B';
  const receipt = await commit(second);
  assert.equal(receipt.completed[0].attribution.tag, 'reviewed');
  assert.deepEqual(receipt.completed[0].receipt, { title: 'A', logid: 1 });
  assert.deepEqual(calls, [
    { action: 'delete', title: 'A', reason: 'Requested', tags: 'reviewed', watchlist: 'nochange' },
  ]);
  await assert.rejects(commit(second), /expired/);
});

test('site, rights, script pages and stale revisions are rejected', async () => {
  const { rights, pages, prep, commit, calls } = harness();
  await assert.rejects(commit(await prep(deletion, 'other')), /mismatch/);
  await assert.rejects(prep({ ...deletion, title: 'User:U/x.js' }), /script/);
  const ticket = await prep(deletion);
  pages.A.lastrevid++;
  await assert.rejects(commit(ticket), /revision/);
  rights.splice(0, rights.length);
  await assert.rejects(prep(deletion), /Missing right/);
  assert.equal(calls.length, 0);
});

test('batch delete prechecks all pages and stops after the first uncertain write', async () => {
  const { pages, tools, wiki, calls } = harness();
  const batch = {
    pages: [
      { title: 'A', baseRevisionId: 10 },
      { title: 'B', baseRevisionId: 20 },
      { title: 'C', baseRevisionId: 30 },
    ],
    reason: 'cleanup',
  };
  await assert.rejects(
    tools.prepare_batch_delete({ ...batch, pages: [batch.pages[0], batch.pages[0]] }),
    /Duplicate/,
  );
  await assert.rejects(tools.prepare_batch_delete({ ...batch, pages: [{ title: '*', baseRevisionId: 1 }] }));
  const first = await tools.prepare_batch_delete(batch);
  pages.C.lastrevid++;
  await assert.rejects(tools.commit_batch_delete(approved(first)), /revision/);
  assert.equal(calls.length, 0);
  pages.C.lastrevid--;
  const next = await tools.prepare_batch_delete(batch);
  wiki.perform = (f) => {
    if (f.title === 'A') delete pages.A;
    return { title: f.title };
  };
  await assert.rejects(tools.commit_batch_delete(approved(next)), /item 2 of 3.+uncertain/);
  assert.deepEqual(
    calls.map((c) => c.title),
    ['A', 'B'],
  );
});

test('moves reject existing destinations and accept verified null revisions', async () => {
  const { wiki, pages, prep, commit } = harness();
  const move = { ...standard, action: 'move', to: 'New' };
  await assert.rejects(prep({ ...move, to: 'B' }), /revision/);
  wiki.perform = (f) => {
    assert.equal(f.to, 'New');
    pages.New = {
      ...entry('New', 1, 11),
      revisions: [
        { revid: 11, parentid: 10, sha1: 'a' },
        { revid: 10, sha1: 'a' },
      ],
    };
    pages.A = { ...entry('A', 4, 12), redirect: true };
    return { from: f.from, to: f.to, redirectcreated: true };
  };
  assert.ok((await commit(await prep(move))).verified);
});

test('protection changes require explicit preservation or removal of existing rules', async () => {
  const { wiki, pages, prep, commit } = harness();
  const rule = { type: 'move', level: 'sysop', expiry: 'infinite' };
  pages.A.protection = [rule];
  const op = { ...standard, action: 'protect', protections: [{ ...rule, type: 'edit' }] };
  await assert.rejects(prep(op), /Include every/);
  op.protections.push({ ...rule, level: 'all' });
  wiki.perform = (f) => {
    assert.equal(f.protections, 'edit=sysop|move=all');
    pages.A.protection = [{ ...op.protections[0], expiry: 'infinity' }];
    return { title: 'A', protections: [] };
  };
  await commit(await prep(op));
});

test('patrol and rollback pin both ends of a diff', async () => {
  const { wiki, pages, prep, commit } = harness();
  pages.A.revisions = [
    { revid: 10, parentid: 9, user: 'U' },
    { revid: 9, sha1: 'x', user: 'V' },
  ];
  wiki.perform = (f) => {
    if (f.action === 'patrol') {
      wiki.patrolled = true;
      return { title: 'A', rcid: 5 };
    }
    pages.A.lastrevid = 11;
    pages.A.revisions.unshift({ revid: 11, sha1: 'x' });
    return { title: 'A', pageid: 1, revid: 11, old_revid: 10, last_revid: 9 };
  };
  const patrol = await prep({ action: 'patrol', title: 'A', baseRevisionId: 10 });
  assert.equal(patrol.changes[0].diffHtml, 'diff');
  await commit(patrol);
  const rollback = await prep({ ...standard, action: 'rollback', user: 'U' });
  assert.equal(rollback.changes[0].rendered.revisionId, 9);
  await commit(rollback);
});

test('revision visibility is verified after the write and suppression is excluded', async () => {
  const { wiki, pages, prep, commit } = harness();
  pages.A.revisions = [{ revid: 7 }];
  const op = { ...standard, action: 'revisiondelete', type: 'revision', ids: ['7'], hide: ['comment'] };
  await assert.rejects(prep({ ...op, hide: ['suppressed'] }));
  await assert.rejects(prep({ ...op, show: ['comment'] }), /disjoint/);
  wiki.perform = () => {
    pages.A.revisions[0].commenthidden = true;
    return { status: 'Success', items: [{ id: '7', status: 'Success' }] };
  };
  await commit(await prep(op));
});

test('undelete and merge handle only verified revisions', async () => {
  const { wiki, pages, prep, commit } = harness();
  const ts = '2025-01-01T00:00:00Z';
  pages.A.deletedrevisions = [{ timestamp: ts, revid: 3 }];
  wiki.perform = () => {
    pages.A.deletedrevisions = [];
    return { title: 'A', revisions: 1 };
  };
  await commit(await prep({ ...standard, action: 'undelete', timestamps: [ts] }));
  pages.A.revisions = [{ timestamp: ts, revid: 10 }];
  pages.B.revisions = [{ timestamp: '2025-01-02T00:00:00Z', revid: 20 }];
  wiki.perform = (f) => {
    assert.equal(f.timestamp, ts);
    pages.B.revisions.unshift(...pages.A.revisions);
    delete pages.A;
    return { from: 'A', to: 'B' };
  };
  await commit(await prep({ ...standard, action: 'mergehistory', to: 'B', destinationRevisionId: 20 }));
});

test('short URL requires a local article and flags unavailable attribution', async () => {
  const { wiki, prep, commit } = harness();
  for (const url of [
    'https://other.example/wiki/A',
    'https://docs.example.org/wiki/A?x=2',
    'https://docs.example.org/wiki/Special:Foo',
  ])
    await assert.rejects(prep({ action: 'shortenurl', url }), /article/);
  wiki.perform = () => ({ shorturl: 'https://example.org/a' });
  const result = await commit(await prep({ action: 'shortenurl', url: 'https://docs.example.org/wiki/A' }));
  assert.match(result.completed[0].warning, /attribution/);
});

test('file deletion selects the exact archived version and verifies its removal', async () => {
  const { wiki, pages, prep, commit } = harness();
  const title = 'File:A B.jpg';
  const oldimage = '20250101122334!A_B.jpg';
  pages[title] = {
    ...entry(title, 6, 40),
    ns: 6,
    imageinfo: [{ sha1: 'abc' }, { archivename: oldimage, sha1: 'def' }],
  };
  const op = { ...deletion, title, oldimage, baseRevisionId: 40 };
  await assert.rejects(prep({ ...op, oldimage: '20250101122334!Other.jpg' }), /not found/);
  wiki.perform = (f) => {
    assert.equal(f.title, title);
    assert.equal(f.oldimage, oldimage);
    pages[title].imageinfo.pop();
    return { title };
  };
  const ticket = await prep(op);
  assert.equal(ticket.changes[0].after.removeVersion, oldimage);
  await commit(ticket);
});

test('expired reviews cannot trigger any maintenance request', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { prep, commit, calls } = harness();
  const ticket = await prep(deletion);
  t.mock.timers.tick(600000);
  await assert.rejects(commit(ticket), /expired/);
  assert.equal(calls.length, 0);
});

test('endpoint, identity, action availability and mode are checked again at commit', async () => {
  const { prep, commit, calls, wiki, modules } = harness();
  const first = await prep(deletion);
  const auth = wiki.auth;
  wiki.auth = async () => ({ ...(await auth()), username: 'Other' });
  await assert.rejects(commit(first), /Account/);
  wiki.auth = auth;
  const second = await prep(deletion);
  wiki.config.apiUrl = 'https://alternate.example.com/w/api.php';
  await assert.rejects(commit(second), /endpoint/);
  const third = await prep(deletion);
  modules.splice(modules.indexOf('delete'), 1);
  await assert.rejects(commit(third), /Unavailable action/);
  wiki.config.mode = 'read';
  await assert.rejects(prep(deletion), /administration/);
  assert.equal(calls.length, 0);
});

test('summary-only sites can review the final reason without using a change tag', async () => {
  const { prep, commit, calls, wiki } = harness();
  delete wiki.config.tag;
  wiki.config.summarySuffix = '(assisted)';
  const review = await prep(deletion);
  assert.equal(review.changes[0].fields.reason, 'Requested (assisted)');
  assert.ok(!('tags' in review.changes[0].fields));
  const result = await commit(review);
  assert.equal(result.completed[0].attribution.suffix, '(assisted)');
  assert.equal(calls[0].reason, review.changes[0].fields.reason);
});

test('article URLs resolve through the configured site path', async () => {
  const { prep, wiki } = harness();
  wiki.info.general.articlepath = '/index.php?title=$1';
  const op = { action: 'shortenurl', url: 'https://docs.example.org/index.php?title=A' };
  assert.equal((await prep(op)).changes[0].before.article.title, 'A');
  await assert.rejects(prep({ ...op, url: op.url + '&action=edit' }), /article/);
  await assert.rejects(prep({ ...op, url: 'https://docs.example.org/wiki/A' }), /article/);
});

test('file moves enforce local file and redirect rights', async () => {
  const { pages, prep, rights } = harness();
  const title = 'File:Example.jpg';
  pages[title] = { ...entry(title, 11, 40), ns: 6 };
  pages['File:New.jpg'] = { title: 'File:New.jpg', ns: 6, missing: true };
  const op = { action: 'move', title, to: 'File:New.jpg', baseRevisionId: 40, reason: 'Relocate' };
  await assert.rejects(prep(op), /movefile/);
  rights.push('movefile');
  await assert.rejects(prep(op), /suppressredirect/);
  rights.push('suppressredirect');
  assert.equal((await prep(op)).changes[0].fields.noredirect, '1');
});

test('explicit tag rights are required and a mismatched receipt ends the action', async () => {
  const { wiki, prep, commit, calls, rights } = harness();
  rights.splice(rights.indexOf('applychangetags'), 1);
  await assert.rejects(prep(deletion), /applychangetags/);
  rights.push('applychangetags');
  wiki.perform = () => ({ title: 'B' });
  await assert.rejects(commit(await prep(deletion)), /uncertain/);
  assert.equal(calls.length, 1);
});

test('namespace policy and canonical module namespaces apply to both move endpoints', async () => {
  const { wiki, pages, prep, commit, calls } = harness();
  const move = { ...standard, action: 'move', to: 'Help:Article' };
  const ticket = await prep(deletion);
  wiki.config.editNamespaces = [12];
  await assert.rejects(commit(ticket), /editNamespaces/);
  wiki.config.editNamespaces = [0];
  pages[move.to] = { title: move.to, missing: true, ns: 12 };
  await assert.rejects(prep(move), /editNamespaces/);
  wiki.config.editNamespaces = [0, 800];
  wiki.info.namespaces[800] = { id: 800, canonical: 'Module', name: 'Modul' };
  pages['Modul:Test'] = { title: 'Modul:Test', missing: true, ns: 800 };
  await assert.rejects(prep({ ...move, to: 'Modul:Test' }), /System/);
  assert.equal(calls.length, 0);
});
