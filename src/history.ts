import { z } from 'zod';

import type { Connection as Wiki } from './api.js';
import { pagination } from './inspect.js';

const title = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[^|#\x00-\x1f\x7f]+$/u);
const clean = (s: string) => {
  const value = s.replaceAll('_', ' ').normalize('NFC').trim();
  if (!value) throw new Error('Supply a non-empty local page title.');
  return value;
};
const count = z.number().int().positive();
const cursor = z.string().min(1).max(8192).optional();
const paging = { limit: count.max(50).optional(), cursor };
function check(
  pass: unknown,
  message = 'Unexpected wiki response. Verify the title and revision.',
): asserts pass {
  if (!pass) throw new Error(message);
}
type Row = Record<string, any>;
function pageOf(res: Row, requested: string) {
  const q = res.query;
  const canonical = q?.normalized?.find((n) => n.from === requested)?.to ?? requested;
  const p = q?.pages?.[0];
  check(q?.pages?.length === 1 && !q.redirects && p.title === canonical && p.ns >= 0 && !p.invalid);
  return p;
}

async function siteAuth(w: Wiki, right?: string) {
  if (right === 'deletedhistory' || right === 'deletedtext')
    check(w.config.mode === 'admin', 'Deleted reads require admin mode.');
  const auth = await w.auth();
  const permissions = new Set<string>(auth.rights);
  if (right) check(auth.authenticated && permissions.has(right), 'Missing effective right ' + right);
  return permissions;
}
function metadata(p: Row) {
  return {
    title: p.title,
    namespace: p.ns,
    exists: !p.missing,
    pageId: p.pageid ?? 0,
    revisionId: p.lastrevid ?? 0,
    redirect: !!p.redirect,
    contentModel: p.contentmodel,
    language: p.pagelanguage,
    protection: (p.protection ?? []).map((r) => (r.expiry === 'infinity' ? { ...r, expiry: 'infinite' } : r)),
  };
}
function rowsOnly(rows: Row[]) {
  check(Array.isArray(rows));
  // Do not surface material hidden from normal revision/log displays here.
  return rows.map((r) => {
    const keys = [
      'revid',
      'parentid',
      'timestamp',
      'title',
      'pageid',
      'ns',
      'user',
      'comment',
      'sha1',
      'size',
      'tags',
      'anon',
      'minor',
      'bot',
      'new',
      'rcid',
      'old_revid',
      'oldlen',
      'newlen',
      'patrolled',
      'unpatrolled',
      'autopatrolled',
      'logid',
      'type',
      'action',
      'mime',
      'archivename',
      'description',
      'id',
      'width',
      'height',
      'texthidden',
      'userhidden',
      'commenthidden',
      'filehidden',
      'actionhidden',
      'suppressed',
    ];
    const row = Object.fromEntries(keys.filter((k) => Object.hasOwn(r, k)).map((k) => [k, r[k]]));
    if (r.type === 'pagetranslation' && r.params?.revision != null)
      row.params = { revision: r.params.revision };
    if (row.commenthidden || row.suppressed) {
      delete row.comment;
      delete row.description;
    }
    if (row.userhidden || row.suppressed) delete row.user;
    if (row.texthidden || row.filehidden || row.suppressed || r.sha1hidden) delete row.sha1;
    if (row.actionhidden || row.suppressed) {
      delete row.params;
      delete row.action;
      delete row.title;
    }
    return row;
  });
}
export function registerHistory(tool: any) {
  tool(
    'get_page_states',
    'Inspect revision IDs, namespace, page language, existence and protection for exact titles, including missing pages. Up to 500 titles with high-volume query rights.',
    {
      titles: z.array(title).min(1).max(500),
    },
    async (w, { titles }) => {
      await siteAuth(w, titles.length > 50 ? 'apihighlimits' : null);
      titles = titles.map(clean);
      check(new Set(titles).size === titles.length, 'Duplicate page title.');
      const data = await w.request({
        action: 'query',
        titles: titles.join('|'),
        prop: 'info',
        inprop: 'protection',
      });
      const q = data.query;
      check(
        !data.continue && !q?.redirects && q?.pages?.length === titles.length,
        'Incomplete result or multiple titles normalized to the same page.',
      );
      const norm = new Map<string, string>((q.normalized ?? []).map((n) => [n.from, n.to]));
      const pages = new Map<string, any>(q.pages.map((p) => [p.title, p]));
      return {
        pages: titles.map((t) => {
          const p = pages.get(norm.get(t) ?? t);
          check(p && p.ns >= 0 && !p.invalid && (p.missing || (p.pageid > 0 && p.lastrevid > 0)));
          return metadata(p);
        }),
      };
    },
  );
  tool(
    'list_recent_changes',
    'List recent edits and new pages, their revision IDs and patrol status. May scope to a title or namespace. Use nextCursor to continue.',
    {
      title: title.optional(),
      namespace: z.number().int().nonnegative().optional(),
      unpatrolledOnly: z.boolean().optional(),
      limit: count.max(500).optional(),
      cursor,
    },
    async (w, { title, namespace, unpatrolledOnly = false, limit = 20, cursor }) => {
      const permissions = await siteAuth(w, limit > 50 ? 'apihighlimits' : null);
      check(!title || namespace === undefined, 'Specify a title or a namespace, not both.');
      if (unpatrolledOnly) check(permissions.has('patrol'), 'Patrol rights required.');
      if (title !== undefined) title = clean(title);
      const page = pagination(
        [w.site, 'rc', title, namespace, unpatrolledOnly],
        'rccontinue',
        limit,
        cursor,
        500,
      );
      const r = await w.request({
        action: 'query',
        list: 'recentchanges',
        rctype: 'edit|new',
        rcprop:
          'ids|title|timestamp|user|comment|flags|tags|sizes' +
          (permissions.has('patrol') ? '|patrolled' : ''),
        ...(title ? { rctitle: title } : {}),
        ...(namespace === undefined ? {} : { rcnamespace: namespace }),
        ...(unpatrolledOnly ? { rcshow: '!patrolled' } : {}),
        rclimit: limit,
        ...page.params,
      });
      const rows = rowsOnly(r.query?.recentchanges);
      check(
        rows.every(
          (row) => (!title || row.title === title) && (namespace === undefined || row.ns === namespace),
        ),
      );
      return { changes: rows, nextCursor: page.next(r) };
    },
  );
  tool(
    'get_page_history',
    'List exact page revisions newest first. Use read_page with the returned revision ID to inspect source.',
    {
      title,
      ...paging,
    },
    async (w, { title, limit = 20, cursor }) => {
      await siteAuth(w);
      title = clean(title);
      const page = pagination([w.site, 'history', title], 'rvcontinue', limit, cursor);
      const r = await w.request({
        action: 'query',
        prop: 'info|revisions',
        inprop: 'protection',
        titles: title,
        rvprop: 'ids|timestamp|user|comment|tags|flags|sha1|size',
        rvlimit: limit,
        ...page.params,
      });
      const p = pageOf(r, title);
      check(!p.missing && p.pageid > 0);
      return { ...metadata(p), revisions: rowsOnly(p.revisions ?? []), nextCursor: page.next(r) };
    },
  );
  tool(
    'get_page_logs',
    'Review site maintenance or Translate logs for one page, including exact log IDs, tags and timestamps.',
    {
      title,
      type: z
        .enum(['pagetranslation', 'move', 'delete', 'protect', 'merge', 'import', 'upload', 'patrol', 'tag'])
        .optional(),
      ...paging,
    },
    async (w, { title, type, limit = 20, cursor }) => {
      await siteAuth(w);
      title = clean(title);
      const page = pagination([w.site, 'logs', title, type], 'lecontinue', limit, cursor);
      const r = await w.request({
        action: 'query',
        list: 'logevents',
        letitle: title,
        ...(type ? { letype: type } : {}),
        leprop: 'ids|title|type|user|timestamp|comment|tags' + (type === 'pagetranslation' ? '|details' : ''),
        lelimit: limit,
        ...page.params,
      });
      const raw = r.query?.logevents;
      check(Array.isArray(raw) && raw.every((e) => e.title === title && (!type || type === e.type)));
      const events = rowsOnly(raw);
      return { title, events, nextCursor: page.next(r) };
    },
  );
  tool(
    'get_file_history',
    'List local file versions with archive names, sizes, SHA-1 and times. Use deleted=true for archived file metadata and IDs, never binary contents.',
    {
      title,
      deleted: z.boolean().optional(),
      ...paging,
    },
    async (w, { title, deleted = false, limit = 20, cursor }) => {
      await siteAuth(w, deleted ? 'deletedhistory' : null);
      title = clean(title);
      const page = pagination(
        [w.site, 'files', title, deleted],
        deleted ? 'facontinue' : 'iistart',
        limit,
        cursor,
      );
      const r = await w.request({
        action: 'query',
        titles: title,
        inprop: 'protection',
        prop: deleted ? 'info' : 'info|imageinfo',
        ...(deleted
          ? {}
          : {
              iiprop: 'timestamp|user|comment|size|mime|sha1|archivename',
              iilocalonly: 1,
              iilimit: limit,
              ...page.params,
            }),
      });
      const p = pageOf(r, title);
      check(p.ns === 6, 'Supply a File: title.');
      if (!deleted)
        return { ...metadata(p), versions: rowsOnly(p.imageinfo ?? []), nextCursor: page.next(r) };
      const name = p.title.slice(p.title.indexOf(':') + 1).replaceAll(' ', '_');
      const list = await w.request({
        action: 'query',
        list: 'filearchive',
        fafrom: name,
        fato: name,
        falimit: limit,
        faprop: 'timestamp|user|description|size|mime|sha1|archivename',
        ...page.params,
      });
      const raw = list.query?.filearchive;
      check(Array.isArray(raw) && raw.every((f) => f.title === p.title));
      const rows = rowsOnly(raw);
      return { ...metadata(p), deleted: true, versions: rows, nextCursor: page.next(list) };
    },
  );
  tool(
    'get_deleted_history',
    'For an explicitly requested page, list deleted revision metadata. To read one deleted revision also supply both its revision ID and exact UTC timestamp. No suppressed material.',
    {
      title,
      ...paging,
      readRevision: z
        .strictObject({ revisionId: count, timestamp: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/) })
        .optional(),
    },
    async (w, { title, limit = 20, cursor, readRevision: one }) => {
      await siteAuth(w, one ? 'deletedtext' : 'deletedhistory');
      check(!one || !cursor, 'Do not combine a cursor with a pinned revision.');
      title = clean(title);
      const page = pagination([w.site, 'deleted', title], 'drvcontinue', limit, cursor);
      const r = await w.request({
        action: 'query',
        titles: title,
        prop: 'info|deletedrevisions',
        inprop: 'protection',
        drvprop: 'ids|timestamp|comment|user|size|sha1|tags' + (one ? '|content|contentmodel' : ''),
        ...(one
          ? { drvlimit: 1, drvstart: one.timestamp, drvend: one.timestamp, drvslots: 'main' }
          : { drvlimit: limit, ...page.params }),
      });
      const p = pageOf(r, title);
      const rows = p.deletedrevisions ?? [];
      if (!one) return { ...metadata(p), deletedRevisions: rowsOnly(rows), nextCursor: page.next(r) };
      const rev = rows[0],
        main = rev?.slots?.main;
      check(
        rows.length === 1 &&
          !r.continue &&
          rev.revid === one.revisionId &&
          rev.timestamp === one.timestamp &&
          !rev.suppressed &&
          !rev.texthidden &&
          !main?.texthidden &&
          !main?.suppressed &&
          typeof main?.content === 'string',
        'No single matching accessible revision.',
      );
      return {
        ...metadata(p),
        deletedRevision: rowsOnly(rows)[0],
        contentModel: main.contentmodel,
        source: main.content,
      };
    },
  );
}
