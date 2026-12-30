// Each relationship has its own continuation parameter. Never merge caller-
// supplied objects into API parameters, even when resuming a query.
const relationships = new Map([
  ['backlinks', ['list', 'bl']],
  ['embeddedin', ['list', 'ei']],
  ['imageusage', ['list', 'iu']],
  ['categorymembers', ['list', 'cm']],
  ['links', ['prop', 'pl']],
  ['images', ['prop', 'im']],
  ['templates', ['prop', 'tl']],
  ['categories', ['prop', 'cl']],
]);

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function titleOf(title) {
  if (typeof title !== 'string' || !title.trim() || /[|#\x00-\x1f\x7f]/u.test(title)) {
    throw new Error('Expected one local page title without a fragment.');
  }
  return title.normalize('NFC').trim();
}

export function pagination(context, parameter, limit: number, cursor?: string, max = 50) {
  if (!validId(limit) || limit > max) throw new Error('Limit must be 1–' + max + '.');
  const key = JSON.stringify(context);
  const params: Record<string, string> = {};
  if (cursor !== undefined) {
    try {
      if (typeof cursor !== 'string' || cursor.length > 8192 || !/^[\w-]+$/u.test(cursor)) throw new Error();
      const values = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (
        !Array.isArray(values) ||
        values.length !== 3 ||
        values[0] !== key ||
        !values.slice(1).every((v) => typeof v === 'string' && !v.includes('\0'))
      )
        throw new Error();
      params[parameter] = values[1];
      params.continue = values[2];
    } catch {
      throw new Error('Invalid cursor or query changed. Restart pagination.');
    }
  }
  function next(response) {
    const c = response.continue;
    if (!c) return null;
    if (typeof c.continue !== 'string' || !['string', 'number'].includes(typeof c[parameter])) {
      throw new Error('Unexpected MediaWiki continuation.');
    }
    const token = Buffer.from(JSON.stringify([key, String(c[parameter]), c.continue])).toString('base64url');
    if (token.length > 8192 || token === cursor) throw new Error('Unusable MediaWiki continuation.');
    return token;
  }
  return { params, next };
}

function checkedPage(query, title) {
  const page = query?.pages?.[0];
  const canonical = query?.normalized?.find((item) => item.from === title)?.to ?? title;
  if (
    !page ||
    query.pages.length !== 1 ||
    query.redirects?.length ||
    page.missing ||
    page.invalid ||
    page.title !== canonical ||
    !validId(page.pageid) ||
    !Number.isSafeInteger(page.ns) ||
    page.ns < 0
  ) {
    throw new Error('Missing or unexpected page in query result.');
  }
  return page;
}

export function createInspect({ request, site }) {
  async function dependencies({ title, kind, limit = 20, cursor }) {
    title = titleOf(title);
    if (!relationships.has(kind)) throw new Error('Unsupported dependency kind.');
    const [mode, prefix] = relationships.get(kind);
    const paging = pagination([site, title, kind], prefix + 'continue', limit, cursor);
    const response = await request({
      action: 'query',
      [mode]: kind,
      [mode === 'list' ? prefix + 'title' : 'titles']: title,
      [prefix + 'limit']: limit,
      ...paging.params,
    });
    const data = mode === 'list' ? response.query : checkedPage(response.query, title);
    const results = data?.[kind] ?? (mode === 'prop' ? [] : null);
    if (!Array.isArray(results) || results.some((r) => typeof r?.title !== 'string')) {
      throw new Error('Unexpected dependency list.');
    }
    return { title: mode === 'list' ? title : data.title, kind, results, nextCursor: paging.next(response) };
  }

  async function verifyPage({ title, revisionId }) {
    title = titleOf(title);
    if (revisionId !== undefined && !validId(revisionId)) throw new Error('Expected a positive revision ID.');
    const { query } = await request({
      action: 'query',
      prop: 'info|revisions',
      titles: title,
      rvlimit: 1,
      rvprop: 'ids|timestamp|comment|tags|user',
    });
    const page = checkedPage(query, title);
    const rev = page.revisions?.[0];
    if (
      !validId(page.lastrevid) ||
      rev?.revid !== page.lastrevid ||
      (revisionId !== undefined && revisionId !== rev.revid)
    ) {
      throw new Error('Unexpected current revision. Read the page again.');
    }
    if (!Array.isArray(rev.tags) || !rev.timestamp) throw new Error('Revision metadata unavailable.');
    const { parse } = await request({
      action: 'parse',
      oldid: rev.revid,
      prop: 'text|revid|parsewarnings|categories|templates|links|images',
    });
    if (
      parse?.revid !== rev.revid ||
      parse.pageid !== page.pageid ||
      parse.title !== page.title ||
      typeof parse.text !== 'string'
    )
      throw new Error('Rendered page does not match the revision.');
    const latest = await request({ action: 'query', prop: 'info', titles: page.title });
    const current = checkedPage(latest.query, page.title);
    if (current.pageid !== page.pageid || current.lastrevid !== rev.revid) {
      throw new Error('Revision changed during verification. Read the page again.');
    }
    return {
      title: page.title,
      namespace: page.ns,
      pageId: page.pageid,
      revisionId: rev.revid,
      timestamp: rev.timestamp,
      user: rev.user ?? null,
      tags: rev.tags,
      comment: rev.comment ?? null,
      html: parse.text,
      parseWarnings: parse.parsewarnings ?? [],
      categories: parse.categories ?? [],
      templates: parse.templates ?? [],
      links: parse.links ?? [],
      images: parse.images ?? [],
    };
  }

  return { dependencies, verifyPage };
}
