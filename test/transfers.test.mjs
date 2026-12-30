import { test } from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { registerTransfers, importedRevision } from '../dist/transfers.js';

const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
const xml =
  '<mediawiki><siteinfo><generator>Demo export</generator></siteinfo><page><title>Atlas</title><ns>0</ns>' +
  '<revision><timestamp>2020-03-01T00:00:00Z</timestamp><contributor><username>Archivist</username></contributor>' +
  '<comment>First &lt;draft&gt;</comment><model>wikitext</model><format>text/x-wiki</format>' +
  '<text>Maps &amp; charts</text></revision></page></mediawiki>';
const approval = (plan) => ({ reviewed: true, reviewId: plan.reviewId });
const confirm = (plan) => ({ ...approval(plan), confirmReplacement: true });

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wiki-staging-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const upload = {
    localPath: join(dir, 'world.svg'),
    summary: 'Add map',
    filename: 'World map.svg',
    operation: 'upload',
    baseRevisionId: 0,
    description: 'World atlas',
  };
  const importing = {
    localPath: join(dir, 'atlas.xml'),
    summary: 'Import atlas',
    title: 'Atlas',
    interwikiPrefix: 'demo',
  };
  const replace = { ...upload, operation: 'replace', baseRevisionId: 41, description: undefined };
  await writeFile(upload.localPath, svg);
  await writeFile(importing.localPath, xml);
  const f = {
    upload,
    replace,
    importing,
    oldHash: '1'.repeat(40),
    exists: false,
    writes: [],
    rights: ['upload', 'reupload-own', 'importupload'],
    username: 'Curator',
    owner: 'Curator',
    saved: false,
    config: { apiUrl: 'https://wiki.example.org/api.php', mode: 'admin', uploadDir: dir },
  };
  const wiki = {
    config: f.config,
    info: { namespaces: { 6: { name: 'Fichier' } } },
    auth: async () => ({
      authenticated: true,
      username: f.username,
      wikiId: 'demo',
      rights: f.rights,
      modules: ['upload', 'import'],
    }),
    attributed: (summary) => summary + ' (assisted)',
    preview: async ({ title }) => ({ title, html: '<p>Preview</p>' }),
    verifyPage: async ({ title }) => ({ title, revisionId: 41, html: '<p>Saved</p>' }),
    readPage: async ({ title }) => ({
      source: title === 'Atlas' ? 'Maps & charts' : 'World atlas',
      revisionId: 41,
    }),
    post: async (params, token, file) => {
      f.writes.push({ params, token, file });
      if (f.throw) throw new Error('timeout');
      if (f.warning && f.writes.length === 1) {
        if (f.beforeConfirm) f.beforeConfirm();
        return { upload: { result: 'Warning', warnings: f.warning, filekey: 'staged' } };
      }
      f.saved = true;
      return params.action === 'upload'
        ? { upload: { result: 'Success', filename: 'World_map.svg' } }
        : { import: [{ ns: 0, title: 'Atlas', revisions: 1 }] };
    },
    request: async (p) => {
      if (p.action === 'compare') return { compare: { body: 'diff' } };
      if (p.list === 'logevents')
        return {
          query: {
            logevents: [
              {
                title: p.letitle,
                type: p.letype,
                user: f.username,
                logid: f.logId ?? (f.saved ? 22 : 21),
                tags: f.tags ?? [],
              },
            ],
          },
        };
      const page = { title: p.titles, ns: p.titles.startsWith('Fichier:') ? 6 : 0, contentmodel: 'wikitext' };
      if (!f.exists && !f.saved) page.missing = true;
      else
        Object.assign(page, {
          pageid: 9,
          lastrevid: 41,
          imagerepository: 'local',
          imageinfo: [
            {
              user: f.owner,
              sha1: f.saved ? createHash('sha1').update(svg).digest('hex') : f.oldHash,
              timestamp: 'date',
            },
          ],
        });
      return { query: { pages: [page] } };
    },
  };
  registerTransfers((key, _, schema, fn, writes = false) => {
    assert.equal(writes, key.startsWith('commit'));
    f[key] = (args, site = 'atlas') => fn(wiki, z.strictObject(schema).parse(args), site);
  });
  return f;
}

test('review a new file with localized namespace, then upload exactly the staged bytes once', async (t) => {
  const f = await fixture(t);
  const review = await f.prepare_upload(f.upload);
  assert.equal(review.title, 'Fichier:World map.svg');
  assert.equal(review.diffHtml, 'diff');
  assert.equal(f.writes.length, 0);
  assert.equal((await f.commit_upload(approval(review))).verified, true);
  const [{ params, file, token }] = f.writes;
  assert.deepEqual(params, {
    action: 'upload',
    filename: 'World map.svg',
    text: 'World atlas',
    comment: 'Add map (assisted)',
    watchlist: 'nochange',
  });
  assert.equal(token, 'csrf');
  assert.equal(file.field, 'file');
  assert.equal(file.bytes.toString(), svg);
  assert.equal(file.filename, 'file.svg');
  await assert.rejects(f.commit_upload(approval(review)), /expired/);
});

test('reviews bind site, endpoint, local policy, authenticated actor and staged file', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.commit_upload(approval(await f.prepare_upload(f.upload)), 'other'), /Invalid/);
  const endpoint = await f.prepare_upload(f.upload);
  f.config.apiUrl = 'https://other.example.org/api.php';
  await assert.rejects(f.commit_upload(approval(endpoint)), /Invalid/);
  const account = await f.prepare_upload(f.upload);
  f.username = 'Other';
  await assert.rejects(f.commit_upload(approval(account)), /Identity/);
  const changed = await f.prepare_upload(f.upload);
  await writeFile(f.upload.localPath, svg + ' ');
  await assert.rejects(f.commit_upload(approval(changed)), /Local file changed/);
  const rights = await f.prepare_upload(f.upload);
  f.rights = [];
  await assert.rejects(f.commit_upload(approval(rights)), /rights/);
  f.config.mode = 'read';
  await assert.rejects(f.prepare_upload(f.upload), /mode/);
  f.config.mode = 'edit';
  await assert.rejects(f.prepare_import(f.importing), /admin/);
  f.config.editNamespaces = [0];
  await assert.rejects(f.prepare_upload(f.upload), /namespace/);
  assert.equal(f.writes.length, 0);
});

test('only non-hidden files under the staging directory are eligible', async (t) => {
  const f = await fixture(t);
  const dir = f.config.uploadDir;
  delete f.config.uploadDir;
  await assert.rejects(f.prepare_upload(f.upload), /uploadDir/);
  f.config.uploadDir = dir;
  for (const localPath of [join(dir, '..', 'map.svg'), join(dir, '.map.svg'), 'world.svg']) {
    await assert.rejects(f.prepare_upload({ ...f.upload, localPath }), /uploadDir/);
  }
  if (process.platform !== 'win32') {
    const alias = join(dir, 'alias.svg');
    await symlink(f.upload.localPath, alias);
    await assert.rejects(f.prepare_upload({ ...f.upload, localPath: alias }), /Symbolic/);
  }
  await link(f.upload.localPath, join(dir, 'copy.svg'));
  await assert.rejects(f.prepare_upload(f.upload), /hard links/);
  assert.equal(f.writes.length, 0);
});

test('reject collisions, active SVG and oversized input', async (t) => {
  const f = await fixture(t);
  f.exists = true;
  await assert.rejects(f.prepare_upload(f.upload), /missing/);
  f.exists = false;
  await writeFile(f.upload.localPath, svg.replace('<path', '<script'));
  await assert.rejects(f.prepare_upload(f.upload), /SVG/);
  await writeFile(f.upload.localPath, Buffer.alloc(5 * 1024 ** 2 + 1));
  await assert.rejects(f.prepare_upload(f.upload), /size/);
  assert.equal(f.writes.length, 0);
});

test('replacements require ownership or reupload and exact confirmation without changing descriptions', async (t) => {
  const f = await fixture(t);
  f.exists = true;
  f.owner = 'Other';
  await assert.rejects(f.prepare_upload(f.replace), /rights/);
  f.rights.push('reupload');
  await assert.rejects(f.commit_upload(approval(await f.prepare_upload(f.replace))), /Confirm/);
  const plan = await f.prepare_upload(f.replace);
  f.oldHash = '2'.repeat(40);
  await assert.rejects(f.commit_upload(confirm(plan)), /Target changed/);
  assert.equal(f.writes.length, 0);
  f.warning = { exists: 'World_map.svg' };
  assert.equal((await f.commit_upload(confirm(await f.prepare_upload(f.replace)))).verified, true);
  assert.equal(f.writes.length, 2);
  assert.equal(f.writes[0].params.text, undefined);
  assert.equal(f.writes[1].file, undefined);
  assert.equal(f.writes[1].params.filekey, 'staged');
});

test('do not override unrelated upload warnings or accept a race during confirmation', async (t) => {
  for (const warning of [{ exists: 'Other.svg' }, { exists: 'World_map.svg', duplicate: true }]) {
    const f = await fixture(t);
    f.exists = true;
    f.warning = warning;
    assert.equal((await f.commit_upload(confirm(await f.prepare_upload(f.replace)))).saved, false);
    assert.equal(f.writes.length, 1);
  }
  const f = await fixture(t);
  f.exists = true;
  f.warning = { exists: 'World_map.svg' };
  f.beforeConfirm = () => {
    f.logId = 88;
  };
  await assert.rejects(f.commit_upload(confirm(await f.prepare_upload(f.replace))), /log changed/);
  assert.equal(f.writes.length, 1);
});

test('XML import uses a new page and serializes only approved fields', async (t) => {
  const f = await fixture(t);
  f.exists = true;
  await assert.rejects(f.prepare_import(f.importing), /missing/);
  f.exists = false;
  const plan = await f.prepare_import(f.importing);
  assert.equal(plan.text, 'Maps & charts');
  assert.equal(plan.author, 'Archivist');
  assert.equal((await f.commit_import(approval(plan))).verified, true);
  const [{ params, file }] = f.writes;
  assert.deepEqual(params, {
    action: 'import',
    namespace: '0',
    interwikiprefix: 'demo',
    summary: 'Import atlas (assisted)',
  });
  assert.equal(file.field, 'xml');
  assert.doesNotMatch(file.bytes.toString(), /siteinfo|generator/);
  assert.match(file.bytes.toString(), /Maps &amp; charts/);
  assert.deepEqual(importedRevision(file.bytes, 'Atlas'), importedRevision(Buffer.from(xml), 'Atlas'));
});

test('imports reject ambiguous, active, hidden and multi-revision exports', () => {
  for (const input of [
    xml.replace('<page>', '<page/><page>'),
    xml.replace('Atlas', 'Other'),
    xml.replace('<revision>', '<revision/><revision>'),
    xml.replace('wikitext', 'javascript'),
    xml.replace('<text>', '<text deleted="deleted">'),
    xml.replace('03-01', '02-30'),
    '<!DOCTYPE mediawiki>' + xml,
    xml.replace('</page>', '<upload/></page>'),
  ]) {
    assert.throws(() => importedRevision(Buffer.from(input), 'Atlas'));
  }
});

test('uncertain response, old log and missing configured tag stop after one request', async (t) => {
  for (const failure of [{ throw: true }, { logId: 21 }, { tags: [] }]) {
    const f = await fixture(t);
    f.config.tag = 'automation';
    f.tags = ['automation'];
    Object.assign(f, failure);
    const plan = await f.prepare_upload(f.upload);
    await assert.rejects(
      f.commit_upload(approval(plan)),
      f.throw ? /TRANSFER_UNCERTAIN/ : /SAVED_UNVERIFIED/,
    );
    await assert.rejects(f.commit_upload(approval(plan)), /expired/);
    assert.equal(f.writes[0].params.tags, 'automation');
    assert.equal(f.writes.length, 1);
  }
});

test('expired review does not submit a request', async (t) => {
  const f = await fixture(t);
  const plan = await f.prepare_upload(f.upload);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(600001);
  await assert.rejects(f.commit_upload(approval(plan)), /expired/);
  assert.equal(f.writes.length, 0);
});
