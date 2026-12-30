// Only Action API query, parse and compare are used. Authentication, origin
// checks and API error handling belong to the injected request function.
const positiveId = (n) => Number.isSafeInteger(n) && n > 0;

function pageTitle(value) {
  // No multi-title query, alternate separator, or silently discarded fragment.
  if (typeof value !== 'string' || !value.trim() || /[|#\x00-\x1f\x7f]/u.test(value)) {
    throw new Error('Provide a single page title without a section fragment.');
  }
  return value.normalize('NFC').trim();
}

function checkText(text) {
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) {
    throw new Error('Expected a valid Unicode string for text.');
  }
}

function checkRevision(id) {
  if (!positiveId(id)) throw new Error('Expected a positive integer revision ID.');
}

function singlePage(query, title) {
  if (!Array.isArray(query?.pages) || query.pages.length !== 1 || query.redirects?.length) {
    throw new Error('Expected one local page without redirect resolution.');
  }
  const page = query.pages[0];
  if (page.invalid || page.missing) throw new Error('Page is invalid or does not exist.');
  // Namespace aliases and first-letter capitalization are site-specific.
  const canonical = query.normalized?.find((n) => n.from === title)?.to ?? title;
  if (
    page.title !== canonical ||
    !positiveId(page.pageid) ||
    !positiveId(page.lastrevid) ||
    !Number.isSafeInteger(page.ns) ||
    page.ns < 0
  ) {
    throw new Error('Page identity or current revision could not be verified.');
  }
  return page;
}

export function createWiki(request: import('./api.js').Connection['request']) {
  async function readPage({ title, revisionId }: { title: string; revisionId?: number }) {
    title = pageTitle(title);
    if (revisionId !== undefined) checkRevision(revisionId);
    // Bound both ends by the same ID *within this title*. A bare revids
    // request could otherwise return a different page's private source.
    const { query } = await request({
      action: 'query',
      prop: 'info|revisions',
      titles: title,
      rvslots: 'main',
      rvprop: 'ids|timestamp|contentmodel|content',
      ...(revisionId === undefined ? {} : { rvstartid: revisionId, rvendid: revisionId, rvlimit: 1 }),
    });
    const page = singlePage(query, title);
    const rev = page.revisions?.[0];
    if (rev?.revid !== (revisionId ?? page.lastrevid)) {
      throw new Error('Revision unavailable for this page. Check the title and revision ID.');
    }
    const main = rev.slots?.main;
    if (
      rev.texthidden ||
      main?.texthidden ||
      typeof main?.content !== 'string' ||
      !main.contentmodel ||
      !rev.timestamp
    ) {
      throw new Error('Revision source or metadata is unavailable.');
    }
    return {
      title: page.title,
      namespace: page.ns,
      pageId: page.pageid,
      currentRevisionId: page.lastrevid,
      redirect: Boolean(page.redirect),
      revisionId: rev.revid,
      timestamp: rev.timestamp,
      contentModel: main.contentmodel,
      contentFormat: main.contentformat ?? null,
      source: main.content,
    };
  }

  async function searchPages({ query, namespaces = [0], limit = 10, offset = 0 }) {
    if (typeof query !== 'string' || !query.trim()) throw new Error('Provide a search query.');
    if (
      !Array.isArray(namespaces) ||
      !namespaces.length ||
      !namespaces.every((n) => Number.isSafeInteger(n) && n >= 0)
    ) {
      throw new Error('Provide an array of nonnegative namespace IDs.');
    }
    if (!positiveId(limit) || limit > 50 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Use an integer limit of 1–50 and a nonnegative integer offset.');
    }
    const response = await request({
      action: 'query',
      list: 'search',
      srsearch: query,
      srnamespace: namespaces.join('|'),
      srprop: 'snippet|timestamp|size',
      srinfo: 'totalhits',
      srlimit: limit,
      sroffset: offset,
    });
    if (!Array.isArray(response.query?.search)) throw new Error('Missing search results.');
    return {
      totalHits: response.query.searchinfo?.totalhits ?? null,
      nextOffset: response.continue?.sroffset ?? null,
      results: response.query.search.map((hit) => ({
        title: hit.title,
        namespace: hit.ns,
        pageId: hit.pageid,
        snippet: hit.snippet ?? '',
        timestamp: hit.timestamp,
        size: hit.size,
      })),
    };
  }

  async function checkBase(title, id) {
    checkRevision(id);
    const { query } = await request({ action: 'query', prop: 'info', titles: title });
    const page = singlePage(query, title);
    if (page.lastrevid !== id) {
      throw new Error(`Revision changed. Current revision is ${page.lastrevid}. Read the page again.`);
    }
    if (page.contentmodel !== 'wikitext') throw new Error('Expected a wikitext page.');
    return page;
  }

  async function preview({
    title,
    text,
    baseRevisionId,
  }: {
    title: string;
    text: string;
    baseRevisionId?: number;
  }) {
    title = pageTitle(title);
    checkText(text);
    const base = baseRevisionId === undefined ? null : await checkBase(title, baseRevisionId);
    const { parse } = await request({
      action: 'parse',
      title: base?.title ?? title,
      text,
      contentmodel: 'wikitext',
      preview: 1,
      ...(base ? { revid: baseRevisionId } : {}),
      prop: 'text|parsewarnings|categories|templates|links|images',
    });
    if (typeof parse?.text !== 'string' || !parse.title || (base && parse.title !== base.title)) {
      throw new Error('Preview is missing or does not match the requested page.');
    }
    return {
      title: parse.title,
      baseRevisionId: baseRevisionId ?? null,
      html: parse.text,
      parseWarnings: parse.parsewarnings ?? [],
      categories: parse.categories ?? [],
      templates: parse.templates ?? [],
      links: parse.links ?? [],
      images: parse.images ?? [],
    };
  }

  async function compare({ title, text, baseRevisionId }) {
    title = pageTitle(title);
    checkText(text);
    const base = await checkBase(title, baseRevisionId);
    // Override only main on the same revision so other slots remain intact.
    const { compare: diff } = await request({
      action: 'compare',
      fromrev: baseRevisionId,
      torev: baseRevisionId,
      toslots: 'main',
      'totext-main': text,
      prop: 'diff|ids|title',
    });
    if (
      diff?.fromrevid !== baseRevisionId ||
      diff.fromid !== base.pageid ||
      diff.fromtitle !== base.title ||
      typeof diff.body !== 'string'
    ) {
      throw new Error('Diff is missing or does not match the requested page and revision.');
    }
    // A concurrent change during the diff request also invalidates the result.
    await checkBase(base.title, baseRevisionId);
    return {
      title: base.title,
      pageId: base.pageid,
      namespace: base.ns,
      baseRevisionId,
      diffHtml: diff.body,
      changed: diff.body !== '',
    };
  }

  return { readPage, searchPages, preview, compare };
}
