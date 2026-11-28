import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { identityItems, type WorkbenchMention, type WorkbenchUpload } from '../../../shared/api.ts';
import { workbenchConfig, type Runtime } from '../config.ts';
import { pathIdentity } from '../wish/workspace.ts';
import { readWorkspaceSource, resolveMemoryEntry } from '../wish/memory-maintainer.ts';

export class WorkbenchError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const idFormat = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const windowsDevice = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const excluded = /^(?:\.git|\.?node_modules|\.env(?:\..*)?|credentials(?:\..*)?|secrets?(?:\..*)?|.*\.(?:pem|key|pfx|p12))$/i;
const metadataName = '.upload.json';

export function contained(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function realDirectory(dir: string) {
  const real = fs.realpathSync.native(dir);
  if (!fs.lstatSync(dir).isDirectory() || pathIdentity(real) !== pathIdentity(dir)) throw new Error('Unsafe directory');
  return real;
}

export function workbenchWorkspace(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096 || !path.isAbsolute(value) || /[\x00-\x1f]/.test(value) ||
      (process.platform === 'win32' && path.parse(value).root.length === 1)) throw new WorkbenchError('Expected an absolute workspace directory');
  const dir = path.resolve(value);
  if (dir.slice(path.parse(dir).root.length).split(path.sep).some(part => excluded.test(part))) throw new WorkbenchError('Workspace is excluded');
  try { return realDirectory(dir); }
  catch { throw new WorkbenchError('Workspace is missing or unsafe'); }
}

function regularFile(file: string) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || pathIdentity(fs.realpathSync.native(file)) !== pathIdentity(file)) throw new Error('Unsafe file');
  return stat;
}

const identitySource = path.posix.join('.project-identity', 'IDENTITY.md');
const memoryDirectory = '.agent-memory';
const memoryIndex = path.posix.join(memoryDirectory, 'INDEX.md');

export function indexedMemory(workspace: string) {
  const entries = new Map<string, string>();
  try {
    const index = readWorkspaceSource(workspace, memoryIndex, 64 * 1024);
    for (const match of (index ?? '').matchAll(/\[([^\]\r\n]{1,240})\]\(([^)\r\n]{1,4096})\)/g)) {
      const relative = match[2].startsWith(memoryDirectory + '/') ? match[2] : path.posix.join(memoryDirectory, match[2]);
      if (relative.split('/').some(piece => excluded.test(piece))) continue;
      try {
        const entry = resolveMemoryEntry(workspace, relative, '.md');
        if (!entry) continue;
        regularFile(path.join(workspace, relative));
        entries.set(relative, match[1]);
      } catch { /* Ignore unsafe or stale index entries. */ }
    }
  } catch { /* Ignore an unsafe or unavailable index. */ }
  return entries;
}

export async function workbenchMentions(input: unknown, query: string | null): Promise<WorkbenchMention[]> {
  const root = workbenchWorkspace(input);
  if ((query?.length ?? 0) > 256 || /[\x00-\x1f]/.test(query ?? '')) throw new WorkbenchError('Invalid mention query');
  const needle = (query ?? '').trim().replaceAll('\\', '/').toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(needle);
  const out: WorkbenchMention[] = [];
  try {
    const source = readWorkspaceSource(root, identitySource, 64 * 1024);
    for (const { id, title } of identityItems(source ?? '', { columnOneOnly: true })) {
      if (matches(id + ' ' + title)) out.push({ kind: 'identity', itemId: id, label: id + ' ' + title, path: identitySource + ' --item ' + id });
    }
  } catch { /* Ignore an unsafe or unavailable identity. */ }
  for (const [relative, label] of indexedMemory(root)) {
    if (matches(label + ' ' + relative)) out.push({ kind: 'memory', label, path: relative });
  }
  let visited = 0;
  async function walk(dir: string, relative: string, depth: number) {
    if (depth > 12 || out.length >= 50 || visited >= 10_000) return;
    try {
      if (dir !== root && !contained(root, realDirectory(dir))) return;
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))) {
        if (++visited > 10_000 || out.length >= 50) break;
        if (excluded.test(entry.name) || entry.name.startsWith('.')) continue;
        const file = path.join(dir, entry.name);
        const rel = relative + entry.name;
        if (entry.isDirectory()) await walk(file, rel + '/', depth + 1);
        else if (entry.isFile() && matches(rel)) {
          try {
            regularFile(file);
            out.push({ kind: 'file', label: rel, path: rel });
          } catch { /* Ignore changed or unsafe paths. */ }
        }
      }
    } catch { /* Ignore inaccessible directories. */ }
  }
  await walk(root, '', 0);
  return out.slice(0, 50);
}

function safeName(value: unknown) {
  const leaf = typeof value === 'string' ? value.split(/[\\/]/).at(-1)! : '';
  const name = leaf.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 120).replace(/[. ]+$/g, '');
  return !name ? 'upload' : windowsDevice.test(name) ? '_' + name : name;
}

function mediaType(value: unknown) {
  return typeof value === 'string' && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(value) && value.length <= 120 ? value.toLowerCase() : 'application/octet-stream';
}

function uploadRoot(rt: Runtime, create: boolean) {
  const home = fs.realpathSync.native(rt.home);
  const dir = path.join(home, workbenchConfig(rt.config).upload_dir_name);
  if (create && !fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  return realDirectory(dir);
}

function imageFile(type: string, bytes: Buffer) {
  return type === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
    type === 'image/jpeg' && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ||
    type === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ||
    type === 'image/gif' && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6));
}

export async function saveUpload(rt: Runtime, req: IncomingMessage, binaryName: string | null): Promise<WorkbenchUpload> {
  const limit = workbenchConfig(rt.config).upload_max_bytes;
  const header = req.headers['content-type'] ?? 'application/octet-stream';
  const type = header.split(';', 1)[0].trim().toLowerCase();
  const maxBody = type === 'application/json' ? Math.ceil(limit / 3) * 4 + 4096 : type === 'multipart/form-data' ? limit + 65536 : limit;
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = Number(req.headers['content-length']) > maxBody;
  if (!tooLarge) for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) { tooLarge = true; break; }
    chunks.push(chunk);
  }
  if (tooLarge) { req.resume(); throw new WorkbenchError('Upload exceeds configured byte limit', 413); }
  let bytes = Buffer.concat(chunks, size);
  let name: unknown = req.headers['x-upload-name'] ?? binaryName;
  let mime: unknown = type;
  if (type === 'application/json') {
    let body;
    try { body = JSON.parse(bytes.toString('utf8')); }
    catch { throw new WorkbenchError('Invalid upload JSON'); }
    const base64 = body?.base64 ?? body?.data;
    if (typeof base64 !== 'string' || base64.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new WorkbenchError('Expected base64 upload data');
    bytes = Buffer.from(base64, 'base64');
    if (bytes.toString('base64') !== base64) throw new WorkbenchError('Invalid base64 upload data');
    name = body.name ?? body.filename;
    mime = body.mimeType;
  } else if (type === 'multipart/form-data') {
    let form: FormData;
    try { form = await new Response(new Uint8Array(bytes), { headers: { 'Content-Type': header } }).formData(); }
    catch { throw new WorkbenchError('Invalid multipart upload'); }
    const files = [...form.values()].filter(value => typeof value !== 'string');
    if (files.length !== 1) throw new WorkbenchError('Expected one multipart file');
    [name, mime] = [files[0].name, files[0].type];
    bytes = Buffer.from(await files[0].arrayBuffer());
  }
  if (!bytes.length) throw new WorkbenchError('Upload is empty');
  if (bytes.length > limit) throw new WorkbenchError('Upload exceeds configured byte limit', 413);
  const id = randomUUID();
  const filename = safeName(name);
  const mimeType = mediaType(mime);
  const root = uploadRoot(rt, true);
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { mode: 0o700 });
  if (!contained(root, realDirectory(dir))) throw new WorkbenchError('Unsafe upload directory', 409);
  const absolutePath = path.join(dir, filename);
  const metadata = { id, name: filename, mimeType, size: bytes.length, isImage: imageFile(mimeType, bytes) };
  fs.writeFileSync(absolutePath, bytes, { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(dir, metadataName), JSON.stringify(metadata), { flag: 'wx', mode: 0o600 });
  return { ...metadata, absolutePath };
}

export function loadAttachments(rt: Runtime, value: unknown): WorkbenchUpload[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) throw new WorkbenchError('Expected at most 16 attachment IDs');
  return [...new Set(value.map(entry => typeof entry === 'string' ? entry : entry?.id))].map(id => {
    if (typeof id !== 'string' || !idFormat.test(id)) throw new WorkbenchError('Invalid attachment ID');
    try {
      const dir = realDirectory(path.join(uploadRoot(rt, false), id));
      const file = path.join(dir, metadataName);
      if (regularFile(file).size > 4096) throw new Error('Invalid upload metadata');
      const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (metadata.id !== id || typeof metadata.name !== 'string' || safeName(metadata.name) !== metadata.name ||
          metadata.mimeType !== mediaType(metadata.mimeType) || typeof metadata.isImage !== 'boolean') throw new Error('Invalid upload metadata');
      const absolutePath = path.join(dir, metadata.name);
      const size = regularFile(absolutePath).size;
      if (size !== metadata.size || size <= 0 || size > workbenchConfig(rt.config).upload_max_bytes) throw new Error('Invalid attachment size');
      return { id, name: metadata.name, mimeType: metadata.mimeType, size, isImage: metadata.isImage, absolutePath };
    } catch { throw new WorkbenchError('Attachment is unavailable or unsafe'); }
  });
}
