import assert from 'node:assert/strict';
import test from 'node:test';
import { createEdits } from '../dist/edits.js';
import { createWiki } from '../dist/wiki.js';
import { createInspect } from '../dist/inspect.js';

const original = '{{Card|color=blue}}\nThe example has two sections.\n[[Category:Examples]]';
const proposed = original.replace('two', 'three');
const standard = {
  kind: 'edit',
  title: 'Example page',
  text: proposed,
  baseRevisionId: 31,
  summary: 'Update section count',
};

function example({
  title = standard.title,
  ns = 0,
  source = original,
  missing = false,
  tag,
  suffix,
  site = 'docs',
} = {}) {
  const current = {
    title,
    ns,
    pageid: 9,
    lastrevid: 31,
    contentmodel: 'wikitext',
    revisions: [
      {
        revid: 31,
        parentid: 28,
        tags: [],
        user: 'Editor',
        comment: 'Initial version',
        timestamp: '2024-05-10T01:02:03Z',
        slots: { main: { contentmodel: 'wikitext', content: source } },
      },
    ],
  };
  const info = {
    username: 'Editor',
    authenticated: true,
    rights: ['edit', 'createpage', 'translate', 'applychangetags'],
    translationNamespace: 710,
    modules: ['edit', 'query+messagecollection'],
    namespaces: {
      0: { name: '' },
      1: { name: 'Talk' },
      4: { name: 'Project' },
      8: { name: 'MediaWiki' },
      9: { name: 'MediaWiki talk' },
      710: { name: 'Traductions', canonical: 'Translations' },
      802: { name: 'Skript', canonical: 'Module' },
      804: { name: 'Gadget' },
      806: { name: 'Gadget definition talk' },
    },
  };
  const config = { tag, summarySuffix: suffix, mode: 'edit' };
  const state = { missing, current, info, config, reads: [], writes: [], auth: structuredClone(info) };
  async function request(params) {
    state.reads.push(params);
    if (params.meta === 'siteinfo') return { query: { languages: [{ code: 'de' }, { code: 'pt-br' }] } };
    if (params.action === 'query') {
      const page = state.missing
        ? { title, ns, missing: true, contentmodel: 'wikitext' }
        : structuredClone(current);
      if (params.rvstartid === 28 && !state.missing) {
        page.revisions[0].revid = 28;
        page.revisions[0].slots.main.content = 'Original revision';
      }
      const normalized = params.titles === 'Example_page' ? [{ from: params.titles, to: title }] : [];
      return { query: { normalized, pages: [page] } };
    }
    if (params.action === 'parse') {
      const response = {
        parse: {
          title: current.title,
          revid: params.oldid ?? params.revid,
          pageid: current.pageid,
          text: params.preview ? '<p>Preview</p>' : '<p>Saved</p>',
          parsewarnings: [],
        },
      };
      if (params.oldid && state.onRender) state.onRender(response.parse);
      return response;
    }
    if (params.action === 'compare') {
      const result = {
        compare: {
          fromid: current.pageid,
          fromtitle: current.title,
          fromrevid: params.fromrev,
          body: '<tr>Changes</tr>',
        },
      };
      state.onCompare?.(result.compare);
      return result;
    }
    throw new Error('Unexpected read');
  }
  async function post(params) {
    state.writes.push(params);
    if (state.fail) throw new Error('Network failure');
    if (state.nochange) return { edit: { result: 'Success', nochange: true } };
    const rev = current.revisions[0];
    rev.parentid = state.missing ? 0 : rev.revid;
    state.missing = false;
    current.lastrevid = rev.revid = 32;
    rev.slots.main.content = params.text;
    rev.tags = params.tags ? [params.tags] : [];
    rev.comment = params.summary;
    state.afterWrite?.(rev);
    return { edit: { result: 'Success', title: current.title, newrevid: 32, pageid: current.pageid } };
  }
  const wiki = createWiki(request);
  const inspect = createInspect({ request, site });
  const edits = createEdits({
    site,
    config,
    info,
    request,
    post,
    ...wiki,
    auth: async () => state.auth,
    attributed: (reason) => [reason, suffix].filter(Boolean).join(' '),
  });
  return Object.assign(state, wiki, inspect, {
    prepare: (patch = {}) => edits.prepare({ ...standard, title, ...patch }),
    commit: ({ reviewId }) => edits.commit({ reviewId, reviewed: true }),
  });
}

test('raw source reads keep the requested revision bounded to its title', async () => {
  const s = example();
  const page = await s.readPage({ title: 'Example_page', revisionId: 28 });
  assert.equal(page.title, standard.title);
  assert.equal(page.currentRevisionId, 31);
  assert.equal(page.revisionId, 28);
  assert.equal(page.source, 'Original revision');
  const query = s.reads[0];
  assert.equal(query.titles, 'Example_page');
  assert.equal(query.rvstartid, 28);
  assert.equal(query.rvendid, 28);
  assert.equal(query.rvlimit, 1);
  assert.equal(query.rvslots, 'main');
  assert.ok(!('revids' in query));
  await assert.rejects(s.readPage({ title: 'Another page', revisionId: 28 }), /identity/);
  await assert.rejects(s.readPage({ title: standard.title, revisionId: 11 }), /unavailable/);
  s.current.revisions[0].slots.main.texthidden = true;
  await assert.rejects(s.readPage({ title: standard.title }), /unavailable/);
});

test('invalid titles and malformed edit fields are rejected before any request', async () => {
  const s = example();
  for (const title of ['One|Two', 'One#Section', 'One\x1fTwo', '']) {
    await assert.rejects(s.readPage({ title }));
    await assert.rejects(s.prepare({ title }));
  }
  for (const patch of [
    { kind: 'create' },
    { baseRevisionId: 0 },
    { summary: ' ' },
    { summary: 'Two\nlines' },
    { summary: '🌻'.repeat(126) },
    { text: '' },
    { text: 'bad\r\nline' },
    { text: '\ud800' },
  ])
    await assert.rejects(s.prepare(patch));
  assert.equal(s.reads.length, 0);
  assert.equal(s.writes.length, 0);
});

test('draft checks detect lost lines, duplicate templates, markers and broad rewrites', async () => {
  for (const [source, text, message] of [
    [original, original, /unchanged/],
    [original, original.replace('\n', ' '), /Line loss/],
    ['{{Card}}{{Card}} facts', '{{Card}} facts updated', /template/],
    ['<translate><!--T:7-->Facts</translate>', '<translate>Facts updated</translate>', /marker/],
    ['First  line\nNext  line\nEnd  line', 'First line\nNext line\nEnd line', /whitespace/],
    ['An article about forests, wildlife and the changing seasons.', 'XYZ', /whole-page/],
  ]) {
    const s = example({ source });
    await assert.rejects(s.prepare({ text }), message);
    assert.equal(s.writes.length, 0);
    assert.ok(s.reads.every((p) => p.action === 'query'));
  }
});

test('namespace checks use site metadata, protected extensions and a local allowlist', async () => {
  for (const ns of [8, 9, 802, 804, 806, 999]) {
    const s = example({ ns });
    await assert.rejects(s.prepare(), /namespace/);
  }
  for (const ext of ['js', 'CSS', 'json', 'lua']) {
    await assert.rejects(example({ title: 'Tools.' + ext }).prepare(), /namespace/);
  }
  const restricted = example();
  restricted.config.editNamespaces = [4];
  await assert.rejects(restricted.prepare(), /policy/);
  const s = example({ title: 'Project:Guide/doc', ns: 4 });
  s.config.editNamespaces = [4];
  const plan = await s.prepare();
  s.config.editNamespaces = [0];
  await assert.rejects(s.commit(plan), /policy/);
  assert.equal(s.writes.length, 0);
});

test('Translate requires a real unit, language and permission and blocks generated pages', async () => {
  await assert.rejects(example({ title: 'Example page/pt-br' }).prepare(), /generated/);
  await assert.rejects(example().prepare({ kind: 'translation' }), /translation/i);
  const invalid = example({ title: 'Traductions:Manual/1/unknown', ns: 710 });
  await assert.rejects(invalid.prepare({ kind: 'translation' }), /translation/i);
  const s = example({ title: 'Traductions:Manual/1/de', ns: 710, source: 'Frühling' });
  await assert.rejects(s.prepare(), /translation/i);
  const plan = await s.prepare({ kind: 'translation', text: 'Sommer' });
  s.auth.rights = ['edit'];
  await assert.rejects(s.commit(plan), /rights/);
  assert.equal(s.writes.length, 0);
  assert.equal(s.reads.filter((p) => p.siprop === 'languages').length, 1);
});

test('review pins canonical title, enriched summary, rendered preview and diff before a tagged edit', async () => {
  const s = example({ tag: 'automation', suffix: '(bot)' });
  const plan = await s.prepare({ title: 'Example_page' });
  assert.equal(plan.title, standard.title);
  assert.equal(plan.summary, standard.summary + ' (bot)');
  assert.equal(plan.tag, 'automation');
  assert.equal(plan.preview.html, '<p>Preview</p>');
  assert.equal(plan.diffHtml, '<tr>Changes</tr>');
  assert.equal(s.writes.length, 0);
  const compare = s.reads.find((p) => p.action === 'compare');
  assert.equal(compare.fromrev, 31);
  assert.equal(compare.torev, 31);
  assert.equal(compare['totext-main'], proposed);
  plan.title = 'Other page';
  plan.summary = 'Other summary';
  const receipt = await s.commit(plan);
  assert.deepEqual(s.writes, [
    {
      action: 'edit',
      title: standard.title,
      summary: standard.summary + ' (bot)',
      text: proposed,
      tags: 'automation',
      watchlist: 'nochange',
      notminor: 1,
      baserevid: 31,
      nocreate: 1,
    },
  ]);
  assert.equal(receipt.saved, true);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.revisionId, 32);
  assert.equal(receipt.rendered.html, '<p>Saved</p>');
  assert.deepEqual(receipt.tags, ['automation']);
  const saved = s.reads.find((p) => p.rvstartid === 32);
  assert.equal(saved.rvendid, 32);
  assert.equal(saved.titles, standard.title);
  await assert.rejects(s.commit(plan), /consumed/);
});

test('untagged edits omit tags and check the saved source', async () => {
  const s = example();
  const plan = await s.prepare();
  assert.equal(plan.tag, null);
  const receipt = await s.commit(plan);
  assert.equal(receipt.verified, true);
  assert.ok(!('tags' in s.writes[0]));
  assert.equal(s.current.revisions[0].slots.main.content, proposed);
});

test('creation compares against an empty slot and refuses a newly occupied title', async () => {
  const args = { kind: 'create', baseRevisionId: 0 };
  const s = example({ missing: true });
  const plan = await s.prepare(args);
  assert.equal(plan.pageId, null);
  const diff = s.reads.find((p) => p.action === 'compare');
  assert.equal(diff['fromtext-main'], '');
  assert.equal(diff['totext-main'], proposed);
  const result = await s.commit(plan);
  assert.equal(result.verified, true);
  assert.equal(s.writes[0].createonly, 1);
  assert.equal(s.writes[0].contentmodel, 'wikitext');
  assert.ok(!('nocreate' in s.writes[0]));
  assert.ok(!('baserevid' in s.writes[0]));
  const race = example({ missing: true });
  const pending = await race.prepare(args);
  race.missing = false;
  await assert.rejects(race.commit(pending), /missing page/);
  await assert.rejects(race.commit(pending), /consumed/);
  assert.equal(race.writes.length, 0);
});

test('creation rechecks distinct page and talk rights before any write', async () => {
  for (const ns of [0, 1]) {
    const s = example({ missing: true, ns, title: ns ? 'Talk:Example page' : standard.title });
    const plan = await s.prepare({ kind: 'create', baseRevisionId: 0 });
    s.auth.rights = ['edit', ns ? 'createpage' : 'createtalk'];
    await assert.rejects(s.commit(plan), /rights/);
    assert.equal(s.writes.length, 0);
  }
});

test('foreign diffs, empty diffs and concurrent changes during comparison reject the draft', async () => {
  for (const change of [
    (diff) => diff.fromid++,
    (diff) => (diff.fromtitle = 'Other'),
    (diff) => diff.fromrevid++,
    (diff) => (diff.body = ''),
    (_, s) => s.current.lastrevid++,
  ]) {
    const s = example();
    s.onCompare = (diff) => change(diff, s);
    await assert.rejects(s.prepare(), /diff|revision/i);
    assert.equal(s.writes.length, 0);
  }
});

test('review IDs are private to a session and revalidate page identity before submission', async () => {
  for (const change of [
    (s) => s.current.pageid++,
    (s) => (s.current.ns = 4),
    (s) => (s.current.lastrevid = s.current.revisions[0].revid = 33),
    (s) => (s.auth.rights = []),
  ]) {
    const s = example();
    const plan = await s.prepare();
    await assert.rejects(example({ site: 'other' }).commit(plan), /consumed/);
    change(s);
    await assert.rejects(s.commit(plan), /changed|rights/i);
    await assert.rejects(s.commit(plan), /consumed/);
    assert.equal(s.writes.length, 0);
  }
});

test('concurrent commits consume the ticket before the first asynchronous check', async () => {
  const s = example();
  const plan = await s.prepare();
  const [first, second] = await Promise.allSettled([s.commit(plan), s.commit(plan)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.match(second.reason.message, /consumed/);
  assert.equal(s.writes.length, 1);
});

test('transport errors and missing save identifiers produce single-use uncertain results', async () => {
  for (const failure of ['fail', 'nochange']) {
    const s = example();
    s[failure] = true;
    const plan = await s.prepare();
    await assert.rejects(s.commit(plan), /WRITE_UNCERTAIN/);
    await assert.rejects(s.commit(plan), /consumed/);
    assert.equal(s.writes.length, 1);
  }
});

test('post-save failures retain the revision ID and never trigger a second write', async () => {
  for (const change of [
    (s) => (s.afterWrite = (r) => (r.tags = [])),
    (s) => (s.afterWrite = (r) => (r.parentid = 22)),
    (s) => (s.afterWrite = (r) => (r.slots.main.content = 'Unexpected source')),
    (s) => (s.onRender = (render) => (render.revid = 18)),
    (s) => (s.onRender = (render) => render.pageid++),
  ]) {
    const s = example({ tag: 'automation' });
    const plan = await s.prepare();
    change(s);
    await assert.rejects(s.commit(plan), /SAVED_UNVERIFIED.*32/);
    await assert.rejects(s.commit(plan), /consumed/);
    assert.equal(s.writes.length, 1);
  }
});

test('page verification detects a stale rendering or newer revision during inspection', async () => {
  const s = example();
  const args = { title: standard.title, revisionId: 31 };
  assert.equal((await s.verifyPage(args)).html, '<p>Saved</p>');
  s.onRender = (render) => render.pageid++;
  await assert.rejects(s.verifyPage(args), /Rendered page/);
  s.onRender = () => s.current.lastrevid++;
  await assert.rejects(s.verifyPage(args), /changed during verification/);
});
