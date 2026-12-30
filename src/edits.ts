import { randomBytes } from 'node:crypto';

const reviewTTL = 10 * 60_000;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const suffix = /\/([a-z][a-z0-9-]{1,34})$/i;

function guardTarget(w, kind, title, ns, hasLanguage) {
  const { config, info } = w;
  const namespace = info.namespaces[ns];
  if (
    !namespace ||
    !Number.isSafeInteger(ns) ||
    ns < 0 ||
    [8, 9].includes(ns) ||
    /^(?:Module|MediaWiki|Gadget|Gadget definition)(?: talk)?$/i.test(
      namespace.canonical ?? namespace.name,
    ) ||
    /\.(?:js|css|json|lua)$/i.test(title) ||
    (config.editNamespaces && !config.editNamespaces.includes(ns))
  ) {
    throw new Error('The title or namespace is outside the local editing policy.');
  }
  if (ns === info.translationNamespace || kind === 'translation') {
    const unit = title.replace(suffix, '');
    if (
      kind !== 'translation' ||
      ns !== info.translationNamespace ||
      !hasLanguage ||
      !info.modules.includes('query+messagecollection') ||
      !info.rights.includes('translate') ||
      !/^[^:]+:.+\/(?:[1-9]\d*|Page display title)$/.test(unit)
    ) {
      throw new Error('Translation edits require a valid unit title and translation rights.');
    }
  } else if (hasLanguage && info.translationNamespace) {
    throw new Error('Possible generated language page. Edit the translation units instead.');
  }
}

// Count occurrences, including duplicates. The check is conservative and does
// not try to round-trip Wikitext through a parser or rewrite its whitespace.
function overlap(before, after) {
  const counts = new Map();
  for (const token of before) counts.set(token, (counts.get(token) ?? 0) + 1);
  let matched = 0;
  for (const token of after) {
    const n = counts.get(token);
    if (n) {
      counts.set(token, n - 1);
      matched++;
    }
  }
  return matched;
}

function guardChange(source, text, kind) {
  if (source === text) throw new Error('The proposed edit is unchanged.');
  const before = source.split('\n');
  const after = text.split('\n');
  if (after.length < before.length) throw new Error('Line loss detected. Inspect the raw source.');
  const tokens =
    /<!--\s*T:\d+\s*-->|<\/?(?:translate|tvar|languages)\b[^>]*>|(?<!\{)\{\{(?!\{)[^{}|\n]*|\}\}/gi;
  const required = source.match(tokens) ?? [];
  if (overlap(required, text.match(tokens) ?? []) !== required.length) {
    throw new Error('A template or translation marker disappeared. Inspect the raw source.');
  }
  const compact = (line) => line.replace(/\s+/gu, '');
  const a = before.map(compact);
  const b = after.map(compact);
  const spaced = overlap(a, b) - overlap(before, after);
  const old = a.join('');
  const next = b.join('');
  const spaces = source.match(/\s+/gu) ?? [];
  const rewritten = old === next ? spaces.length - overlap(spaces, text.match(/\s+/gu) ?? []) : 0;
  if (
    (spaced >= 3 && spaced >= before.length * 0.2) ||
    (rewritten >= 3 && rewritten >= spaces.length * 0.2)
  ) {
    throw new Error('Widespread whitespace normalization detected.');
  }
  if (!source.trim() || (kind === 'translation' && source.length <= 1024 && text.length <= 2048)) return;
  // Sample the old text, then slide across the new text one character at
  // a time so a short insertion near the start cannot shift all matches.
  const width = old.length < 8 ? 1 : old.length < 40 ? 2 : 4;
  function* chunks(s, step) {
    for (let i = 0; i <= s.length - width; i += step) yield s.slice(i, i + width);
  }
  const step = Math.max(width, Math.ceil(old.length / 50000));
  const total = Math.floor((old.length - width) / step) + 1;
  if (next.length < old.length / 2 || overlap(chunks(old, step), chunks(next, 1)) < total * 0.45) {
    throw new Error('Possible whole-page replacement. Prepare a targeted change.');
  }
}

function pageFrom(query, title) {
  const canonical = query?.normalized?.find((n) => n.from === title)?.to ?? title;
  const page = query?.pages?.[0];
  if (query?.pages?.length !== 1 || query.redirects?.length || page?.invalid || page?.title !== canonical) {
    throw new Error('Could not verify the local page identity.');
  }
  return page;
}

export function createEdits(
  w: import('./api.js').Connection & ReturnType<typeof import('./wiki.js').createWiki>,
) {
  const { request, readPage, compare, preview, site, config } = w;
  async function write(draft) {
    const { title, text, summary, baseRevisionId } = draft;
    return w.post({
      action: 'edit',
      title,
      text,
      summary,
      watchlist: 'nochange',
      notminor: 1,
      ...(config.tag ? { tags: config.tag } : {}),
      ...(baseRevisionId
        ? { baserevid: baseRevisionId, nocreate: 1 }
        : { createonly: 1, contentmodel: 'wikitext' }),
    });
  }
  const reviews = new Map();
  let languages;

  async function hasLanguageSuffix(title) {
    const code = suffix.exec(title)?.[1].toLowerCase();
    if (!code || !w.info.translationNamespace) return false;
    // Use this wiki's list, not the length of a subpage name (e.g. /doc).
    if (!languages) {
      const { query } = await request({ action: 'query', meta: 'siteinfo', siprop: 'languages' });
      const rows = query?.languages;
      if (!Array.isArray(rows) || !rows.length || !rows.every((row) => typeof row?.code === 'string')) {
        throw new Error('Could not verify the wiki language list.');
      }
      languages = new Set(rows.map((row) => row.code.toLowerCase()));
    }
    return languages.has(code);
  }

  async function getBase({ title, baseRevisionId, kind }) {
    if (baseRevisionId === 0) {
      const { query } = await request({ action: 'query', prop: 'info', titles: title });
      const page = pageFrom(query, title);
      if (!page.missing || page.pageid != null || page.known) throw new Error('Expected a missing page.');
      if (page.contentmodel !== 'wikitext') throw new Error('Expected a new wikitext page.');
      guardTarget(w, kind, page.title, page.ns, await hasLanguageSuffix(page.title));
      return { title: page.title, namespace: page.ns, pageId: null, source: '' };
    }
    const page = await readPage({ title });
    if (
      !positive(page.pageId) ||
      page.revisionId !== baseRevisionId ||
      page.currentRevisionId !== baseRevisionId
    ) {
      throw new Error('Revision changed. Read the latest revision before preparing a new draft.');
    }
    if (page.contentModel !== 'wikitext') throw new Error('Expected a wikitext page.');
    guardTarget(w, kind, page.title, page.namespace, await hasLanguageSuffix(page.title));
    return page;
  }

  async function prepare({ title, text, summary, baseRevisionId, kind }) {
    if (
      !['create', 'edit', 'translation'].includes(kind) ||
      !Number.isSafeInteger(baseRevisionId) ||
      baseRevisionId < 0 ||
      (kind !== 'translation' && (baseRevisionId === 0) !== (kind === 'create'))
    ) {
      throw new Error('Use baseRevisionId 0 for creation or the positive current revision for edits.');
    }
    if (
      typeof title !== 'string' ||
      !title.trim() ||
      !title.isWellFormed() ||
      /[|#\x00-\x1f\x7f]/u.test(title)
    ) {
      throw new Error('Expected one local page title.');
    }
    if (
      typeof summary !== 'string' ||
      !summary.trim() ||
      !summary.isWellFormed() ||
      /[\x00-\x1f\x7f]/u.test(summary) ||
      Buffer.byteLength(summary) > 500
    ) {
      throw new Error('Provide a single-line summary up to 500 UTF-8 bytes.');
    }
    if (typeof text !== 'string' || !text.trim() || !text.isWellFormed() || /[\0\r]/u.test(text)) {
      throw new Error('Expected nonempty Unicode Wikitext with LF line endings.');
    }
    const base = await getBase({ title: title.normalize('NFC').trim(), baseRevisionId, kind });
    const { pageId, namespace } = base;
    title = base.title;
    guardChange(base.source, text, kind);
    const parsed = await preview({ title, text, ...(baseRevisionId ? { baseRevisionId } : {}) });
    if (parsed.title !== title || typeof parsed.html !== 'string') throw new Error('Invalid preview.');
    let diffHtml;
    if (baseRevisionId) {
      const diff = await compare({ title, text, baseRevisionId });
      if (diff.pageId !== pageId || diff.title !== title || diff.baseRevisionId !== baseRevisionId) {
        throw new Error('Diff does not match the base revision.');
      }
      diffHtml = diff.diffHtml;
    } else {
      const result = await request({
        action: 'compare',
        fromslots: 'main',
        'fromtext-main': '',
        'fromcontentmodel-main': 'wikitext',
        toslots: 'main',
        'totext-main': text,
        'tocontentmodel-main': 'wikitext',
        prop: 'diff',
      });
      diffHtml = result.compare?.body;
    }
    if (typeof diffHtml !== 'string' || !diffHtml.trim()) throw new Error('No reviewable diff returned.');

    const reviewId = randomBytes(24).toString('base64url');
    const expires = Date.now() + reviewTTL;
    const timer = setTimeout(() => reviews.delete(reviewId), reviewTTL).unref();
    const fields = { title, namespace, baseRevisionId, kind, summary: w.attributed(summary) };
    if (reviews.size >= 12) {
      const oldest = reviews.keys().next().value;
      clearTimeout(reviews.get(oldest).timer);
      reviews.delete(oldest);
    }
    reviews.set(reviewId, { timer, expires, pageId, draft: { ...fields, text } });
    return {
      ...fields,
      site,
      pageId,
      reviewId,
      expiresAt: new Date(expires).toISOString(),
      diffHtml,
      preview: parsed,
      tag: config.tag ?? null,
    };
  }

  async function verify(draft, pageId, revisionId) {
    const { title, namespace, baseRevisionId } = draft;
    const { query } = await request({
      action: 'query',
      titles: title,
      prop: 'info|revisions',
      rvslots: 'main',
      rvstartid: revisionId,
      rvendid: revisionId,
      rvlimit: 1,
      rvprop: 'ids|timestamp|contentmodel|content|tags',
    });
    const page = pageFrom(query, title);
    const rev = page.revisions?.[0];
    const main = rev?.slots?.main;
    if (
      page.ns !== namespace ||
      !positive(page.pageid) ||
      (pageId && page.pageid !== pageId) ||
      page.lastrevid !== revisionId ||
      rev?.revid !== revisionId ||
      rev.parentid !== baseRevisionId ||
      main?.contentmodel !== 'wikitext' ||
      main.content !== draft.text
    ) {
      throw new Error('Saved revision, page identity or source differs from the reviewed draft.');
    }
    if (config.tag && (!Array.isArray(rev.tags) || !rev.tags.includes(config.tag))) {
      throw new Error('The configured change tag was not verified.');
    }
    const { parse } = await request({
      action: 'parse',
      oldid: revisionId,
      prop: 'text|revid|parsewarnings|categories|templates|links|images',
    });
    if (
      parse?.title !== title ||
      parse.pageid !== page.pageid ||
      parse.revid !== revisionId ||
      typeof parse.text !== 'string'
    ) {
      throw new Error('The rendered revision could not be verified.');
    }
    return {
      saved: true,
      verified: true,
      site,
      title,
      namespace,
      pageId: page.pageid,
      revisionId,
      baseRevisionId,
      kind: draft.kind,
      timestamp: rev.timestamp,
      tags: rev.tags,
      rendered: {
        html: parse.text,
        parseWarnings: parse.parsewarnings ?? [],
        categories: parse.categories ?? [],
        templates: parse.templates ?? [],
        links: parse.links ?? [],
        images: parse.images ?? [],
      },
    };
  }

  async function commit({ reviewId }) {
    // Consume before the first await. Concurrent calls and failures cannot replay a write.
    const review = reviews.get(reviewId);
    if (!review) throw new Error('Unknown, expired or consumed review ID. Prepare again.');
    reviews.delete(reviewId);
    clearTimeout(review.timer);
    const { draft, pageId, expires } = review;
    if (Date.now() >= expires) throw new Error('Review expired. Prepare again.');
    const base = await getBase(draft);
    if (base.title !== draft.title || base.namespace !== draft.namespace || base.pageId !== pageId) {
      throw new Error('Page identity changed. Prepare again.');
    }
    if (Date.now() >= expires) throw new Error('Review expired. Prepare again.');

    const current = await w.auth();
    if (
      !current.rights.includes('edit') ||
      (draft.kind === 'translation' && !current.rights.includes('translate')) ||
      (draft.baseRevisionId === 0 &&
        !current.rights.includes(draft.namespace % 2 === 1 ? 'createtalk' : 'createpage'))
    )
      throw new Error('Missing edit, translation or page creation rights.');
    if (Date.now() >= expires) throw new Error('Review expired. Prepare again.');
    let edit;
    try {
      ({ edit } = await write({ ...draft }));
    } catch (error) {
      throw new Error(`WRITE_UNCERTAIN · Check page history before any retry. ${error.message}`);
    }
    const id = edit?.newrevid;
    if (edit?.result !== 'Success' || !positive(id) || id === draft.baseRevisionId || edit.nochange) {
      throw new Error(
        `WRITE_UNCERTAIN · Check page history before any retry. Revision ${positive(id) ? id : 'unknown'}.`,
      );
    }
    try {
      if (
        (edit.pageid !== undefined && !positive(edit.pageid)) ||
        (pageId && edit.pageid && edit.pageid !== pageId) ||
        (edit.title !== undefined && edit.title !== draft.title)
      )
        throw new Error('Unexpected write response.');
      return await verify(draft, pageId ?? edit.pageid, id);
    } catch (error) {
      throw new Error(`SAVED_UNVERIFIED · Revision ${id} was saved. Do not retry. ${error.message}`);
    }
  }

  return { prepare, commit };
}
