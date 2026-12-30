import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { z } from 'zod';

export const defaultPath = () => join(homedir(), '.config', 'mediawiki-mcp', 'config.json');
export const siteName = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,47}$/)
  .refine((n) => n !== 'constructor');
export function endpoint(value: string, exact = true): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Enter a complete HTTPS URL.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[\x00-\x20\\?#]/.test(value.trim()) ||
    /%2f|%5c/i.test(url.pathname) ||
    (exact && !url.pathname.endsWith('/api.php'))
  ) {
    throw new Error(
      'Use a trusted HTTPS URL with no credentials, query, or fragment. The API path must end in /api.php.',
    );
  }
  return url.href;
}
const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\x00-\x1f\x7f|]+$/);
export const siteSchema = z
  .strictObject({
    apiUrl: z.string().transform((s) => endpoint(s)),
    auth: z.enum(['anonymous', 'oauth', 'bot']).default('anonymous'),
    mode: z.enum(['read', 'edit', 'admin']).default('read'),
    username: label.optional(),
    wikiId: label.optional(),
    botLogin: label.optional(),
    credentialEnv: z
      .string()
      .regex(/^MW_MCP_[A-Z0-9_]{1,80}$/)
      .optional(),
    uploadDir: z.string().refine(isAbsolute).optional(),
    tag: label.optional(),
    summarySuffix: label.optional(),
    instructions: z.string().max(4096).optional(),
    editNamespaces: z.array(z.number().int().nonnegative()).min(1).optional(),
  })
  .superRefine((site, ctx) => {
    if (
      site.auth === 'anonymous' &&
      (site.mode !== 'read' || site.username || site.botLogin || site.credentialEnv)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Anonymous connections must use read mode with no credentials.',
      });
    if (site.auth === 'bot' ? !site.botLogin?.includes('@') : !!site.botLogin)
      ctx.addIssue({ code: 'custom', message: 'Use botLogin (User@BotName) only with bot passwords.' });
  });
export type Profile = z.output<typeof siteSchema>;
export const configSchema = z.strictObject({
  sites: z
    .record(siteName, siteSchema)
    .refine((s) => Object.keys(s).length >= 1 && Object.keys(s).length <= 25),
});
export type Config = z.output<typeof configSchema>;
export async function readConfig(path = defaultPath()): Promise<Config> {
  const raw = await readFile(path, 'utf8').catch((e) => {
    if (e.code === 'ENOENT') throw new Error('No configuration found. Run mediawiki-mcp init.');
    throw new Error('Cannot read the configuration file.');
  });
  try {
    const parsed = JSON.parse(raw);
    if (!parsed.sites || Object.keys(parsed.sites).some((k) => !siteName.safeParse(k).success))
      throw new Error();
    return configSchema.parse(parsed);
  } catch {
    throw new Error('Invalid configuration. Check the schema, site IDs, URL and authentication options.');
  }
}
export async function saveConfig(config: Config, path = defaultPath()) {
  const data = JSON.stringify(configSchema.parse(config), null, 2) + '\n';
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const prior = await lstat(path).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
    return null;
  });
  if (prior && !prior.isFile()) throw new Error('Refusing to replace a non-regular config file.');
  const tmp = path + '.' + randomUUID();
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

// Changing an endpoint or login in the config cannot redirect an existing keyring entry.
export function credentialKey(name: string, p: Profile) {
  return createHash('sha256')
    .update(JSON.stringify([name, p.apiUrl, p.auth, p.botLogin, p.username, p.wikiId]))
    .digest('hex');
}
async function entry(name: string, p: Profile) {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry('mediawiki-mcp-workbench', credentialKey(name, p), {
    linux: { store: 'secret-service' },
  });
}
export async function secretFor(name: string, p: Profile): Promise<string | undefined> {
  if (p.auth === 'anonymous') return;
  let secret: string | undefined;
  try {
    secret = p.credentialEnv ? process.env[p.credentialEnv] : await (await entry(name, p)).getPassword();
  } catch {
    throw new Error('System credential store unavailable. Unlock it or configure credentialEnv.');
  }
  if (!secret || /[\r\n\0]/.test(secret))
    throw new Error('Missing or invalid credential. Check the environment or run init again.');
  return secret;
}
export async function storeSecret(name: string, p: Profile, secret: string) {
  try {
    await (await entry(name, p)).setPassword(secret);
  } catch {
    throw new Error('Could not save to the system credential store. Try credentialEnv instead.');
  }
}
export async function eraseSecret(name: string, p: Profile) {
  if (p.auth === 'anonymous' || p.credentialEnv)
    throw new Error('This site does not use the system credential store.');
  return (await entry(name, p)).deleteCredential();
}
