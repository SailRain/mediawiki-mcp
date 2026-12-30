import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { extname, isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { SaxesParser } from 'saxes';
import { z } from 'zod';

type FilePart = { field: string; bytes: Uint8Array; filename: string; mime: string };
type Params = Record<string, string | number>;
type Wiki = {
  config: { apiUrl: string; uploadDir?: string; tag?: string; mode: string; editNamespaces?: number[] };
  info: { namespaces: Record<number, { name: string }> };
  auth(): Promise<{
    authenticated: boolean;
    username: string;
    wikiId: string;
    rights: string[];
    modules: string[];
  }>;
  attributed(summary: string): string;
  request(params: Params): Promise<any>;
  post(params: Params, type: 'csrf', file?: FilePart): Promise<any>;
  preview(args: { title: string; text: string }): Promise<any>;
  verifyPage(args: { title: string; revisionId?: number }): Promise<any>;
  readPage(args: { title: string }): Promise<{ source: string; revisionId: number }>;
};
type Action = 'upload' | 'replace' | 'import';
const MiB = 1024 ** 2;
const digest = (algo: string, bytes: Uint8Array) => createHash(algo).update(bytes).digest('hex');
const safeName = /^[^:#|\[\]{}<>\/\\\x00-\x1f\x7f]+$/u;
const extension = (name: string) =>
  extname(name)
    .toLowerCase()
    .replace(/^\.jpeg$/, '.jpg');
const mimeTypes: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
};

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Only files in the operator's explicit staging directory may be transferred.
// Realpath checks handle directory symlinks, while the open handle pins the file.
async function readLocal(root: string | undefined, input: string, importing: boolean) {
  ensure(
    root && isAbsolute(root) && resolve(root) !== parse(root).root,
    'Set uploadDir to a dedicated staging directory.',
  );
  const path = resolve(input);
  const parts = relative(root, path).split(sep);
  ensure(
    isAbsolute(input) &&
      input === path &&
      !isAbsolute(relative(root, path)) &&
      parts.every((p) => p && !p.startsWith('.') && !/[:\x00-\x1f]/.test(p)),
    'Use an absolute non-hidden file under uploadDir.',
  );
  const ext = extension(path);
  ensure(importing ? ext === '.xml' : Object.hasOwn(mimeTypes, ext), 'Unsupported file type.');
  const canonicalRoot = await realpath(root);
  const expectedPath = resolve(canonicalRoot, ...parts);
  ensure(
    canonicalRoot !== parse(canonicalRoot).root && (await realpath(path)) === expectedPath,
    'Symbolic links inside uploadDir are not allowed.',
  );
  const before = await lstat(path);
  ensure(before.isFile() && before.nlink === 1, 'Choose a regular file without hard links.');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags);
  try {
    const stat = await file.stat();
    ensure(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.dev === before.dev &&
        stat.ino === before.ino &&
        stat.size > 0 &&
        stat.size <= (importing ? MiB : 5 * MiB),
      'Invalid file or file size.',
    );
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await file.read(buf, offset, stat.size - offset, offset);
      ensure(bytesRead, 'Unexpected end of file.');
      offset += bytesRead;
    }
    const after = await file.stat();
    ensure(
      (await realpath(path)) === expectedPath &&
        after.nlink === 1 &&
        stat.size === after.size &&
        after.mtimeMs === stat.mtimeMs,
      'Local file changed while reading.',
    );
    return { data: buf, ext, sha256: digest('sha256', buf) };
  } finally {
    await file.close();
  }
}

function parseXml(
  bytes: Uint8Array,
  start: (name: string, attributes: Record<string, string>) => void,
  end = () => {},
  text = (_value: string) => {},
) {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  function reject(): never {
    throw new Error('Unsupported XML. Check syntax, entities, DTDs and processing instructions.');
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) reject();
  const parser = new SaxesParser({ xmlns: false });
  let depth = 0;
  parser.on('error', reject);
  parser.on('doctype', reject);
  parser.on('processinginstruction', reject);
  parser.on('opentag', (tag) => {
    if (++depth > 64) reject();
    start(tag.name, tag.attributes);
  });
  parser.on('closetag', () => {
    depth--;
    end();
  });
  parser.on('text', text);
  parser.on('cdata', text);
  parser.write(source).close();
}

// Read the selected fields from exactly one main-space revision. Original XML
// never reaches the API, even if extra metadata is present in the export.
export function importedRevision(bytes: Uint8Array, title: string) {
  const stack: string[] = [];
  const seen = new Set<string>();
  const fields: Record<string, string> = {};
  const names = new Map<string, string>([
    ['mediawiki/page/title', 'title'],
    ['mediawiki/page/ns', 'ns'],
  ]);
  for (const key of ['timestamp', 'comment', 'model', 'format', 'text', 'contributor/username']) {
    names.set('mediawiki/page/revision/' + key, key);
  }
  parseXml(
    bytes,
    (name, attributes) => {
      ensure(!names.has(stack.join('/')), 'Nested markup in an export field.');
      stack.push(name);
      const path = stack.join('/');
      ensure(
        stack.length <= 12 &&
          (stack.length !== 1 || name === 'mediawiki') &&
          !['upload', 'logitem', 'slots', 'slot', 'content', 'redirect', 'ip'].includes(name) &&
          (name !== 'page' || path === 'mediawiki/page') &&
          (name !== 'revision' || path === 'mediawiki/page/revision') &&
          !Object.hasOwn(attributes, 'deleted'),
        'Unsupported export structure.',
      );
      const key = names.get(path);
      if (key || ['page', 'revision', 'contributor'].includes(name)) {
        ensure(!seen.has(path), 'Expected a single page and revision with distinct fields.');
        seen.add(path);
        if (key) fields[key] = '';
      }
    },
    () => {
      stack.pop();
    },
    (value) => {
      const key = names.get(stack.join('/'));
      if (key) fields[key] += value;
    },
  );
  const { ns, model, format, timestamp, text, comment = '' } = fields;
  const author = fields['contributor/username'];
  const time = Date.parse(timestamp);
  ensure(
    ns === '0' &&
      fields.title === title &&
      safeName.test(title) &&
      model === 'wikitext' &&
      format === 'text/x-wiki' &&
      text?.trim() &&
      author?.trim() &&
      safeName.test(author) &&
      !/\.(?:css|js|lua|json)$/i.test(title) &&
      Number.isFinite(time) &&
      time <= Date.now() &&
      new Date(time).toISOString().replace('.000Z', 'Z') === timestamp &&
      !timestamp.includes('.'),
    'Expected matching main-space Wikitext with a named contributor and UTC timestamp.',
  );
  return { text, timestamp, author, comment };
}

function serializeRevision(title: string, revision: ReturnType<typeof importedRevision>) {
  const escape = (s: string) =>
    s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;');
  const xml =
    '<mediawiki xmlns="http://www.mediawiki.org/xml/export-0.10/" version="0.10" xml:lang="en">' +
    '<page><title>' +
    escape(title) +
    '</title><ns>0</ns><revision>' +
    '<timestamp>' +
    escape(revision.timestamp) +
    '</timestamp>' +
    '<contributor><username>' +
    escape(revision.author) +
    '</username></contributor>' +
    '<comment>' +
    escape(revision.comment) +
    '</comment><model>wikitext</model><format>text/x-wiki</format>' +
    '<text xml:space="preserve">' +
    escape(revision.text) +
    '</text></revision></page></mediawiki>';
  const bytes = Buffer.from(xml);
  ensure(bytes.length <= MiB, 'Rebuilt XML exceeds 1 MiB.');
  return bytes;
}

function checkUpload(bytes: Buffer, ext: string) {
  const head = bytes.subarray(0, 16).toString('latin1');
  const end = bytes.subarray(-32).toString('latin1');
  if (ext === '.svg') {
    let root = true;
    parseXml(bytes, (name, attrs) => {
      ensure(
        (!root || (name === 'svg' && attrs.xmlns === 'http://www.w3.org/2000/svg')) &&
          /^(svg|g|path|rect|circle|ellipse|line|polyline|polygon|text|tspan|title|desc)$/.test(name),
        'Only basic static SVG shapes and text are allowed.',
      );
      root = false;
      for (const [key, value] of Object.entries(attrs)) {
        if (key === 'xmlns' && value === 'http://www.w3.org/2000/svg') continue;
        ensure(
          /^(id|viewBox|width|height|x|y|x1|x2|y1|y2|rx|ry|cx|cy|r|points|d|fill|stroke|stroke-width|opacity|transform|font-size|text-anchor)$/.test(
            key,
          ) && !/url|[:\\&<>]/i.test(value),
          'Disallowed SVG attribute.',
        );
      }
    });
    return;
  }
  const valid = {
    '.png': head.startsWith('\x89PNG\r\n\x1a\n') && end.endsWith('IEND\xaeB\x60\x82'),
    '.jpg': head.startsWith('\xff\xd8\xff') && end.endsWith('\xff\xd9'),
    '.gif': /^GIF8[79]a/.test(head) && end.endsWith(';'),
    '.webp':
      head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP' && bytes.readUInt32LE(4) + 8 === bytes.length,
    '.pdf':
      head.startsWith('%PDF-') &&
      /%%EOF\s*$/.test(end) &&
      !/\/(JavaScript|JS|Launch|OpenAction|EmbeddedFile|RichMedia|Encrypt)\b/i.test(bytes.toString('latin1')),
  };
  ensure(valid[ext], 'File signature or content does not match the requested format.');
}

type Target = {
  title: string;
  pageId: number;
  baseRevisionId: number;
  oldSha1?: string;
  oldTimestamp?: string;
  owner?: string;
};
async function checkTarget(w: Wiki, op: Action, title: string, revision: number): Promise<Target> {
  const file = op !== 'import';
  const { query } = await w.request({
    action: 'query',
    titles: title,
    prop: file ? 'info|imageinfo' : 'info',
    ...(file ? { iiprop: 'sha1|timestamp|user', iilimit: 1 } : {}),
  });
  const page = query?.pages?.[0];
  const canonical = query?.normalized?.find((n: any) => n.from === title)?.to ?? title;
  ensure(
    query?.pages?.length === 1 &&
      page?.title === canonical &&
      page.ns === (file ? 6 : 0) &&
      !page.invalid &&
      !page.redirect &&
      page.contentmodel === 'wikitext' &&
      (file
        ? canonical.includes(':') && safeName.test(canonical.slice(canonical.indexOf(':') + 1))
        : title === canonical),
    'Unexpected transfer target.',
  );
  if (op === 'replace') {
    const image = page.imageinfo?.[0];
    ensure(
      page.imagerepository === 'local' &&
        page.lastrevid === revision &&
        page.pageid > 0 &&
        revision > 0 &&
        image?.timestamp &&
        /^[0-9a-f]{40}$/.test(image.sha1),
      'Expected the specified local file revision.',
    );
    return {
      title: canonical,
      pageId: page.pageid,
      baseRevisionId: revision,
      oldSha1: image.sha1,
      oldTimestamp: image.timestamp,
      owner: image.user,
    };
  }
  ensure(
    page.missing && !page.known && !page.pageid && !page.imageinfo?.length && revision === 0,
    'Expected a missing destination with baseRevisionId 0.',
  );
  return { title: canonical, pageId: 0, baseRevisionId: 0 };
}

async function authorize(w: Wiki, op: Action, owner?: string) {
  const auth = await w.auth();
  const rights = new Set(auth.rights);
  const importing = op === 'import';
  ensure(
    w.config.mode === 'admin' || (!importing && w.config.mode === 'edit'),
    'Transfers require edit mode. Imports require admin mode.',
  );
  ensure(
    !w.config.editNamespaces || w.config.editNamespaces.includes(importing ? 0 : 6),
    'Transfer namespace disabled locally.',
  );
  ensure(
    auth.authenticated &&
      auth.wikiId &&
      auth.username &&
      auth.modules.includes(importing ? 'import' : 'upload') &&
      (importing
        ? rights.has('importupload')
        : rights.has('upload') &&
          (op !== 'replace' ||
            rights.has('reupload') ||
            (rights.has('reupload-own') && owner === auth.username))),
    'Missing transfer module, rights or identity.',
  );
  return { username: auth.username, wikiId: auth.wikiId };
}

async function reviewText(w: Wiki, title: string, text: string) {
  const preview = await w.preview({ title, text });
  const { compare } = await w.request({
    action: 'compare',
    fromslots: 'main',
    'fromtext-main': '',
    'fromcontentmodel-main': 'wikitext',
    toslots: 'main',
    'totext-main': text,
    'tocontentmodel-main': 'wikitext',
    prop: 'diff',
  });
  ensure(preview.title === title && compare?.body, 'Missing or mismatched preview or diff.');
  return { preview, diffHtml: compare.body };
}

async function lastLog(w: Wiki, kind: string, title: string) {
  const result = await w.request({
    action: 'query',
    list: 'logevents',
    letype: kind,
    letitle: title,
    leprop: 'ids|title|type|user|tags|timestamp',
    lelimit: 1,
  });
  const rows = result.query?.logevents;
  ensure(
    Array.isArray(rows) &&
      rows.length <= 1 &&
      (!rows.length || (rows[0].title === title && rows[0].type === kind && rows[0].logid > 0)),
    'Cannot verify transfer log.',
  );
  return rows[0];
}

type Ticket = {
  site: string;
  apiUrl: string;
  username: string;
  wikiId: string;
  tag?: string;
  kind: 'import' | 'upload';
  operation: Action;
  target: Target;
  localPath: string;
  sha256: string;
  sha1: string;
  previousLogId: number;
  expires: number;
  summary: string;
  description?: string;
  revision?: ReturnType<typeof importedRevision>;
  interwikiPrefix?: string;
};

async function recheck(w: Wiki, ticket: Ticket) {
  const { target, operation, kind, previousLogId } = ticket;
  const state = await checkTarget(w, operation, target.title, target.baseRevisionId);
  const identity = await authorize(w, operation, state.owner);
  ensure(
    identity.username === ticket.username && identity.wikiId === ticket.wikiId,
    'Identity changed since review.',
  );
  ensure(
    state.title === target.title &&
      state.pageId === target.pageId &&
      state.oldSha1 === target.oldSha1 &&
      state.oldTimestamp === target.oldTimestamp &&
      state.owner === target.owner,
    'Target changed since review.',
  );
  ensure(
    ((await lastLog(w, kind, target.title))?.logid ?? 0) === previousLogId,
    'Transfer log changed since review.',
  );
  ensure(Date.now() < ticket.expires, 'Expired transfer review.');
}

async function send(w: Wiki, ticket: Ticket, local: Awaited<ReturnType<typeof readLocal>>) {
  const { target, kind, operation, summary, tag } = ticket;
  const { title } = target;
  const params: Params = { action: kind };
  if (tag) params.tags = tag;
  if (kind === 'import') {
    const response = await w.post(
      { ...params, namespace: '0', interwikiprefix: ticket.interwikiPrefix, summary },
      'csrf',
      {
        field: 'xml',
        bytes: serializeRevision(title, ticket.revision),
        filename: 'page.xml',
        mime: 'application/xml',
      },
    );
    const rows = response?.import;
    ensure(
      !response?.warnings &&
        Array.isArray(rows) &&
        rows.length === 1 &&
        rows[0].ns === 0 &&
        rows[0].title === title &&
        rows[0].revisions === 1,
      'Unexpected import response.',
    );
    return;
  }

  const filename = title.slice(title.indexOf(':') + 1);
  Object.assign(params, { filename, comment: summary, watchlist: 'nochange' });
  if (operation === 'upload') params.text = ticket.description;
  let response = await w.post(params, 'csrf', {
    field: 'file',
    bytes: local.data,
    filename: 'file' + local.ext,
    mime: mimeTypes[local.ext],
  });
  ensure(!response?.warnings, 'Unexpected API warnings.');
  const first = response?.upload;
  if (first?.result === 'Warning') {
    const names = Object.keys(first.warnings ?? {});
    // Stashed files may be confirmed only for the exact reviewed replacement.
    if (
      operation !== 'replace' ||
      names.length !== 1 ||
      names[0] !== 'exists' ||
      typeof first.warnings.exists !== 'string' ||
      first.warnings.exists.replaceAll('_', ' ') !== filename ||
      typeof first.filekey !== 'string' ||
      !first.filekey
    ) {
      return {
        saved: false,
        warnings: names,
        notice: 'Upload stopped. Review all warnings before preparing again.',
      };
    }
    await recheck(w, ticket);
    response = await w.post({ ...params, filekey: first.filekey, ignorewarnings: '1' }, 'csrf');
  }
  ensure(
    !response?.warnings &&
      response?.upload?.result === 'Success' &&
      response.upload.filename?.replaceAll('_', ' ') === filename,
    'Unexpected upload response.',
  );
}

async function commit(w: Wiki, ticket: Ticket, confirmReplacement: boolean) {
  const { target, kind, operation, previousLogId, sha256 } = ticket;
  ensure((operation === 'replace') === confirmReplacement, 'Confirm only an explicit replacement.');
  const local = await readLocal(w.config.uploadDir, ticket.localPath, kind === 'import');
  ensure(local.sha256 === sha256, 'Local file changed since review.');
  await recheck(w, ticket);
  const { title } = target;
  let saved = false;
  try {
    const stopped = await send(w, ticket, local);
    if (stopped) return stopped;
    saved = true;
    const page = await w.verifyPage({ title });
    const log = await lastLog(w, kind, title);
    ensure(
      log?.user === ticket.username &&
        log.logid > previousLogId &&
        (!ticket.tag || log.tags?.includes(ticket.tag)),
      'New transfer log or tag could not be verified.',
    );
    if (operation !== 'replace') {
      const current = await w.readPage({ title });
      ensure(
        current.source === (ticket.revision?.text ?? ticket.description) &&
          current.revisionId === page.revisionId,
        'Saved page differs from the reviewed source.',
      );
    }
    if (kind === 'upload') {
      const image = await checkTarget(w, 'replace', title, page.revisionId);
      ensure(
        image.oldSha1 === ticket.sha1 && (!target.pageId || image.pageId === target.pageId),
        'Uploaded file differs from the reviewed bytes.',
      );
    }
    return { saved: true, verified: true, logId: log.logid, sha256, page };
  } catch (error) {
    throw new Error(
      (saved ? 'SAVED_UNVERIFIED' : 'TRANSFER_UNCERTAIN') +
        ' Check the page and log before any further action. Do not retry. ' +
        (error instanceof Error ? error.message : 'Verification failed.'),
    );
  }
}

export function registerTransfers(tool: any) {
  const tickets = new Map<string, Ticket>();
  const localPath = z
    .string()
    .min(1)
    .max(4096)
    .describe('Absolute path to the selected file inside the configured uploadDir.');
  const summary = z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((s) => Buffer.byteLength(s) <= 500 && !/[\x00-\x1f]/.test(s));
  const name = z.string().trim().min(1).max(240).regex(safeName);
  const approved = { reviewId: z.string().uuid(), reviewed: z.literal(true) };
  for (const kind of ['upload', 'import'] as const) {
    const importing = kind === 'import';
    const input = importing
      ? { localPath, summary, title: name, interwikiPrefix: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/) }
      : {
          localPath,
          summary,
          filename: name,
          operation: z.enum(['upload', 'replace']),
          baseRevisionId: z.number().int().nonnegative(),
          description: z.string().max(100000).optional(),
        };
    tool(
      'prepare_' + kind,
      importing
        ? 'Review import of one named-author Wikitext revision from a local XML export into a new main-space page. Preview sends text to the wiki.'
        : 'Review a local file up to 5 MiB. New files require description and baseRevisionId 0. For replacement provide the file page revision and omit description.',
      input,
      async (w: Wiki, args: any, site: string) => {
        const operation: Action = importing ? 'import' : args.operation;
        const replace = operation === 'replace';
        const fileNamespace = w.info.namespaces[6]?.name;
        ensure(importing || fileNamespace, 'File namespace unavailable.');
        const title = importing ? args.title : fileNamespace + ':' + args.filename;
        const target = await checkTarget(w, operation, title, args.baseRevisionId ?? 0);
        const identity = await authorize(w, operation, target.owner);
        const local = await readLocal(w.config.uploadDir, args.localPath, importing);
        const sha1 = digest('sha1', local.data);
        const revision = importing ? importedRevision(local.data, args.title) : undefined;
        if (revision) {
          serializeRevision(title, revision);
        } else {
          ensure(
            extension(args.filename) === local.ext &&
              extension(target.title) === local.ext &&
              (replace ? args.description === undefined : args.description?.trim()),
            'Check file extension and description.',
          );
          checkUpload(local.data, local.ext);
          ensure(sha1 !== target.oldSha1, 'The existing file is identical.');
        }
        const review = replace
          ? {
              preservesDescription: true,
              currentPage: await w.verifyPage({ title: target.title, revisionId: target.baseRevisionId }),
            }
          : await reviewText(w, target.title, revision?.text ?? args.description);
        const previousLogId = (await lastLog(w, kind, target.title))?.logid ?? 0;
        const reviewId = randomUUID();
        const expires = Date.now() + 600_000;
        const details = {
          operation,
          summary: w.attributed(args.summary),
          tag: w.config.tag,
          sha256: local.sha256,
          description: args.description,
          interwikiPrefix: args.interwikiPrefix,
        };
        if (tickets.size >= 8) tickets.delete(tickets.keys().next().value);
        tickets.set(reviewId, {
          ...identity,
          ...details,
          site,
          apiUrl: w.config.apiUrl,
          kind,
          target: { ...target },
          localPath: args.localPath,
          sha1,
          previousLogId,
          expires,
          revision,
        });
        setTimeout(() => tickets.delete(reviewId), 600_000).unref();
        return {
          ...target,
          ...details,
          ...revision,
          ...review,
          reviewId,
          expiresAt: new Date(expires).toISOString(),
          bytes: local.data.length,
          notice: replace
            ? 'Check the old and new file. Only the reviewed same-name warning may be confirmed. There is no atomic revision check.'
            : importing
              ? 'Confirm the source and author. Import lacks an atomic create-only option.'
              : 'Inspect file contents, metadata and license before publication.',
        };
      },
    );
    tool(
      'commit_' + kind,
      'Submit a reviewed ' + kind + ' once, with explicit authorization. Never retry an uncertain result.',
      importing ? approved : { ...approved, confirmReplacement: z.literal(true).optional() },
      async (w: Wiki, args: any, site: string) => {
        const ticket = tickets.get(args.reviewId);
        tickets.delete(args.reviewId);
        ensure(
          ticket &&
            ticket.site === site &&
            ticket.apiUrl === w.config.apiUrl &&
            ticket.tag === w.config.tag &&
            ticket.kind === kind &&
            args.reviewed &&
            Date.now() < ticket.expires,
          'Invalid or expired transfer review.',
        );
        return commit(w, ticket, Boolean(args.confirmReplacement));
      },
      true,
    );
  }
}
