import { AsyncLocalStorage } from 'node:async_hooks';
import { CookieJar } from 'tough-cookie';
import { endpoint, type Profile } from './config.js';
import { agent, limitedText } from './discover.js';

export const signals = new AsyncLocalStorage<AbortSignal>();
const reads = ['query', 'parse', 'compare'];
const editing = ['edit', 'markfortranslation', 'tag', 'upload'];
const administration = [
  'move',
  'patrol',
  'rollback',
  'protect',
  'delete',
  'undelete',
  'revisiondelete',
  'mergehistory',
  'shortenurl',
  'import',
];
const probe = [
  ...reads,
  ...editing,
  ...administration,
  'query+messagecollection',
  'query+messagegroupstats',
  'query+search',
  'query+deletedrevisions',
  'query+filearchive',
  'query+logevents',
  'query+recentchanges',
  'query+imageinfo',
];
type Params = Record<string, string | number>;
type Attachment = { field: string; bytes: Uint8Array; filename: string; mime: string };
type Namespace = { id: number; name: string; canonical?: string };
export type Info = {
  host: string;
  wikiId: string;
  username: string | null;
  authenticated: boolean;
  rights: string[];
  modules: string[];
  namespaces: Record<number, Namespace>;
  translationNamespace?: number;
  general: { sitename: string; lang: string; generator: string; articlepath: string; scriptpath: string };
  extensions: string[];
};
function errorCode(v: any, secret?: string) {
  if (secret && typeof v === 'string' && v.includes(secret)) return 'unknown';
  return typeof v === 'string' && /^[a-z0-9_-]{1,60}$/i.test(v) ? v : 'unknown';
}
export function allowedAction(mode: Profile['mode'], action: string) {
  return (
    mode !== 'read' && (editing.includes(action) || (mode === 'admin' && administration.includes(action)))
  );
}
function checkIdentity(query: any, p: Profile, expected?: Info) {
  const u = query?.userinfo,
    general = query?.general;
  const authenticated = u?.id > 0 && !u.anon && typeof u.name === 'string';
  const wikiId = general?.wikiid || general?.server + general?.scriptpath;
  if (
    !general?.generator?.startsWith('MediaWiki') ||
    !wikiId ||
    !Array.isArray(u?.rights) ||
    !u.rights.includes('read') ||
    authenticated !== (p.auth !== 'anonymous') ||
    (p.username && u.name !== p.username) ||
    (p.wikiId && p.wikiId !== wikiId) ||
    (expected && ((authenticated && expected.username !== u.name) || expected.wikiId !== wikiId))
  ) {
    throw new Error('Cannot verify the wiki, account, or read access. Check the API and credentials.');
  }
  return { wikiId, authenticated, username: authenticated ? u.name : null, rights: u.rights as string[] };
}

export async function connect(site: string, config: Profile, secret?: string, http: typeof fetch = fetch) {
  const api = endpoint(config.apiUrl);
  if (config.auth !== 'anonymous' && (!secret || /[\0\r\n]/.test(secret)))
    throw new Error('Missing credential.');
  if (config.auth === 'oauth' && !/^[a-z0-9._~+/=-]+$/i.test(secret))
    throw new Error('Supply only the access token, without the Bearer prefix.');
  const jar = new CookieJar();
  let info: Info;
  async function send(params: Params, file?: Attachment, login = false) {
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': agent };
    if (config.auth === 'oauth') headers.Authorization = 'Bearer ' + secret;
    if (config.auth === 'bot') {
      const cookie = await jar.getCookieString(api);
      if (cookie) headers.Cookie = cookie;
    }
    const fields: Params = { ...params, format: 'json', formatversion: 2, maxlag: 5, uselang: 'en' };
    if (!login && config.auth !== 'anonymous') {
      fields.assert = 'user';
      if (info?.username || config.username) fields.assertuser = info?.username || config.username;
    }
    const body = file ? new FormData() : new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'token') continue;
      if (typeof v !== 'string' && typeof v !== 'number') throw new Error('Invalid API parameter.');
      body.append(k, String(v));
    }
    if (file && body instanceof FormData)
      body.append(file.field, new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.filename);
    if (params.token) body.append('token', String(params.token));
    const parent = signals.getStore();
    const timeout = AbortSignal.timeout(file ? 60000 : 20000);
    let res: Response, data: any;
    try {
      res = await http(api, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: parent ? AbortSignal.any([timeout, parent]) : timeout,
      });
      if (res.ok && config.auth === 'bot') {
        for (const cookie of res.headers.getSetCookie())
          await jar.setCookie(cookie, api, { ignoreError: true });
      }
    } catch {
      throw new Error(
        'Request interrupted, timed out, or redirected. Verify the endpoint and check history before retrying any write.',
      );
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error('Wiki returned HTTP ' + res.status + '.');
    }
    try {
      data = JSON.parse(await limitedText(res));
    } catch {
      throw new Error('Unreadable or oversized API response. Verify the endpoint and query size.');
    }
    if (!data || typeof data !== 'object' || data.error || data.errors)
      throw new Error(
        'MediaWiki API error: ' + errorCode(data?.error?.code ?? data?.errors?.[0]?.code, secret),
      );
    if (data.warnings && !['query', 'paraminfo'].includes(String(params.action)))
      throw new Error('MediaWiki returned a warning. Check the result before proceeding.');
    return data;
  }
  if (config.auth === 'bot') {
    const token = (await send({ action: 'query', meta: 'tokens', type: 'login' }, undefined, true)).query
      ?.tokens?.logintoken;
    if (typeof token !== 'string' || !token) throw new Error('Login token not available.');
    const res = await send(
      { action: 'login', lgname: config.botLogin, lgpassword: secret, lgtoken: token },
      undefined,
      true,
    );
    if (res.login?.result !== 'Success')
      throw new Error('Bot login failed. Check the bot password and login name.');
  }
  const identity = { action: 'query', meta: 'siteinfo|userinfo', uiprop: 'rights', siprop: 'general' };
  const { query } = await send({ ...identity, siprop: 'general|namespaces|extensions' });
  const authInfo = checkIdentity(query, config);
  const { namespaces, general } = query;
  if (!namespaces?.[0] || typeof general.sitename !== 'string')
    throw new Error('Missing wiki namespace or site information.');
  const extensions = (query.extensions ?? []).map((e) => e.name).filter((n) => typeof n === 'string');
  const schema = await send({ action: 'paraminfo', modules: probe.join('|') });
  const modules: string[] = (schema.paraminfo?.modules ?? [])
    .filter((m) => !m.missing)
    .map((m) => m.path ?? m.name)
    .filter((n) => probe.includes(n));
  if (!modules.includes('query')) throw new Error('Action API capabilities are unavailable.');
  const translationNamespace = Object.values<Namespace>(namespaces).find(
    (n) => n.canonical === 'Translations' || n.name === 'Translations',
  )?.id;
  const { sitename, lang, generator, articlepath, scriptpath } = general;
  info = {
    ...authInfo,
    host: new URL(api).host,
    modules,
    extensions,
    namespaces,
    translationNamespace,
    general: { sitename, lang, generator, articlepath, scriptpath },
  };
  async function auth(): Promise<Info> {
    const current = checkIdentity((await send(identity)).query, config, info);
    return { ...info, ...current };
  }
  async function checkTag(current: Info) {
    if (!config.tag) return;
    if (!current.rights.includes('applychangetags')) throw new Error('Missing applychangetags permission.');
    let next: Params = {};
    for (let i = 0; i < 10; i++) {
      const r = await send({
        action: 'query',
        list: 'tags',
        tgprop: 'source|active',
        tglimit: 'max',
        ...next,
      });
      if (r.query?.tags?.some((t) => t.name === config.tag && t.active && t.source?.includes('manual')))
        return;
      if (typeof r.continue?.tgcontinue !== 'string') break;
      next = { continue: r.continue.continue, tgcontinue: r.continue.tgcontinue };
    }
    throw new Error('The configured tag is not active and manually applicable.');
  }
  if (config.mode !== 'read') await checkTag(info);
  const request = async (params: Params) => {
    if (!reads.includes(String(params.action)) || 'token' in params || String(params.meta).includes('tokens'))
      throw new Error('Unsupported read operation.');
    return send(params);
  };
  async function post(params: Params, tokenType = 'csrf', file?: Attachment) {
    const action = String(params.action);
    if (
      !info.authenticated ||
      !allowedAction(config.mode, action) ||
      !modules.includes(action) ||
      'token' in params ||
      (params.tags && params.tags !== config.tag) ||
      (action === 'tag' && (!config.tag || params.add !== config.tag)) ||
      (file && !['upload', 'import'].includes(action))
    )
      throw new Error('Write unavailable under this site policy.');
    const expectedType =
      action === 'shortenurl' ? 'none' : ['patrol', 'rollback'].includes(action) ? action : 'csrf';
    if (tokenType !== expectedType) throw new Error('Incorrect API token type.');
    if (params.tags) await checkTag(await auth());
    let token: string;
    if (tokenType !== 'none') {
      token = (await send({ action: 'query', meta: 'tokens', type: tokenType })).query?.tokens?.[
        tokenType + 'token'
      ];
      if (!token || typeof token !== 'string' || token === '+\\')
        throw new Error('A write token is unavailable.');
    }
    return send(token ? { ...params, token } : params, file);
  }
  function attributed(reason: string) {
    const text = [reason.trim(), config.summarySuffix].filter(Boolean).join(' ');
    if (!text || /[\0-\x1f\x7f]/.test(text) || Buffer.byteLength(text) > 500)
      throw new Error('Use a single-line reason within 500 bytes, including the configured suffix.');
    return text;
  }
  return { site, config, info, request, auth, post, attributed };
}
export type Connection = Awaited<ReturnType<typeof connect>>;
