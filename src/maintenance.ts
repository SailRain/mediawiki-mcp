import type { Connection as Wiki } from './api.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';

const title = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[^|#*?\[\]{}<>\x00-\x1f\x7f]+$/u);
const positive = z.number().int().positive();
const reason = z
  .string()
  .trim()
  .min(1)
  .max(400)
  .regex(/^[^\x00-\x1f\x7f]+$/u)
  .refine((s) => Buffer.byteLength(s) <= 400);
const utc = z
  .string()
  .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u)
  .refine((s) => Number.isFinite(Date.parse(s)) && new Date(s).toISOString().replace('.000', '') === s);
const distinct = (a: unknown[]) => new Set(a).size === a.length;
const visibility = z
  .array(z.enum(['content', 'comment', 'user']))
  .min(1)
  .max(3)
  .refine(distinct);
const page = { title, baseRevisionId: positive };
const optionalPage = {
  title,
  baseRevisionId: z.number().int().nonnegative().describe('Current revision, or 0 for a missing page.'),
};
const spec = <T extends string, S extends z.ZodRawShape>(action: T, shape: S) =>
  z.strictObject({ action: z.literal(action), ...shape });
const operation = z.discriminatedUnion('action', [
  spec('move', { ...page, to: title, noRedirect: z.boolean().optional(), reason }),
  spec('mergehistory', {
    ...page,
    to: title,
    destinationRevisionId: positive,
    timestamp: utc.optional(),
    reason,
  }),
  spec('protect', {
    ...optionalPage,
    protections: z
      .array(
        z.strictObject({
          type: z.enum(['edit', 'move', 'create', 'upload']),
          level: z
            .string()
            .regex(/^[a-z0-9_-]{1,48}$/u)
            .describe('Use all to remove. Include every active protection.'),
          expiry: z.union([z.literal('infinite'), utc]),
        }),
      )
      .min(1)
      .max(4),
    reason,
  }),
  spec('patrol', page),
  spec('rollback', { ...page, user: z.string().trim().min(1).max(255), reason }),
  spec('delete', {
    ...page,
    reason,
    oldimage: z
      .string()
      .regex(/^\d{14}![^|/\x00-\x1f]+$/u)
      .optional(),
  }),
  spec('undelete', {
    ...optionalPage,
    reason,
    timestamps: z.array(utc).min(1).max(50).refine(distinct).optional(),
    fileids: z.array(positive).min(1).max(50).refine(distinct).optional(),
  }),
  spec('revisiondelete', {
    ...optionalPage,
    reason,
    type: z.enum(['revision', 'archive', 'logging', 'oldimage', 'filearchive']),
    ids: z
      .array(z.string().regex(/^[1-9]\d{0,15}$/u))
      .min(1)
      .max(20)
      .refine(distinct)
      .describe(
        'Numeric IDs as strings. For archive use the 14-digit UTC timestamp, for oldimage use the 14-digit archivename prefix.',
      ),
    hide: visibility.optional(),
    show: visibility.optional(),
  }),
  spec('shortenurl', { url: z.string().max(2048).url() }),
]);

type Operation = z.infer<typeof operation>;
type Row = Record<string, any>;
type Plan = { fields: Record<string, string>; before: Row; after: Row; rendered?: Row; diffHtml?: string };
type Ticket = {
  site: string;
  principal: string;
  batch: boolean;
  operations: Operation[];
  expected: Plan[];
  confirmation: string;
  expires: number;
};
function ok(test: unknown, message = 'Unexpected wiki response. Stop and check the target.'): asserts test {
  if (!test) throw new Error(message);
}
const stamp = (ts: string) => ts.replace(/\D/gu, '');
const normalized = (s: string) => s.replaceAll('_', ' ').normalize('NFC').trim();
function restrictedNamespace(w: Wiki, ns: number) {
  const entry = w.info.namespaces?.[ns];
  return (
    !entry ||
    ns === 8 ||
    ns === 9 ||
    /^(?:MediaWiki|Module|Gadget|Gadget definition)(?: talk)?$/i.test(entry?.canonical ?? entry?.name ?? '')
  );
}
const pick = (row: Row, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]));
const fields = [
  'revid',
  'timestamp',
  'logid',
  'id',
  'archivename',
  'type',
  'action',
  'sha1hidden',
  'texthidden',
  'filehidden',
  'actionhidden',
  'userhidden',
  'commenthidden',
  'suppressed',
];
const identity = (p: Row) => ({
  title: p.title,
  pageId: p.pageid ?? 0,
  namespace: p.ns,
  revisionId: p.lastrevid ?? 0,
});

async function queryPage(w: Wiki, title: string, params: Record<string, string | number>) {
  ok(normalized(title).length > 0, 'Empty page title.');
  const result = await w.request({ action: 'query', titles: title, ...params });
  const rows = result.query?.pages;
  const p = rows?.[0];
  ok(
    rows?.length === 1 &&
      !result.warnings &&
      !result.query.redirects &&
      !p.invalid &&
      p.title === normalized(title) &&
      Number.isInteger(p.ns) &&
      p.ns >= 0,
    'Use one exact canonical local page title. Redirects are not resolved.',
  );
  return { p, more: !!result.continue };
}

async function info(w: Wiki, title: string, rev?: number) {
  const { p } = await queryPage(w, title, { prop: 'info', inprop: 'protection' });
  ok(
    !w.config.editNamespaces || w.config.editNamespaces.includes(p.ns),
    'Namespace excluded by editNamespaces.',
  );
  ok(
    !restrictedNamespace(w, p.ns) &&
      !/\.(?:js|css|json|lua)$/iu.test(p.title) &&
      (p.missing || p.contentmodel === 'wikitext'),
    'System, script and non-wikitext pages are excluded.',
  );
  ok(
    p.missing ? !p.known && !p.pageid && !p.lastrevid : p.pageid > 0 && p.lastrevid > 0,
    'Ambiguous page identity.',
  );
  ok(rev === undefined || (p.lastrevid ?? 0) === rev, 'Page revision or existence changed. Prepare again.');
  return p;
}

async function render(w: Wiki, p: Row, id = p.lastrevid) {
  const { parse } = await w.request({ action: 'parse', oldid: id, prop: 'text|revid|parsewarnings' });
  ok(
    parse?.title === p.title &&
      parse.pageid === p.pageid &&
      parse.revid === id &&
      typeof parse.text === 'string',
    'Cannot verify the rendered revision.',
  );
  return { revisionId: id, html: parse.text, parseWarnings: parse.parsewarnings ?? [] };
}

async function difference(w: Wiki, p: Row, fromrev: number, torev: number) {
  const { compare: d } = await w.request({ action: 'compare', fromrev, torev, prop: 'diff|ids|title' });
  ok(
    d?.fromid === p.pageid &&
      d.toid === p.pageid &&
      d.fromrevid === fromrev &&
      d.torevid === torev &&
      d.fromtitle === p.title &&
      d.totitle === p.title &&
      typeof d.body === 'string',
    'Cannot verify the revision diff.',
  );
  return d.body;
}

async function history(w: Wiki, p: Row, archived = false, params = {}) {
  const prop = archived ? 'deletedrevisions' : 'revisions',
    prefix = archived ? 'drv' : 'rv';
  const { p: result, more } = await queryPage(w, p.title, {
    prop,
    [prefix + 'limit']: 50,
    [prefix + 'prop']: 'ids|timestamp|sha1|user|comment',
    ...params,
  });
  ok((result.pageid ?? 0) === (p.pageid ?? 0), 'Page identity changed.');
  return { rows: result[prop] ?? [], more };
}

async function images(w: Wiki, p: Row, archived = false) {
  ok(p.ns === 6, 'Expected a File page.');
  if (archived) {
    const name = p.title.slice(p.title.indexOf(':') + 1).replaceAll(' ', '_');
    const r = await w.request({
      action: 'query',
      list: 'filearchive',
      fafrom: name,
      fato: name,
      falimit: 50,
      faprop: 'archivename|timestamp|user|description|sha1',
    });
    const rows = r.query?.filearchive;
    ok(
      !r.warnings && Array.isArray(rows) && rows.every((row) => row.title === p.title),
      'File archive lookup mismatch.',
    );
    return { rows, more: !!r.continue };
  }
  const { p: r, more } = await queryPage(w, p.title, {
    prop: 'imageinfo',
    iiprop: 'archivename|timestamp|user|comment|sha1',
    iilimit: 50,
    iilocalonly: 1,
  });
  return { rows: r.imageinfo ?? [], more };
}

async function patrolState(w: Wiki, p: Row) {
  const res = await w.request({
    action: 'query',
    list: 'recentchanges',
    rctitle: p.title,
    rclimit: 50,
    rctype: 'edit|new',
    rcprop: 'ids|title|timestamp|patrolled',
  });
  const row = res.query?.recentchanges?.find(
    (r) => r.title === p.title && r.pageid === p.pageid && r.revid === p.lastrevid,
  );
  ok(
    !res.warnings && row?.rcid > 0 && typeof row.patrolled === 'boolean',
    'No verifiable recent change for this revision.',
  );
  return { rcid: row.rcid, patrolled: row.patrolled };
}

async function visibilityRows(w: Wiki, p: Row, op: Extract<Operation, { action: 'revisiondelete' }>) {
  const { ids, type } = op;
  let rows: Row[], key: (row: Row) => string;
  if (type === 'logging') {
    const data = await w.request({
      action: 'query',
      list: 'logevents',
      leids: ids.join('|'),
      lelimit: ids.length,
      leprop: 'ids|title|type|timestamp|user|comment',
    });
    rows = data.query?.logevents;
    ok(
      !data.warnings &&
        Array.isArray(rows) &&
        rows.every((r) => r.title === p.title && r.type !== 'suppress'),
      'Unverified log target.',
    );
    key = (r) => String(r.logid);
  } else if (type === 'revision') {
    const found: Row[] = [];
    for (const id of ids) {
      const h = await history(w, p, false, { rvlimit: 1, rvstartid: id, rvendid: id });
      found.push(...h.rows);
    }
    rows = found;
    key = (r) => String(r.revid);
  } else if (type === 'archive') {
    rows = (await history(w, p, true)).rows;
    key = (r) => stamp(r.timestamp);
  } else {
    rows = (await images(w, p, type === 'filearchive')).rows;
    key = type === 'oldimage' ? (r) => r.archivename?.slice(0, 14) : (r) => String(r.id);
  }
  return ids.map((id) => {
    const matched = rows.filter((row) => key(row) === id);
    ok(
      matched.length === 1 && !matched[0].suppressed,
      'Target missing, ambiguous, suppressed or outside the verified history window.',
    );
    const row = matched[0];
    const hidden: string[] = [];
    if (row.texthidden || row.filehidden || row.actionhidden || row.sha1hidden) hidden.push('content');
    if (row.commenthidden) hidden.push('comment');
    if (row.userhidden) hidden.push('user');
    return { id, timestamp: row.timestamp, hidden };
  });
}

async function restoreTargets(w: Wiki, p: Row, op: Extract<Operation, { action: 'undelete' }>) {
  const all = !op.timestamps && !op.fileids;
  ok(!op.fileids || p.ns === 6, 'Only File pages have archived file IDs.');
  const revs = all || op.timestamps ? await history(w, p, true) : { rows: [], more: false };
  const files = p.ns === 6 && (all || op.fileids) ? await images(w, p, true) : { rows: [], more: false };
  ok(!all || (!revs.more && !files.more), 'History incomplete. Select specific timestamps or file IDs.');
  const revisions = revs.rows.filter((r) => all || op.timestamps?.includes(r.timestamp));
  const versions = files.rows.filter((r) => all || op.fileids?.includes(r.id));
  ok(
    (op.timestamps ?? []).every((t) => revisions.filter((r) => r.timestamp === t).length === 1) &&
      (op.fileids ?? []).every((id) => versions.filter((r) => r.id === id).length === 1),
    'Ambiguous restore selectors.',
  );
  ok(
    revisions.length + versions.length > 0 &&
      (all ||
        (revisions.length === (op.timestamps?.length ?? 0) &&
          versions.length === (op.fileids?.length ?? 0))) &&
      ![...revisions, ...versions].some((r) => r.suppressed),
    'No exact, unsuppressed, complete set of archived versions matched.',
  );
  return { revisions: revisions.map((r) => pick(r, fields)), versions: versions.map((r) => pick(r, fields)) };
}

function directProtections(p: Row) {
  ok(Array.isArray(p.protection), 'Protection information unavailable.');
  const rows = p.protection;
  ok(!rows.some((row) => row.cascade || row.source), 'Cascading protection cannot be replaced.');
  // QueryInfo formats unbounded expiries as "infinity", while our input
  // and the write API use "infinite".
  return rows
    .map(({ type, level, expiry }) => ({ type, level, expiry: expiry === 'infinity' ? 'infinite' : expiry }))
    .sort((a, b) => a.type.localeCompare(b.type));
}

// Never pass arbitrary links, alternate hosts or commands to UrlShortener.
// Accept pretty article paths and the standard index.php?title=$1 form.
async function shortLink(w: Wiki, url: string) {
  const u = new URL(url);
  const origin = new URL(w.config.apiUrl).origin;
  const pattern = w.info.general.articlepath;
  const problem = 'Provide a local HTTPS article URL with no credentials or extra parameters.';
  ok(
    u.protocol === 'https:' &&
      u.origin === origin &&
      !u.username &&
      !u.password &&
      typeof pattern === 'string' &&
      pattern.startsWith('/') &&
      pattern.endsWith('$1') &&
      !/[\\\x00-\x1f]/u.test(url) &&
      !/(?:\/|%2f)(?:\.|%2e){1,2}(?:\/|%2f|$)/i.test(url),
    problem,
  );
  const prefix = origin + pattern.slice(0, -2);
  ok(url.startsWith(prefix), problem);
  const raw = url.slice(prefix.length).split('#')[0];
  const path = decodeURIComponent(raw);
  ok(
    path &&
      !/[?&#]/u.test(raw) &&
      !/[\\%?#|\x00-\x1f]/u.test(path) &&
      !path.split('/').some((s) => s === '.' || s === '..') &&
      !/^[ :_]*special[ _]*:/iu.test(path),
    problem,
  );
  // The API resolves localized namespaces, including aliases for Special:.
  const { p } = await queryPage(w, path, { prop: 'info' });
  ok(!p.missing && p.pageid > 0, problem);
  return identity(p);
}

async function plan(w: Wiki, op: Operation, preview: boolean, rights: Set<string>): Promise<Plan> {
  const { action } = op;
  if (action === 'shortenurl') {
    const article = await shortLink(w, op.url);
    return { fields: { action, url: op.url }, before: { url: op.url, article }, after: { shortLink: true } };
  }
  const p = await info(w, op.title, op.baseRevisionId);
  const before: Row = { page: identity(p) },
    after: Row = {};
  const f: Record<string, string> = { action };
  if ('reason' in op) {
    const note = w.attributed(op.reason);
    ok(
      typeof note === 'string' && Buffer.byteLength(note) <= 500,
      'Reason including attribution exceeds 500 bytes.',
    );
    f[action === 'rollback' ? 'summary' : 'reason'] = note;
  }
  if (w.config.tag && action !== 'mergehistory') {
    ok(rights.has('applychangetags'), 'Missing right: applychangetags');
    f.tags = w.config.tag;
  }
  if (['move', 'protect', 'rollback', 'delete', 'undelete'].includes(action)) f.watchlist = 'nochange';
  const step: Plan = { fields: f, before, after };
  if (action === 'move' || action === 'mergehistory') {
    const dest = await info(w, op.to, action === 'move' ? 0 : op.destinationRevisionId);
    ok(p.title !== dest.title && (p.ns === 6) === (dest.ns === 6), 'Incompatible source and destination.');
    ok(!dest.pageid || dest.pageid !== p.pageid, 'Identical source and destination.');
    Object.assign(f, { from: p.title, to: dest.title });
    before.destination = identity(dest);
    if (action === 'move') {
      ok(p.ns !== 6 || op.noRedirect !== false, 'File moves must suppress the redirect.');
      if (p.ns === 6) ok(rights.has('movefile'), 'Missing right: movefile');
      if (p.ns === 14) ok(rights.has('move-categorypages'), 'Missing right: move-categorypages');
      if (p.ns === 6 || op.noRedirect) {
        ok(rights.has('suppressredirect'), 'Missing right: suppressredirect');
        f.noredirect = '1';
      }
      Object.assign(after, {
        destination: dest.title,
        sourceRedirect: !f.noredirect,
        moveTalk: false,
        moveSubpages: false,
      });
    } else {
      const first = (await history(w, dest, false, { rvdir: 'newer', rvlimit: 1 })).rows[0];
      const revisions = await history(w, p, false, { rvdir: 'newer' });
      ok(first && !revisions.more, 'Cannot verify complete merge range (max 50 source revisions).');
      before.firstDestination = pick(first, fields);
      after.transfer = revisions.rows
        .filter((r) => r.timestamp < first.timestamp && (!op.timestamp || r.timestamp <= op.timestamp))
        .map((r) => pick(r, fields));
      ok(
        after.transfer.length && !after.transfer.some((r) => r.suppressed),
        'Empty or restricted merge range.',
      );
      f.timestamp = after.transfer.at(-1).timestamp;
    }
  } else if (action === 'protect') {
    before.protections = directProtections(p);
    const types = op.protections.map((r) => r.type);
    ok(
      distinct(types) && before.protections.every((r) => types.includes(r.type)),
      'Include every current protection once. Use all to remove one.',
    );
    ok(
      op.protections.every(
        (r) =>
          (r.expiry === 'infinite' || Date.parse(r.expiry) > Date.now()) &&
          (p.missing ? r.type === 'create' : r.type !== 'create') &&
          (r.type !== 'upload' || p.ns === 6),
      ),
      'Invalid protection type or expired restriction.',
    );
    after.protections = op.protections
      .filter((r) => r.level !== 'all')
      .sort((a, b) => a.type.localeCompare(b.type));
    ok(!same(before.protections, after.protections), 'No protection change.');
    Object.assign(f, {
      title: p.title,
      protections: op.protections.map((r) => r.type + '=' + r.level).join('|'),
      expiry: op.protections.map((r) => r.expiry).join('|'),
    });
  } else if (action === 'patrol') {
    before.change = await patrolState(w, p);
    ok(!before.change.patrolled, 'Already patrolled.');
    after.patrolled = true;
    f.revid = String(p.lastrevid);
    if (preview) {
      const current = (await history(w, p, false, { rvlimit: 1 })).rows[0];
      ok(current?.revid === p.lastrevid && Number.isInteger(current.parentid), 'Cannot pin parent.');
      if (current.parentid) step.diffHtml = await difference(w, p, current.parentid, p.lastrevid);
    }
  } else if (action === 'rollback') {
    const { rows } = await history(w, p);
    const index = rows.findIndex((r) => r.user !== op.user);
    const target = rows[index];
    ok(
      index > 0 &&
        rows[0].revid === p.lastrevid &&
        target.user &&
        target.sha1 &&
        !rows.slice(0, index + 1).some((r) => r.userhidden || r.suppressed || r.texthidden),
      'Cannot verify the latest run of edits or rollback target.',
    );
    before.revert = rows.slice(0, index).map((r) => r.revid);
    after.restore = { revisionId: target.revid, sha1: target.sha1 };
    Object.assign(f, { title: p.title, user: op.user });
    if (preview) {
      step.diffHtml = await difference(w, p, p.lastrevid, target.revid);
      step.rendered = await render(w, p, target.revid);
    }
  } else if (action === 'delete') {
    f.title = p.title;
    if (p.ns === 6 || op.oldimage) {
      const versions = await images(w, p);
      ok(!versions.more, 'File version list incomplete.');
      ok(
        !versions.rows.some((r) => r.suppressed || r.filehidden || r.sha1hidden),
        'Cannot verify all file versions.',
      );
      before.versions = versions.rows.map((r) => pick(r, [...fields, 'sha1']));
      if (op.oldimage) {
        ok(
          op.oldimage.slice(15) === p.title.slice(p.title.indexOf(':') + 1).replaceAll(' ', '_') &&
            before.versions.some((v) => v.archivename === op.oldimage),
          'Old file version not found.',
        );
        after.removeVersion = f.oldimage = op.oldimage;
      }
    }
    if (!op.oldimage) after.deleteEntirePageAndHistory = true;
  } else if (action === 'undelete') {
    f.title = p.title;
    after.restore = await restoreTargets(w, p, op);
    if (op.timestamps) f.timestamps = op.timestamps.join('|');
    if (op.fileids) f.fileids = op.fileids.join('|');
  } else if (action === 'revisiondelete') {
    const { hide = [], show = [] } = op;
    ok(!p.missing || !['revision', 'oldimage'].includes(op.type), 'An existing page is required.');
    ok(
      !['archive', 'oldimage'].includes(op.type) || op.ids.every((id) => id.length === 14),
      'Use 14-digit archive timestamps.',
    );
    ok(
      !(op.type === 'revision' && op.ids.includes(String(p.lastrevid)) && hide.includes('content')),
      'Cannot hide the current revision content.',
    );
    ok(hide.length + show.length > 0 && distinct([...hide, ...show]), 'Choose disjoint visibility fields.');
    before.visibility = await visibilityRows(w, p, op);
    after.visibility = before.visibility.map((r) => ({
      ...r,
      hidden: (['content', 'comment', 'user'] as const).filter(
        (k) => hide.includes(k) || (r.hidden.includes(k) && !show.includes(k)),
      ),
    }));
    ok(!same(before.visibility, after.visibility), 'Visibility unchanged.');
    Object.assign(f, { type: op.type, target: p.title, ids: op.ids.join('|') });
    if (hide.length) f.hide = hide.join('|');
    if (show.length) f.show = show.join('|');
  }
  if (preview && !p.missing && !step.rendered && action !== 'revisiondelete')
    step.rendered = await render(w, p);
  return step;
}

function attribution(w: Wiki, step: Plan) {
  if (step.fields.tags) return { tag: step.fields.tags };
  if (w.config.summarySuffix && (step.fields.reason || step.fields.summary))
    return { suffix: w.config.summarySuffix };
  return null;
}

async function submit(w: Wiki, step: Plan) {
  const { action } = step.fields;
  const tokenType =
    action === 'shortenurl' ? 'none' : action === 'rollback' || action === 'patrol' ? action : 'csrf';
  const response = await w.post({ ...step.fields }, tokenType);
  const receipt = response?.[action];
  ok(
    !response?.warnings && !response?.error && receipt && typeof receipt === 'object',
    'No confirmed action receipt.',
  );
  // Return only the fields needed for verification. Some API errors echo the request.
  const safe: Row = {};
  for (const key of [
    'pageid',
    'rcid',
    'ns',
    'revid',
    'old_revid',
    'last_revid',
    'logid',
    'revisions',
    'fileversions',
  ]) {
    if (Number.isSafeInteger(receipt[key])) safe[key] = receipt[key];
  }
  if (action === 'shortenurl') {
    const link = new URL(receipt.shorturl);
    ok(link.protocol === 'https:' && !link.username && !link.password && !link.search && !link.hash);
    safe.shorturl = link.href;
  } else if (action === 'revisiondelete') {
    const ids = step.fields.ids.split('|');
    const items = receipt.items;
    ok(
      receipt.status === 'Success' &&
        Array.isArray(items) &&
        ids.length === items.length &&
        items.every((item) => ids.includes(String(item.id)) && item.status === 'Success') &&
        distinct(items.map((item) => String(item.id))),
    );
    safe.items = ids.map((id) => ({ id, status: 'Success' }));
    safe.status = 'Success';
  } else if (action === 'move' || action === 'mergehistory') {
    ok(receipt.from === step.fields.from && receipt.to === step.fields.to);
    safe.from = step.fields.from;
    safe.to = step.fields.to;
    if (action === 'move') safe.redirectcreated = receipt.redirectcreated === true;
  } else {
    ok(receipt.title === step.before.page.title);
    safe.title = step.before.page.title;
    if (action === 'rollback') ok(safe.pageid === step.before.page.pageId);
  }
  return safe;
}

async function verify(w: Wiki, op: Operation, step: Plan, r: Row) {
  const { action } = op,
    { before, after } = step;
  const result: Row = { action, receipt: r, attribution: attribution(w, step) };
  if (!result.attribution) result.warning = 'No attribution was requested or available for this action.';
  if (action === 'shortenurl') {
    ok(typeof r.shorturl === 'string' && r.shorturl.length > 0, 'Missing short URL.');
    return result;
  }
  const p = await info(w, op.title);
  result.page = identity(p);
  if (action === 'move' || action === 'mergehistory') {
    const d = await info(w, op.to);
    result.destination = identity(d);
    ok(r.from === p.title && r.to === d.title && d.pageid > 0);
    if (action === 'move') {
      await checkContent(w, d, before.page);
      ok(after.sourceRedirect ? p.redirect && r.redirectcreated : p.missing && !r.redirectcreated);
    } else {
      ok(d.pageid === before.destination.pageId && d.lastrevid === before.destination.revisionId);
      const moved = (await history(w, d, false, { rvdir: 'newer' })).rows.map((row) => row.revid);
      ok(
        after.transfer.every((row) => moved.includes(row.revid)),
        'Merged revision missing.',
      );
    }
  } else if (action === 'delete') {
    ok(r.title === p.title);
    if (op.oldimage) {
      const versions = await images(w, p);
      ok(
        same(identity(p), before.page) &&
          !versions.more &&
          !versions.rows.some((row) => row.archivename === op.oldimage),
      );
    } else ok(p.missing, 'Page still visible.');
  } else if (action === 'undelete') {
    const { revisions, versions } = after.restore;
    ok(
      r.title === p.title &&
        Number(r.revisions ?? 0) === revisions.length &&
        Number(r.fileversions ?? 0) === versions.length,
    );
    if (revisions.length) {
      ok(!p.missing);
      const h = await history(w, p, true);
      ok(!h.rows.some((row) => revisions.some((v) => v.revid === row.revid)));
    }
    if (versions.length) {
      const files = await images(w, p, true);
      ok(!files.rows.some((row) => versions.some((v) => v.id === row.id)));
    }
  } else if (action === 'rollback') {
    ok(
      r.title === p.title &&
        p.pageid === before.page.pageId &&
        p.lastrevid === r.revid &&
        r.old_revid === before.page.revisionId &&
        r.last_revid === after.restore.revisionId,
    );
    const top = (await history(w, p, false, { rvlimit: 1 })).rows[0];
    ok(top?.revid === p.lastrevid && top.sha1 === after.restore.sha1);
  } else {
    if (action === 'protect') await checkContent(w, p, before.page);
    else ok(same(result.page, before.page), 'Page identity changed.');
    if (action === 'protect')
      ok(
        r.title === p.title && same(directProtections(p), after.protections),
        'Unexpected protection state.',
      );
    if (action === 'patrol')
      ok(r.title === p.title && r.rcid === before.change.rcid && (await patrolState(w, p)).patrolled);
    if (action === 'revisiondelete') {
      ok(
        r.status === 'Success' &&
          Array.isArray(r.items) &&
          r.items.length === op.ids.length &&
          r.items.every((i) => i.status === 'Success'),
      );
      ok(same(await visibilityRows(w, p, op), after.visibility), 'Visibility mismatch.');
    }
  }
  return result;
}

async function checkContent(w: Wiki, p: Row, original: Row) {
  ok((p.pageid ?? 0) === original.pageId, 'Unexpected page identity after maintenance.');
  if ((p.lastrevid ?? 0) === original.revisionId) return;
  // Some administrative actions create one null revision.
  const [top, previous] = (await history(w, p, false, { rvlimit: 2 })).rows;
  ok(
    top?.revid === p.lastrevid &&
      top.parentid === original.revisionId &&
      previous?.revid === top.parentid &&
      top.sha1 &&
      top.sha1 === previous.sha1,
    'Unexpected content change.',
  );
}

async function authorize(w: Wiki, operations: Operation[]) {
  const a = await w.auth();
  ok(
    a.authenticated === true && a.username && a.wikiId && w.config.mode === 'admin',
    'Authenticated administration required.',
  );
  const rights = new Set<string>(a.rights);
  for (const op of operations) {
    ok(a.modules.includes(op.action), 'Unavailable action: ' + op.action);
    const needed =
      op.action === 'shortenurl'
        ? 'urlshortener-create-url'
        : op.action === 'revisiondelete'
          ? op.type === 'logging'
            ? 'deletelogentry'
            : 'deleterevision'
          : op.action;
    ok(rights.has(needed), 'Missing right: ' + needed);
  }
  return { rights, principal: JSON.stringify([w.config.apiUrl, a.wikiId, a.username]) };
}
function state(step: Plan): Plan {
  return { fields: step.fields, before: step.before, after: step.after };
}

export function registerMaintenance(tool: any) {
  // Tickets hold a private clone of the reviewed effect. Never accept write
  // parameters from a commit request or return a ticket to the map on error.
  const tickets = new Map<string, Ticket>();
  async function prepare(w: Wiki, site: string, operations: Operation[], batch: boolean) {
    const { rights, principal } = await authorize(w, operations);
    const changes: Plan[] = [];
    for (const op of operations) changes.push(await plan(w, op, true, rights));
    const reviewId = randomUUID();
    const confirmation =
      site +
      ' ' +
      (batch ? 'DELETE BATCH' : operations[0].action.toUpperCase()) +
      ' ' +
      operations
        .map((op) => (op.action === 'shortenurl' ? op.url : normalized(op.title) + '@' + op.baseRevisionId))
        .join(' | ') +
      ' ' +
      reviewId.slice(0, 8);
    const expires = Date.now() + 600000;
    for (const [key, value] of tickets) if (value.expires <= Date.now()) tickets.delete(key);
    if (tickets.size >= 16) tickets.delete(tickets.keys().next().value);
    tickets.set(
      reviewId,
      structuredClone({
        site,
        principal,
        batch,
        operations,
        expected: changes.map(state),
        confirmation,
        expires,
      }),
    );
    return {
      reviewId,
      expiresAt: new Date(expires).toISOString(),
      confirmation,
      changes,
      attribution: attribution(w, changes[0]),
      instruction:
        'Inspect all targets and changes. Commit once only with explicit user authorization for those exact actions. Check the rendered pages and related content afterwards.',
    };
  }
  async function commit(w: Wiki, site, { reviewId, confirmation, reviewed }, batch) {
    const ticket = tickets.get(reviewId);
    tickets.delete(reviewId);
    ok(
      ticket &&
        ticket.site === site &&
        ticket.expires > Date.now() &&
        ticket.batch === batch &&
        reviewed === true &&
        confirmation === ticket.confirmation,
      'Review expired, absent, used or mismatched. Prepare again.',
    );
    const { operations, expected } = ticket;
    const { rights, principal } = await authorize(w, operations);
    ok(ticket.principal === principal, 'Account or endpoint changed. Prepare again.');
    const recheck = async (i: number) => {
      const current = await plan(w, operations[i], false, rights);
      ok(same(state(current), expected[i]), 'Maintenance target or effect changed. Prepare again.');
      ok(ticket.expires > Date.now(), 'Review expired. Prepare again.');
    };
    if (batch) for (let i = 0; i < operations.length; i++) await recheck(i);
    const completed: Row[] = [];
    for (let i = 0; i < operations.length; i++) {
      let sent = false;
      try {
        await recheck(i);
        sent = true;
        const reply = await submit(w, expected[i]);
        completed.push(await verify(w, operations[i], expected[i], reply));
      } catch (e) {
        const cause = sent
          ? 'Outcome uncertain. Inspect the wiki and logs. Do not retry.'
          : 'No request sent for this item. ' + (e instanceof Error ? e.message : 'Revalidation failed.');
        throw new Error(
          'Stopped at item ' +
            (i + 1) +
            ' of ' +
            operations.length +
            '. ' +
            cause +
            ' Verified earlier results: ' +
            JSON.stringify(completed),
        );
      }
    }
    return {
      verified: true,
      completed,
      followUp:
        'Review the rendered result, related pages, files and translations. Report any unavailable attribution.',
    };
  }
  const approval = {
    reviewId: z.string().uuid(),
    reviewed: z.literal(true),
    confirmation: z.string().min(1).max(4096),
  };
  tool(
    'prepare_maintenance',
    'Preview one exact administrative change. Use canonical titles. No save. Undelete without selectors restores all archived versions. File moves suppress redirects.',
    { operation },
    (w, { operation }, site) => prepare(w, site, [operation], false),
  );
  tool(
    'commit_maintenance',
    'Apply one reviewed change only after explicit user authorization. Echo its exact confirmation. Never retry an uncertain result.',
    approval,
    (w, args, site) => commit(w, site, args, false),
    true,
  );
  tool(
    'prepare_batch_delete',
    'Preview deletion of 1–5 complete pages and their histories, including file versions. Explicit titles and revisions only.',
    { pages: z.array(z.strictObject(page)).min(1).max(5), reason },
    (w, { pages, reason }, site) => {
      ok(distinct(pages.map((p) => normalized(p.title))), 'Duplicate title in batch.');
      return prepare(
        w,
        site,
        pages.map((p) => ({ ...p, action: 'delete', reason })),
        true,
      );
    },
  );
  tool(
    'commit_batch_delete',
    'Delete reviewed pages serially only after explicit user authorization for each. Not atomic. Stops at first uncertainty. Do not retry.',
    approval,
    (w, args, site) => commit(w, site, args, true),
    true,
  );
}
