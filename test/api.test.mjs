import assert from 'node:assert/strict';
import test from 'node:test';
import { connect, signals } from '../dist/api.js';

const apiUrl = 'https://atlas.example.org/doc/api.php';
const credential = 'example-only-credential';
const profile = { apiUrl, mode: 'edit', auth: 'oauth', username: 'Curator', wikiId: 'atlas' };

// Every connection in this suite receives a synthetic transport, including
// negative tests. Inspect the outgoing requests without opening a socket.
function mockApi() {
  const state = {
    requests: [],
    user: { id: 15, name: 'Curator', rights: ['read', 'edit', 'upload', 'applychangetags'] },
    wikiId: 'atlas',
    tags: [{ name: 'assisted', active: true, source: ['manual'] }],
    modules: ['query', 'query+imageinfo', 'edit', 'upload', 'tag', 'delete', 'rollback', 'shortenurl'],
  };
  state.http = async (url, options) => {
    const fields = Object.fromEntries(options.body);
    state.requests.push({ url, ...options, fields });
    const json = (value, cookie) => Response.json(value, cookie ? { headers: { 'Set-Cookie': cookie } } : {});
    if (state.override) {
      const reply = await state.override(fields);
      if (reply) return reply;
    }
    if (fields.meta === 'siteinfo|userinfo') {
      return json({
        query: {
          userinfo: state.user,
          general: { generator: 'MediaWiki 1.43', sitename: 'Atlas', wikiid: state.wikiId },
          namespaces: {
            0: { id: 0, name: '' },
            2010: { id: 2010, name: 'Traductions', canonical: 'Translations' },
          },
          extensions: [{ name: 'Translate' }],
        },
      });
    }
    if (fields.action === 'paraminfo')
      return json({ paraminfo: { modules: state.modules.map((path) => ({ path })) } });
    if (fields.list === 'tags') return json({ query: { tags: state.tags } });
    if (fields.type === 'login') {
      return json(
        { query: { tokens: { logintoken: 'initial' } } },
        'session=prelogin; Secure; Path=/doc; HttpOnly',
      );
    }
    if (fields.action === 'login') {
      return json({ login: { result: 'Success' } }, 'session=authenticated; Secure; Path=/doc; HttpOnly');
    }
    if (fields.meta === 'tokens')
      return json({ query: { tokens: { [fields.type + 'token']: fields.type + '-fixture' } } });
    return json({ [fields.action]: { result: 'Success' } });
  };
  state.connect = (config = profile, secret = credential) => connect('atlas', config, secret, state.http);
  return state;
}

test('anonymous reads preserve privacy and reject writes, token requests and credentialed identities', async () => {
  const api = mockApi();
  api.user = { id: 0, anon: true, name: '192.0.2.10', rights: ['read'] };
  const anonymous = { apiUrl, mode: 'read', auth: 'anonymous' };
  const wiki = await connect('atlas', anonymous, undefined, api.http);
  assert.equal(wiki.info.authenticated, false);
  assert.equal(wiki.info.username, null);
  await wiki.request({ action: 'query', titles: 'Map' });
  for (const { headers, fields } of api.requests) {
    assert.equal(headers.Authorization, undefined);
    assert.equal(headers.Cookie, undefined);
    assert.equal(fields.assert, undefined);
  }
  const count = api.requests.length;
  await assert.rejects(wiki.request({ action: 'query', meta: 'userinfo|tokens' }), /Unsupported/);
  await assert.rejects(wiki.request({ action: 'edit' }), /Unsupported/);
  await assert.rejects(wiki.post({ action: 'edit' }), /unavailable/);
  assert.equal(api.requests.length, count);
  await assert.rejects(api.connect(), /verify/);
  api.user = { id: 1, name: 'Reader', rights: ['read'] };
  await assert.rejects(connect('atlas', anonymous, undefined, api.http), /verify/);
});

test('OAuth pins the origin, asserts the actor and uses a fresh CSRF token for a write', async () => {
  const api = mockApi();
  const wiki = await api.connect();
  assert.equal(wiki.info.translationNamespace, 2010);
  assert.deepEqual(wiki.info.extensions, ['Translate']);
  assert.equal(JSON.stringify(await wiki.auth()).includes(credential), false);
  await wiki.post({ action: 'edit', title: 'Atlas', text: 'A & B + C', assertuser: 'Other' });
  for (const { url, method, redirect, headers, body, fields } of api.requests) {
    assert.equal(url, apiUrl);
    assert.equal(method, 'POST');
    assert.equal(redirect, 'error');
    assert.equal(headers.Authorization, 'Bearer ' + credential);
    assert.equal(headers.Cookie, undefined);
    assert.equal(body.toString().includes(credential), false);
    assert.equal(fields.assert, 'user');
    assert.equal(fields.assertuser, 'Curator');
    assert.equal(fields.formatversion, '2');
    assert.equal(fields.maxlag, '5');
  }
  const [preflight, edit] = api.requests.slice(-2);
  assert.equal(preflight.fields.meta, 'tokens');
  assert.equal(preflight.fields.type, 'csrf');
  assert.equal(edit.fields.text, 'A & B + C');
  assert.equal(edit.fields.token, 'csrf-fixture');
  assert.equal([...edit.body.keys()].at(-1), 'token');
});

test('bot login follows the cookie exchange without sending the password on later requests', async () => {
  const api = mockApi();
  const bot = { ...profile, auth: 'bot', botLogin: 'Curator@Index' };
  const wiki = await api.connect(bot);
  await wiki.post({ action: 'edit', title: 'Atlas' });
  const [prelogin, login, ...after] = api.requests;
  assert.equal(prelogin.fields.type, 'login');
  assert.equal(prelogin.headers.Cookie, undefined);
  assert.equal(login.fields.lgname, bot.botLogin);
  assert.equal(login.fields.lgpassword, credential);
  assert.equal(login.fields.lgtoken, 'initial');
  assert.equal(login.headers.Cookie, 'session=prelogin');
  assert.equal(login.fields.assert, undefined);
  for (const { headers, fields } of after) {
    assert.equal(headers.Authorization, undefined);
    assert.equal(headers.Cookie, 'session=authenticated');
    assert.equal(fields.lgpassword, undefined);
    assert.equal(fields.assertuser, 'Curator');
  }
  api.override = (p) =>
    p.action === 'login' && Response.json({ login: { result: 'Failed', reason: credential } });
  await assert.rejects(api.connect(bot), {
    message: 'Bot login failed. Check the bot password and login name.',
  });
  assert.equal(api.requests.at(-2).headers.Cookie, undefined);
  assert.equal(api.requests.at(-1).fields.action, 'login');
});

test('reject invalid endpoints and malformed credentials before any request', async () => {
  const api = mockApi();
  for (const bad of [
    'http://atlas.example.org/api.php',
    apiUrl + '?redirect=1',
    'https://user@atlas.example.org/api.php',
  ]) {
    await assert.rejects(api.connect({ ...profile, apiUrl: bad }), /HTTPS/);
  }
  for (const bad of ['', 'Bearer ' + credential, credential + '\r\nHeader:x']) {
    await assert.rejects(api.connect(profile, bad), /credential|access token/);
  }
  assert.equal(api.requests.length, 0);
});

test('refuse the wrong wiki, a changed user, or revoked read access', async () => {
  const api = mockApi();
  await assert.rejects(api.connect({ ...profile, username: 'Other' }), /verify/);
  await assert.rejects(api.connect({ ...profile, wikiId: 'other' }), /verify/);
  const wiki = await api.connect({ apiUrl, mode: 'edit', auth: 'oauth' });
  api.user.name = 'Other';
  await assert.rejects(wiki.auth(), /verify/);
  api.user.name = 'Curator';
  api.wikiId = 'other';
  await assert.rejects(wiki.auth(), /verify/);
  api.wikiId = 'atlas';
  api.user.rights = [];
  await assert.rejects(wiki.auth(), /verify/);
});

test('mode, module availability, token type and tags constrain writes before any HTTP call', async () => {
  const api = mockApi();
  const reader = await api.connect({ ...profile, mode: 'read' });
  const editor = await api.connect();
  const admin = await api.connect({ ...profile, mode: 'admin' });
  const count = api.requests.length;
  await assert.rejects(reader.post({ action: 'edit' }), /unavailable/);
  await assert.rejects(editor.post({ action: 'delete' }), /unavailable/);
  await assert.rejects(admin.post({ action: 'mergehistory' }), /unavailable/);
  await assert.rejects(admin.post({ action: 'edit', token: 'custom' }), /unavailable/);
  await assert.rejects(admin.post({ action: 'edit', tags: 'unexpected' }), /unavailable/);
  await assert.rejects(admin.post({ action: 'tag', add: 'unexpected' }), /unavailable/);
  await assert.rejects(admin.post({ action: 'rollback' }), /token type/);
  await assert.rejects(admin.post({ action: 'edit' }, 'none'), /token type/);
  assert.equal(api.requests.length, count);
  await admin.post({ action: 'rollback' }, 'rollback');
  assert.equal(api.requests.at(-1).fields.token, 'rollback-fixture');
  await admin.post({ action: 'shortenurl' }, 'none');
  assert.equal(api.requests.at(-1).fields.token, undefined);
});

test('multipart requests preserve file bytes, identity and CSRF token ordering', async () => {
  const api = mockApi();
  const wiki = await api.connect();
  const part = {
    field: 'file',
    bytes: Uint8Array.of(0, 255, 13, 10),
    filename: 'demo.png',
    mime: 'image/png',
  };
  await assert.rejects(wiki.post({ action: 'edit' }, 'csrf', part), /unavailable/);
  await wiki.post({ action: 'upload', filename: 'Demo.png' }, 'csrf', part);
  const { body, fields } = api.requests.at(-1);
  assert.ok(body instanceof FormData);
  assert.deepEqual([...body.keys()].slice(-2), ['file', 'token']);
  assert.equal(fields.file.type, part.mime);
  assert.deepEqual(new Uint8Array(await fields.file.arrayBuffer()), part.bytes);
  assert.equal(fields.token, 'csrf-fixture');
  assert.equal(fields.assertuser, profile.username);
});

test('tag checks are repeated on submission and summaries obey byte limits', async () => {
  const api = mockApi();
  const wiki = await api.connect({ ...profile, tag: 'assisted', summarySuffix: '(reviewed)' });
  assert.equal(wiki.attributed('Update'), 'Update (reviewed)');
  assert.throws(() => wiki.attributed('abc\ndef'), /single-line/);
  assert.throws(() => wiki.attributed('é'.repeat(250)), /500 bytes/);
  api.tags[0].active = false;
  await assert.rejects(wiki.post({ action: 'edit', tags: 'assisted' }), /not active/);
  assert.ok(api.requests.every((request) => request.fields.action !== 'edit'));
});

test('missing and anonymous CSRF values stop writes', async () => {
  for (const token of [undefined, '+\\']) {
    const api = mockApi();
    const wiki = await api.connect();
    api.override = (p) => p.meta === 'tokens' && Response.json({ query: { tokens: { csrftoken: token } } });
    await assert.rejects(wiki.post({ action: 'edit' }), /token is unavailable/);
    assert.ok(api.requests.every((request) => request.fields.action !== 'edit'));
  }
});

test('redirects, errors and untrusted server messages are sanitized without replaying a write', async () => {
  for (const response of [
    () => Response.redirect('https://other.example.org/api.php', 302),
    () => {
      throw new Error(credential);
    },
    () => new Response(credential, { status: 503 }),
    () => new Response(credential),
    () => Response.json({ error: { code: 'maxlag', info: credential } }),
    () => Response.json({ error: { code: credential } }),
    () => Response.json({ errors: [{ code: 'bad token ' + credential, text: credential }] }),
    () => Response.json({ warnings: { edit: credential } }),
  ]) {
    const api = mockApi();
    const wiki = await api.connect();
    api.override = (p) => p.action === 'edit' && response();
    await assert.rejects(wiki.post({ action: 'edit' }), (error) => {
      assert.equal(error.message.includes(credential), false);
      return true;
    });
    assert.equal(api.requests.filter((r) => r.fields.action === 'edit').length, 1);
    assert.equal(api.requests.at(-1).redirect, 'error');
  }
});

test('request cancellation stays scoped to one operation', async () => {
  const api = mockApi();
  const wiki = await api.connect();
  const controller = new AbortController();
  await signals.run(controller.signal, () => wiki.request({ action: 'query' }));
  const first = api.requests.at(-1).signal;
  controller.abort();
  assert.equal(first.aborted, true);
  await wiki.request({ action: 'query' });
  assert.equal(api.requests.at(-1).signal.aborted, false);
});
