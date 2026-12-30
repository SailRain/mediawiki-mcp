import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pagination } from './inspect.js';
import type { Connection } from './api.js';
import type { createWiki } from './wiki.js';

const title = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[^|#\x00-\x1f\x7f]+$/u);
const revision = z.number().int().positive();
const markInput = z.strictObject({
  title,
  baseRevisionId: revision,
  noFuzzyUnits: z
    .array(z.string().regex(/^[1-9]\d{0,17}$/))
    .max(1000)
    .optional()
    .describe('Existing unit IDs to keep current across ALL languages. Omit unless explicitly requested.'),
  transclusion: z.boolean().optional(),
  translateTitle: z.boolean().optional(),
});
const translationInput = z.strictObject({
  title,
  language: z.string().regex(/^[a-z][a-z0-9-]{0,34}$/),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).max(8192).optional(),
});
const approval = z.strictObject({
  reviewId: z.string().uuid(),
  reviewed: z.literal(true),
  acknowledgeAttributionLimit: z
    .literal(true)
    .describe('Marking lacks a general reason field. Review the separate tagging policy first.'),
});
const lifetime = 600_000;
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
const normalized = (s: string) => s.normalize('NFC').replaceAll('_', ' ');

type Mark = z.infer<typeof markInput>;
type Wiki = Connection & ReturnType<typeof createWiki>;
type Page = Awaited<ReturnType<Wiki['readPage']>>;
type Review = {
  options: Mark;
  binding: string;
  pageId: number;
  namespace: number;
  head: number | null;
  expires: number;
};

function checkSource(w: Wiki, page: Page) {
  if (
    !positive(page.pageId) ||
    !positive(page.revisionId) ||
    !Number.isInteger(page.namespace) ||
    page.namespace < 0 ||
    page.redirect ||
    page.contentModel !== 'wikitext' ||
    page.namespace === w.info.translationNamespace ||
    /\/(?!doc$)(?:[a-z]{2,3}(?:-[a-z\d]+)*|simple)$/u.test(page.title)
  ) {
    throw new Error(
      'Expected an original Wikitext source page. Check the namespace, redirects and language suffix.',
    );
  }
}

function unit(w: Wiki, row: any, group: string, language: string) {
  // Translate supplies localized namespace names and unit identifiers.
  const rawTitle = title.safeParse(row?.title);
  const name = rawTitle.success ? normalized(rawTitle.data) : '';
  const separator = name.indexOf(':');
  const ns = w.info.namespaces[w.info.translationNamespace!];
  const block = name.slice(separator + 1, -(language.length + 1));
  const prefix = group.slice('page-'.length) + '/';
  if (
    separator < 1 ||
    ![ns?.name, ns?.canonical].some((n) => n && normalized(n) === name.slice(0, separator)) ||
    !name.endsWith('/' + language) ||
    !block.startsWith(prefix) ||
    block.length === prefix.length ||
    (row.targetLanguage && row.targetLanguage !== language) ||
    (row.primaryGroup && normalized(row.primaryGroup) !== group) ||
    typeof row.key !== 'string' ||
    typeof row.definition !== 'string' ||
    !(row.translation === null || typeof row.translation === 'string') ||
    !Array.isArray(row.tags)
  ) {
    throw new Error('Unexpected translation unit. Check source title, namespace and target language.');
  }
  const id = Number(row.properties?.revision);
  return {
    title: row.title,
    key: row.key,
    revisionId: positive(id) ? id : null,
    definition: row.definition,
    translation: row.translation,
    tags: row.tags,
    status: row.tags.includes('fuzzy')
      ? 'fuzzy'
      : (row.properties?.status ?? (row.translation === null ? 'untranslated' : 'translated')),
  };
}

async function translations(w: Wiki, args: z.infer<typeof translationInput>, site: string) {
  const { language, limit = 20, cursor } = args;
  if (!positive(w.info.translationNamespace) || !w.info.modules.includes('query+messagecollection')) {
    throw new Error('Translate message collections are unavailable on this wiki.');
  }
  const page = await w.readPage({ title: args.title });
  checkSource(w, page);
  const group = 'page-' + page.title;
  const paging = pagination([site, group, language, page.revisionId], 'mcoffset', limit, cursor);
  const response = await w.request({
    action: 'query',
    list: 'messagecollection',
    mcgroup: group,
    mclanguage: language,
    mcprop: 'definition|translation|tags|properties',
    mcfilter: '',
    mclimit: limit,
    ...paging.params,
  });
  const { messagecollection: rows, metadata } = response.query ?? {};
  if (!Array.isArray(rows) && !(rows === undefined && metadata?.resultsize === 0)) {
    throw new Error('Missing translation collection. Check whether the page is marked.');
  }
  const units = (rows ?? []).map((row) => unit(w, row, group, language));
  const nextCursor = paging.next(response);
  if (!nextCursor && metadata?.remaining > 0) throw new Error('Missing translation continuation.');
  // The extension updates language statistics independently of the unit collection.
  const stats = w.info.modules.includes('query+messagegroupstats')
    ? await w.request({ action: 'query', meta: 'messagegroupstats', mgsgroup: group })
    : null;
  const statistics =
    stats?.query?.messagegroupstats?.find((s) => (s.language ?? s.code) === language) ?? null;
  return {
    title: page.title,
    sourceRevisionId: page.revisionId,
    group,
    language,
    statistics,
    statisticsPending: Boolean(stats?.continue),
    workflowState: metadata?.state ?? null,
    totalUnits: metadata?.resultsize ?? null,
    units,
    nextCursor,
    note: 'Read the raw unit source before editing. The marked source and translation statistics may lag behind the current revision. Never edit generated language pages directly.',
  };
}

function sourceUnits(w: Wiki, page: Page): string[] {
  checkSource(w, page);
  if (w.config.editNamespaces && !w.config.editNamespaces.includes(page.namespace)) {
    throw new Error('Marking outside the configured edit namespaces is disabled.');
  }
  const ns = w.info.namespaces[page.namespace];
  if (
    [8, 9, 14].includes(page.namespace) ||
    /^Module(?: talk)?$/iu.test(ns?.canonical ?? '') ||
    /\.(?:js|css|lua|json)$/iu.test(page.title)
  )
    throw new Error('Unsupported marking target.');
  // Validate existing IDs only. The extension splits blocks and assigns new IDs.
  const source = page.source
    .replace(/<(nowiki|pre|syntaxhighlight|source|code)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '')
    .replace(/<!--(?!T:)[\s\S]*?-->/gu, '');
  const blocks = [...source.matchAll(/<translate(?:\s+[^>]*)?>([\s\S]*?)<\/translate\s*>/giu)];
  if (
    !blocks.some((m) => m[1].trim()) ||
    blocks.length !== (source.match(/<translate\b/giu) ?? []).length ||
    blocks.length !== (source.match(/<\/translate\s*>/giu) ?? []).length
  ) {
    throw new Error('Missing or malformed Translate source blocks.');
  }
  const ids = blocks.flatMap((m) => [...m[1].matchAll(/<!--T:([^<>]+?)-->/gu)].map((x) => x[1]));
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate translation unit IDs.');
  return ids;
}

async function logState(w: Wiki, page: Page) {
  const data = await w.request({
    action: 'query',
    list: 'logevents',
    letype: 'pagetranslation',
    letitle: page.title,
    lelimit: 10,
    leprop: 'ids|title|type|details|timestamp|user',
  });
  const events = data.query?.logevents;
  if (!Array.isArray(events)) throw new Error('Translation log unavailable.');
  const head = events[0]?.logid ?? null;
  for (const entry of events) {
    if (
      entry.actionhidden ||
      entry.type !== 'pagetranslation' ||
      entry.title !== page.title ||
      (entry.logpage > 0 && entry.logpage !== page.pageId) ||
      !positive(entry.logid)
    ) {
      throw new Error('Cannot verify the translation log.');
    }
    if (entry.action === 'unmark') return { head, marked: null, event: entry };
    if (entry.action === 'mark') {
      const marked = Number(entry.params?.revision);
      if (!positive(marked)) throw new Error('Last marked revision unavailable.');
      return { head, marked, event: entry };
    }
  }
  if (events.length || data.continue) throw new Error('Review the translation history manually.');
  return { head, marked: null, event: null };
}

async function render(w: Wiki, page: Page) {
  const { parse } = await w.request({
    action: 'parse',
    oldid: page.revisionId,
    prop: 'text|parsewarnings|revid',
  });
  if (
    parse?.title !== page.title ||
    parse.pageid !== page.pageId ||
    parse.revid !== page.revisionId ||
    typeof parse.text !== 'string'
  )
    throw new Error('Cannot verify the rendered source revision.');
  return { html: parse.text, parseWarnings: parse.parsewarnings ?? [] };
}

async function authorize(w: Wiki, site: string) {
  const a = await w.auth();
  if (
    w.config.mode === 'read' ||
    !a.authenticated ||
    !a.username ||
    a.username !== w.info.username ||
    a.wikiId !== w.info.wikiId ||
    !positive(w.info.translationNamespace) ||
    !a.modules.includes('markfortranslation') ||
    !['read', 'edit', 'pagetranslation'].every((right) => a.rights.includes(right))
  ) {
    throw new Error('Check the wiki, account and page translation permissions.');
  }
  const tag = w.config.tag;
  if (
    tag &&
    (!a.modules.includes('tag') || !['changetags', 'applychangetags'].every((r) => a.rights.includes(r)))
  ) {
    throw new Error('The configured change tag requires tag, changetags and applychangetags for marking.');
  }
  return JSON.stringify([site, w.config.apiUrl, a.wikiId, a.username, tag]);
}

// Only a successful, verified mark can reach this private helper. Never tag an
// unchanged source revision. It may belong to a different contributor.
async function tagMark(w: Wiki, page: Page, base: number, logId: number) {
  const tag = w.config.tag!;
  async function missing() {
    const { query } = await w.request({
      action: 'query',
      prop: 'info|revisions',
      titles: page.title,
      rvlimit: 1,
      rvprop: 'ids|user|timestamp|tags',
      list: 'logevents',
      leids: logId,
      leprop: 'ids|title|type|user|tags|details|timestamp',
    });
    const event = query?.logevents?.[0];
    const current = query?.pages?.[0];
    const rev = current?.revisions?.[0];
    if (
      query?.logevents?.length !== 1 ||
      query?.pages?.length !== 1 ||
      event?.logid !== logId ||
      event.title !== page.title ||
      event.type !== 'pagetranslation' ||
      event.action !== 'mark' ||
      event.user !== w.info.username ||
      !Array.isArray(event.tags) ||
      (event.logpage > 0 && event.logpage !== page.pageId) ||
      Number(event.params?.revision) !== page.revisionId ||
      current?.pageid !== page.pageId ||
      current.title !== page.title ||
      current.lastrevid !== page.revisionId ||
      rev?.revid !== page.revisionId
    ) {
      throw new Error('Translation log or page mismatch.');
    }
    const ids: Record<string, number> = {};
    if (!event.tags.includes(tag)) ids.logid = logId;
    if (page.revisionId !== base) {
      const elapsed = Math.abs(Date.parse(event.timestamp) - Date.parse(rev.timestamp));
      if (
        rev.parentid !== base ||
        rev.user !== w.info.username ||
        !Array.isArray(rev.tags) ||
        !Number.isFinite(elapsed) ||
        elapsed > 60_000
      )
        throw new Error('Cannot attribute the marked revision.');
      if (!rev.tags.includes(tag)) ids.revid = page.revisionId;
    }
    return ids;
  }
  const ids = await missing();
  const count = Object.keys(ids).length;
  if (count) {
    const result = await w.post({
      action: 'tag',
      ...ids,
      add: tag,
      tags: tag,
      reason: w.attributed('Attribute verified translation mark'),
    });
    if (
      !Array.isArray(result?.tag) ||
      result.tag.length !== count ||
      result.tag.some((row) => row.status !== 'success') ||
      Object.keys(await missing()).length
    ) {
      throw new Error('Could not verify tagging.');
    }
  }
  return { tag, verified: true, changed: count > 0, attributedNewRevision: page.revisionId !== base };
}

function attributionWarning(w: Wiki) {
  return w.config.tag
    ? 'Translate has no general reason field. After verification a separate request adds the configured tag to the mark log and any newly created source revision. Check attribution separately.'
    : 'Translate has no general reason field. This mark will have no custom tag or summary suffix.';
}

async function review(w: Wiki, args: Mark) {
  const { title, baseRevisionId, noFuzzyUnits = [] } = args;
  const page = await w.readPage({ title });
  if (page.revisionId !== baseRevisionId || page.currentRevisionId !== baseRevisionId) {
    throw new Error('Source revision changed.');
  }
  const unitIds = sourceUnits(w, page);
  const { head, marked } = await logState(w, page);
  if (marked === baseRevisionId) throw new Error('This revision is already marked.');
  if (marked > baseRevisionId) throw new Error('Translation log is newer than this revision.');
  let diffHtml: string | null = null;
  let priorIds: string[] = [];
  if (marked !== null) {
    const before = await w.readPage({ title: page.title, revisionId: marked });
    if (
      before.pageId !== page.pageId ||
      before.title !== page.title ||
      before.revisionId !== marked ||
      before.currentRevisionId !== baseRevisionId
    )
      throw new Error('Prior marked revision unavailable.');
    priorIds = sourceUnits(w, before);
    const { compare } = await w.request({
      action: 'compare',
      fromrev: marked,
      torev: baseRevisionId,
      prop: 'diff|ids|title',
    });
    if (
      compare?.fromid !== page.pageId ||
      compare.toid !== page.pageId ||
      compare.fromrevid !== marked ||
      compare.torevid !== baseRevisionId ||
      compare.fromtitle !== page.title ||
      compare.totitle !== page.title ||
      typeof compare.body !== 'string'
    )
      throw new Error('Cannot verify the translation diff.');
    diffHtml = compare.body;
  }
  if (
    new Set(noFuzzyUnits).size !== noFuzzyUnits.length ||
    noFuzzyUnits.some((id) => !unitIds.includes(id) || !priorIds.includes(id))
  ) {
    throw new Error('Each noFuzzyUnits ID must be unique and present in both marked and current sources.');
  }
  return {
    pageId: page.pageId,
    namespace: page.namespace,
    title: page.title,
    head,
    lastMarkedRevisionId: marked,
    ...(await render(w, page)),
    diffHtml,
    unitIds,
    removedUnitIds: priorIds.filter((id) => !unitIds.includes(id)),
    ...(marked === null ? { firstMarkSource: page.source } : {}),
    attributionWarning: attributionWarning(w),
    tag: w.config.tag ?? null,
    reviewNotice:
      'Review the rendered page, first source or diff, and removed units. Skipping invalidation affects every language. Omitted settings retain extension defaults.',
  };
}

async function commit(w: Wiki, ticket: Review) {
  const { options, pageId, namespace, head, expires } = ticket;
  const { title, baseRevisionId, noFuzzyUnits = [], transclusion, translateTitle } = options;
  const page = await w.readPage({ title });
  if (
    page.title !== title ||
    page.namespace !== namespace ||
    page.pageId !== pageId ||
    page.revisionId !== baseRevisionId ||
    page.currentRevisionId !== baseRevisionId ||
    (await logState(w, page)).head !== head ||
    expires <= Date.now()
  ) {
    throw new Error('Page or translation log changed, or review expired. Prepare again.');
  }
  sourceUnits(w, page);
  let result;
  try {
    const response = await w.post({
      action: 'markfortranslation',
      title,
      revid: baseRevisionId,
      ...(noFuzzyUnits.length ? { nofuzzyunits: noFuzzyUnits.join('|') } : {}),
      ...(transclusion === undefined ? {} : { transclusion: transclusion ? 'yes' : 'no' }),
      ...(translateTitle === undefined ? {} : { translatetitle: translateTitle ? 'yes' : 'no' }),
    });
    result = response?.markfortranslation;
    if (result?.result !== 'Success') throw new Error();
  } catch {
    throw new Error(
      'Mark outcome uncertain. Do not retry. Inspect the translation log and revision history.',
    );
  }
  const summary = {
    title,
    pageId,
    baseRevisionId,
    marked: true,
    firstMark: result.firstmark,
    unitCount: result.unitcount,
    attributionWarning: attributionWarning(w),
    followUp: 'Verify affected languages and translation completion after asynchronous regeneration.',
  };
  try {
    const after = await w.readPage({ title });
    if (
      after.pageId !== pageId ||
      after.namespace !== namespace ||
      after.title !== title ||
      after.revisionId !== after.currentRevisionId
    )
      throw new Error();
    const { event, marked } = await logState(w, after);
    if (
      !event ||
      event.logid <= (head ?? 0) ||
      event.user !== w.info.username ||
      marked !== after.revisionId ||
      marked < baseRevisionId
    )
      throw new Error();
    const rendered = await render(w, after);
    const receipt = { ...summary, verified: true, logId: event.logid, markedRevisionId: marked, ...rendered };
    if (!w.config.tag) return { ...receipt, attribution: { configured: false } };
    try {
      return { ...receipt, attribution: await tagMark(w, after, baseRevisionId, event.logid) };
    } catch {
      return {
        ...receipt,
        attribution: {
          verified: false,
          warning:
            'Mark saved. Check the log and revision tags separately. Never repeat the mark to repair tags.',
        },
      };
    }
  } catch {
    return {
      ...summary,
      verified: false,
      warning:
        'Mark succeeded. Do not repeat it. Recheck the log and rendered source. No follow-up tagging was attempted.',
    };
  }
}

export function registerTranslation(tool: any) {
  const tickets = new Map<string, Review>();
  const pending = new Set<string>();

  tool(
    'get_translations',
    'List Translate units and progress for a source page and target language. Follow nextCursor until null.',
    translationInput.shape,
    translations,
  );
  tool(
    'prepare_translation_mark',
    'Review an existing source revision before marking. Check the diff, removed unit IDs and attribution policy. No save.',
    markInput.shape,
    async (w: Wiki, args: Mark, site: string) => {
      const binding = await authorize(w, site);
      const { head, ...result } = await review(w, args);
      const now = Date.now();
      for (const [id, ticket] of tickets) {
        if (ticket.expires <= now || (ticket.binding === binding && ticket.pageId === result.pageId))
          tickets.delete(id);
      }
      if (tickets.size >= 32) tickets.delete(tickets.keys().next().value!);
      const reviewId = randomUUID();
      const expires = now + lifetime;
      const options = structuredClone({ ...args, title: result.title });
      tickets.set(reviewId, {
        options,
        binding,
        head,
        expires,
        pageId: result.pageId,
        namespace: result.namespace,
      });
      return { ...args, ...result, reviewId, expiresAt: new Date(expires).toISOString() };
    },
  );
  tool(
    'mark_for_translation',
    'Mark a reviewed and authorized source revision. Check attribution separately. Never repeat an uncertain mark.',
    approval.shape,
    async (w: Wiki, args: z.infer<typeof approval>, site: string) => {
      const ticket = tickets.get(args.reviewId);
      tickets.delete(args.reviewId);
      if (
        !ticket ||
        ticket.expires <= Date.now() ||
        args.reviewed !== true ||
        args.acknowledgeAttributionLimit !== true ||
        ticket.binding !== (await authorize(w, site))
      ) {
        throw new Error('Review expired, used or mismatched. Prepare again.');
      }
      const key = JSON.stringify([w.config.apiUrl, ticket.pageId]);
      if (pending.has(key)) throw new Error('A translation mark is already in progress.');
      pending.add(key);
      try {
        return await commit(w, ticket);
      } finally {
        pending.delete(key);
      }
    },
    true,
  );
}
