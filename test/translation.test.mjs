import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { registerTranslation } from '../dist/translation.js';

const defaults = { title: 'Manual', baseRevisionId: 55 };
function example({ tag, first = false } = {}) {
  const registered = new Map();
  registerTranslation((name, description, shape, fn, write = false) =>
    registered.set(name, { schema: z.strictObject(shape), fn, write }),
  );
  const config = { mode: 'edit', apiUrl: 'https://example.org/api.php', tag };
  const info = {
    username: 'ExampleEditor',
    authenticated: true,
    wikiId: 'docs',
    translationNamespace: 720,
    namespaces: { 0: { name: '' }, 720: { name: 'Traductions', canonical: 'Translations' } },
    rights: ['read', 'edit', 'pagetranslation', 'changetags', 'applychangetags'],
    modules: ['markfortranslation', 'query+messagecollection', 'query+messagegroupstats', 'tag'],
  };
  const page = {
    title: defaults.title,
    namespace: 0,
    pageId: 13,
    revisionId: 55,
    currentRevisionId: 55,
    contentModel: 'wikitext',
    source: first ? '<translate>Chapter one</translate>' : '<translate><!--T:3--> Chapter two</translate>',
  };
  const row = {
    title: 'Traductions:Manual/3/de',
    primaryGroup: 'page-Manual',
    targetLanguage: 'de',
    key: 'Manual/3',
    definition: 'Chapter two',
    translation: 'Kapitel zwei',
    tags: ['fuzzy'],
    properties: { revision: '47' },
  };
  const log = {
    title: page.title,
    type: 'pagetranslation',
    action: 'mark',
    logpage: page.pageId,
    logid: 30,
    user: info.username,
    params: { revision: 52 },
    tags: [],
    timestamp: '2024-01-01T00:00:00Z',
  };
  const rev = {
    revid: 56,
    parentid: 55,
    user: info.username,
    tags: [],
    timestamp: '2024-01-01T00:00:00Z',
  };
  const state = {
    row,
    log,
    rev,
    reads: [],
    writes: [],
    events: first ? [] : [log],
    identity: structuredClone(info),
  };
  const w = {
    config,
    info,
    auth: async () => state.identity,
    attributed: (reason) => reason + ' (automation)',
    readPage: async ({ revisionId }) =>
      revisionId === undefined
        ? { ...page }
        : {
            ...page,
            revisionId,
            source: '<translate><!--T:3--> Chapter one\n\n<!--T:5--> End</translate>',
          },
    async request(p) {
      state.reads.push(p);
      if (p.action === 'parse')
        return { parse: { title: page.title, pageid: page.pageId, revid: p.oldid, text: '<p>Chapter</p>' } };
      if (p.action === 'compare')
        return {
          compare: {
            fromid: 13,
            toid: 13,
            fromtitle: 'Manual',
            totitle: 'Manual',
            fromrevid: 52,
            torevid: 55,
            body: '<tr>Change</tr>',
          },
        };
      if (p.list === 'logevents' && p.leids) {
        assert.equal(p.leids, log.logid);
        return {
          query: {
            logevents: state.events,
            pages: [
              {
                title: page.title,
                pageid: page.pageId,
                lastrevid: page.revisionId,
                revisions: [rev],
              },
            ],
          },
        };
      }
      if (p.list === 'logevents') {
        assert.equal(p.letype, 'pagetranslation');
        return { query: { logevents: state.events } };
      }
      if (p.list === 'messagecollection') {
        assert.equal(p.mcgroup, 'page-Manual');
        return p.mcoffset
          ? { query: { messagecollection: [], metadata: { remaining: 0 } } }
          : {
              query: { messagecollection: [state.row], metadata: { remaining: 1 } },
              continue: { continue: '-||', mcoffset: 'Manual/4' },
            };
      }
      if (p.meta === 'messagegroupstats')
        return { query: { messagegroupstats: [{ language: 'de', translated: 2 }] } };
      throw Error('Unexpected read');
    },
    async post(p) {
      state.writes.push(p);
      if (p.action === 'markfortranslation') {
        if (state.fail) throw Error('Simulated transport failure');
        if (!state.delay) {
          log.logid++;
          log.params.revision = rev.revid;
          page.revisionId = page.currentRevisionId = rev.revid;
          state.events = [log];
        }
        return { markfortranslation: { result: 'Success', firstmark: first, unitcount: 2 } };
      }
      if (p.action === 'tag') {
        if (state.tagFailure) return { tag: [] };
        const result = [];
        if (p.logid) {
          log.tags.push(p.add);
          result.push({ status: 'success' });
        }
        if (p.revid) {
          rev.tags.push(p.add);
          result.push({ status: 'success' });
        }
        return { tag: result };
      }
      throw Error('Unexpected write');
    },
  };
  async function run(name, args, site = 'docs') {
    const tool = registered.get(name);
    return tool.fn(w, tool.schema.parse(args), site);
  }
  return Object.assign(state, {
    page,
    config,
    info,
    registered,
    list: (args = {}, site) => run('get_translations', { title: page.title, language: 'de', ...args }, site),
    review: (args = {}, site) => run('prepare_translation_mark', { ...defaults, ...args }, site),
    commit: (review, site) =>
      run(
        'mark_for_translation',
        {
          reviewId: review.reviewId,
          reviewed: true,
          acknowledgeAttributionLimit: true,
        },
        site,
      ),
  });
}

test('localized Translate units validate the target and bind pagination to the source revision and site', async () => {
  const s = example();
  const result = await s.list();
  assert.equal(result.units[0].status, 'fuzzy');
  assert.equal(result.units[0].revisionId, 47);
  assert.equal(result.units[0].title, s.row.title);
  assert.equal(result.statistics.translated, 2);
  const cursor = result.nextCursor;
  assert.equal((await s.list({ cursor })).nextCursor, null);
  assert.equal(s.reads[2].mcoffset, 'Manual/4');
  await assert.rejects(s.list({ cursor }, 'other'), /cursor/);
  s.page.revisionId++;
  await assert.rejects(s.list({ cursor }), /cursor/);
  assert.equal(s.writes.length, 0);
});

test('no statistics extension and foreign unit titles', async () => {
  const s = example();
  s.info.modules = ['query+messagecollection'];
  assert.equal((await s.list()).statistics, null);
  assert.equal(s.reads.length, 1);
  for (const title of ['Talk:Manual/3/de', 'Traductions:Other/3/de', 'Translations:Manual/3/it']) {
    s.row.title = title;
    await assert.rejects(s.list(), /Unexpected translation unit/);
  }
});

test('first mark renders source, commits explicit switches and consumes the review', async () => {
  const s = example({ first: true });
  const plan = await s.review({ transclusion: false, translateTitle: true });
  assert.equal(plan.firstMarkSource, s.page.source);
  assert.equal(plan.diffHtml, null);
  assert.equal(s.writes.length, 0);
  const receipt = await s.commit(plan);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.firstMark, true);
  assert.equal(receipt.attribution.configured, false);
  assert.equal(receipt.logId, 31);
  assert.deepEqual(s.writes, [
    {
      action: 'markfortranslation',
      title: 'Manual',
      revid: 55,
      transclusion: 'no',
      translatetitle: 'yes',
    },
  ]);
  await assert.rejects(s.commit(plan), /expired/);
});

test('review diff, removed units, explicit invalidation exception and separate verified tagging', async () => {
  const s = example({ tag: 'automation' });
  const plan = await s.review({ noFuzzyUnits: ['3'] });
  assert.deepEqual(plan.removedUnitIds, ['5']);
  assert.equal(plan.diffHtml, '<tr>Change</tr>');
  assert.equal(plan.html, '<p>Chapter</p>');
  plan.noFuzzyUnits.push('5');
  const receipt = await s.commit(plan);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.attribution.verified, true);
  assert.deepEqual(s.writes, [
    { action: 'markfortranslation', title: 'Manual', revid: 55, nofuzzyunits: '3' },
    {
      action: 'tag',
      add: 'automation',
      tags: 'automation',
      logid: 31,
      revid: 56,
      reason: 'Attribute verified translation mark (automation)',
    },
  ]);
});

test('a mark that creates no revision only tags the event', async () => {
  const s = example({ tag: 'automation' });
  s.rev.revid = 55;
  s.rev.user = 'OriginalAuthor';
  const result = await s.commit(await s.review());
  assert.equal(result.attribution.verified, true);
  assert.equal(result.attribution.attributedNewRevision, false);
  assert.equal(s.writes[1].logid, 31);
  assert.ok(!('revid' in s.writes[1]));
});

test('stale, unauthorized or cross-site marks are refused before writing', async () => {
  for (const change of [
    (s) => s.page.pageId++,
    (s) => s.page.currentRevisionId++,
    (s) => s.log.logid++,
    (s) => (s.config.editNamespaces = [4]),
    (s) => (s.config.mode = 'read'),
    (s) => (s.identity.username = 'AnotherEditor'),
    (s) => (s.identity.rights = ['read']),
    (s) => (s.config.apiUrl = 'https://other.example.org/api.php'),
    (s) => (s.config.tag = 'another'),
  ]) {
    const s = example();
    const plan = await s.review();
    change(s);
    await assert.rejects(s.commit(plan));
    assert.equal(s.writes.length, 0);
  }
  const s = example();
  await assert.rejects(s.commit(await s.review(), 'other'), /mismatched/);
  assert.equal(s.writes.length, 0);
});

test('source and unit ID validation guard marking', async () => {
  for (const patch of [
    { title: 'Manual/de' },
    { namespace: 720 },
    { redirect: true },
    { contentModel: 'json' },
    { source: '<translate>Open' },
    { source: '<nowiki><translate>Text</translate></nowiki>' },
    { source: '<translate><!--T:3-->A\n\n<!--T:3-->B</translate>' },
  ]) {
    const s = example();
    Object.assign(s.page, patch);
    await assert.rejects(s.review({ title: s.page.title }));
  }
  for (const ids of [['5'], ['1|2'], ['3', '3'], ['0']]) {
    await assert.rejects(example().review({ noFuzzyUnits: ids }));
  }
  const s = example({ tag: 'automation' });
  s.identity.rights = s.identity.rights.filter((r) => r !== 'changetags');
  await assert.rejects(s.review(), /changetags/);
});

test('timeouts, lag and unrelated accounts never trigger retries or attribution', async () => {
  const s = example();
  s.fail = true;
  const plan = await s.review();
  await assert.rejects(s.commit(plan), /uncertain/);
  await assert.rejects(s.commit(plan), /expired/);
  assert.equal(s.writes.length, 1);
  for (const change of [(w) => (w.delay = true), (w) => (w.log.user = 'SomeoneElse')]) {
    const w = example({ tag: 'automation' });
    change(w);
    const result = await w.commit(await w.review());
    assert.equal(result.marked, true);
    assert.equal(result.verified, false);
    assert.equal(w.writes.length, 1);
  }
});

test('tagging checks parent, user and time and reports failures independently', async () => {
  for (const patch of [{ parentid: 2 }, { user: 'AnotherEditor' }, { timestamp: '2023-01-01T00:00:00Z' }]) {
    const s = example({ tag: 'automation' });
    Object.assign(s.rev, patch);
    const result = await s.commit(await s.review());
    assert.equal(result.verified, true);
    assert.equal(result.attribution.verified, false);
    assert.equal(s.writes.length, 1);
  }
  const s = example({ tag: 'automation' });
  s.tagFailure = true;
  const result = await s.commit(await s.review());
  assert.equal(result.verified, true);
  assert.equal(result.attribution.verified, false);
  assert.equal(s.writes.length, 2);
  assert.equal(s.registered.has('attribute_translation_mark'), false);
});
