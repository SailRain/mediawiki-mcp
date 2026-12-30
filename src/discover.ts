import { endpoint } from './config.js';

export const agent = 'MediaWikiMCPWorkbench/1.0 (https://github.com/SailRain/mediawiki-mcp)';
export async function limitedText(res: Response, limit = 16 * 1024 * 1024) {
  const stream = res.body?.getReader();
  if (!stream) throw new Error('Missing HTTP response body.');
  const decoder = new TextDecoder();
  let raw = '',
    size = 0;
  while (true) {
    const { done, value } = await stream.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await stream.cancel();
      throw new Error('Wiki response exceeded the size limit. Use a smaller query.');
    }
    raw += decoder.decode(value, { stream: true });
  }
  return raw + decoder.decode();
}

// Discovery is anonymous. Never send credentials to a URL found in page content.
export async function discover(address: string, http: typeof fetch = fetch): Promise<string> {
  const url = new URL(endpoint(address, false));
  if (url.pathname.endsWith('/api.php')) return endpoint(address);
  const candidates = new Set<string>();
  const opts: RequestInit = { redirect: 'error', headers: { 'User-Agent': agent } };
  try {
    const res = await http(url, { ...opts, signal: AbortSignal.timeout(5000) });
    const html = await limitedText(res, 2 * 1024 * 1024);
    for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
      if (!/\brel\s*=\s*["']EditURI["']/i.test(tag)) continue;
      const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
      if (!href) continue;
      const api = new URL(href, url);
      if (api.origin === url.origin && !api.username && !api.password && api.pathname.endsWith('/api.php'))
        candidates.add(api.origin + api.pathname);
    }
  } catch {
    /* Some private sites return a login page or redirect. */
  }
  const prefix = url.pathname.replace(/\/index\.php$|\/$/i, '');
  for (const path of [prefix + '/api.php', '/w/api.php', '/api.php']) candidates.add(url.origin + path);
  for (const raw of [...candidates].slice(0, 5)) {
    try {
      const api = endpoint(raw);
      const res = await http(api + '?action=query&meta=siteinfo&siprop=general&format=json&formatversion=2', {
        ...opts,
        signal: AbortSignal.timeout(5000),
      });
      const json = JSON.parse(await limitedText(res, 1024 * 1024));
      if (json?.query?.general?.generator?.startsWith('MediaWiki') || json?.error?.code === 'readapidenied')
        return api;
    } catch {
      /* Only try the finite list of same-origin candidates. */
    }
  }
  throw new Error(
    'Could not find the API. Look up the exact api.php URL on Special:Version and enter it directly.',
  );
}
