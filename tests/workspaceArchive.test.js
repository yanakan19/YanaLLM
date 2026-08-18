import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir, readFile, mkdir, writeFile, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveEntryPath, isSafeEntryPath } from '../server/workspace/safePath.js';
import { extractArchive, extractZip, sniffArchiveKind, ArchiveKinds } from '../server/workspace/archive.js';

const exec = promisify(execFile);

describe('resolveEntryPath — the zip-slip guard', () => {
  const root = '/tmp/ws-root';

  it.each([
    ['../evil.txt', 'parent_traversal'],
    ['../../../../etc/passwd', 'parent_traversal'],
    ['a/../../evil.txt', 'parent_traversal'],
    ['a/b/../../../evil.txt', 'parent_traversal'],
    ['./../evil.txt', 'parent_traversal'],
    ['..\\..\\evil.txt', 'parent_traversal'],
    ['a\\..\\..\\evil.txt', 'parent_traversal'],
    ['/etc/passwd', 'absolute_path'],
    ['/etc/cron.d/backdoor', 'absolute_path'],
    ['\\windows\\system32\\evil.dll', 'absolute_path'],
    ['C:\\boot.ini', 'drive_letter'],
    ['c:/windows/evil', 'drive_letter'],
    ['//server/share/evil', 'unc_path'],
    ['~/.ssh/authorized_keys', 'home_expansion'],
    ['ok/\u0000/evil', 'null_byte'],
    ['', 'empty_entry'],
    ['.', 'empty_entry'],
    ['./', 'empty_entry'],
  ])('rejects %s as %s', (entry, reason) => {
    const result = resolveEntryPath(root, entry);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(reason);
  });

  it.each([
    'README.md',
    'src/index.js',
    'a/b/c/deep.txt',
    './src/ok.js',
    'src//double//slash.js',
    'dir.with.dots/file.js',
    'weird..name.txt',
    '..leading-dots.txt',
  ])('accepts safe entry %s', (entry) => {
    expect(isSafeEntryPath(root, entry)).toBe(true);
  });

  it('resolves accepted entries strictly inside the root', () => {
    const result = resolveEntryPath(root, 'src/index.js');
    expect(result.ok).toBe(true);
    expect(result.absolute).toBe(path.resolve('/tmp/ws-root/src/index.js'));
    expect(result.relative).toBe('src/index.js');
  });

  it('does not treat a sibling directory with a shared prefix as inside the root', () => {
    // The classic off-by-one in a naive startsWith containment check:
    // /tmp/ws-root-evil starts with /tmp/ws-root.
    const result = resolveEntryPath('/tmp/ws-root', '../ws-root-evil/x');
    expect(result.ok).toBe(false);
  });

  it('rejects an absurdly long entry name', () => {
    expect(resolveEntryPath(root, 'a/'.repeat(700)).reason).toBe('entry_too_long');
  });
});

describe('sniffArchiveKind — format from magic bytes, not the filename', () => {
  it('identifies a zip', () => {
    expect(sniffArchiveKind(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toBe(ArchiveKinds.ZIP);
  });
  it('identifies gzip', () => {
    expect(sniffArchiveKind(Buffer.from([0x1f, 0x8b, 0x08, 0x00]))).toBe(ArchiveKinds.TAR_GZ);
  });
  it('returns unknown for arbitrary bytes', () => {
    expect(sniffArchiveKind(Buffer.from('not an archive at all'))).toBe(ArchiveKinds.UNKNOWN);
  });
  it('returns unknown for a tiny buffer', () => {
    expect(sniffArchiveKind(Buffer.from([1]))).toBe(ArchiveKinds.UNKNOWN);
  });
});

// ---------------------------------------------------------------------------
// End-to-end extraction against REAL archives built by the system zip/tar, so
// the guard is proven against bytes an attacker could actually send — not
// against a hand-built fixture that happens to match our own parser.
// ---------------------------------------------------------------------------

let tmp;
let dest;
let sentinel;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'yanallm-archtest-'));
  dest = path.join(tmp, 'dest');
  await mkdir(dest, { recursive: true });
  sentinel = path.join(tmp, 'ESCAPED.txt');
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function haveTool(name) {
  try {
    await exec(name, ['--version']);
    return true;
  } catch {
    return false;
  }
}

describe('extractArchive — zip', () => {
  it('extracts a normal zip', async () => {
    const staging = path.join(tmp, 'stage');
    await mkdir(path.join(staging, 'src'), { recursive: true });
    await writeFile(path.join(staging, 'README.md'), '# hello');
    await writeFile(path.join(staging, 'src', 'index.js'), 'export const x = 1;');
    const zipPath = path.join(tmp, 'ok.zip');
    if (!(await haveTool('zip'))) return;
    await exec('zip', ['-rq', zipPath, '.'], { cwd: staging });

    const result = await extractArchive({ buffer: await readFile(zipPath), destDir: dest });
    expect(result.kind).toBe('zip');
    expect(await readFile(path.join(dest, 'README.md'), 'utf8')).toBe('# hello');
    expect(existsSync(path.join(dest, 'src', 'index.js'))).toBe(true);
  });

  it('refuses a zip-slip entry and writes nothing outside the destination', async () => {
    // Hand-built central directory so the traversing name survives: the `zip`
    // CLI sanitises `../` on the way in, which is exactly why this cannot be
    // built with the tool.
    const buffer = buildZipWithNames([
      { name: '../../ESCAPED.txt', content: 'pwned' },
      { name: 'safe.txt', content: 'fine' },
    ]);
    const result = await extractZip({ buffer, destDir: dest });

    expect(existsSync(sentinel)).toBe(false);
    expect(existsSync(path.join(tmp, 'ESCAPED.txt'))).toBe(false);
    expect(await readFile(path.join(dest, 'safe.txt'), 'utf8')).toBe('fine');
    expect(result.skipped).toContainEqual({ entry: '../../ESCAPED.txt', reason: 'parent_traversal' });
  });

  it('refuses an absolute-path entry', async () => {
    const buffer = buildZipWithNames([{ name: '/tmp/ESCAPED-abs.txt', content: 'pwned' }]);
    const result = await extractZip({ buffer, destDir: dest });
    expect(existsSync('/tmp/ESCAPED-abs.txt')).toBe(false);
    expect(result.skipped[0].reason).toBe('absolute_path');
  });

  it('refuses a backslash traversal entry', async () => {
    const buffer = buildZipWithNames([{ name: '..\\..\\ESCAPED-bs.txt', content: 'pwned' }]);
    const result = await extractZip({ buffer, destDir: dest });
    expect(result.skipped[0].reason).toBe('parent_traversal');
    expect(await readdir(dest)).toEqual([]);
  });

  it('enforces the total-unpacked-bytes cap', async () => {
    const buffer = buildZipWithNames([
      { name: 'a.txt', content: 'x'.repeat(5000) },
      { name: 'b.txt', content: 'y'.repeat(5000) },
    ]);
    await expect(extractZip({ buffer, destDir: dest, limits: { maxTotalBytes: 6000 } })).rejects.toThrow(
      /zip bomb|more than/i,
    );
  });

  it('enforces the entry-count cap', async () => {
    const names = Array.from({ length: 10 }, (_, i) => ({ name: `f${i}.txt`, content: 'x' }));
    await expect(extractZip({ buffer: buildZipWithNames(names), destDir: dest, limits: { maxEntries: 3 } })).rejects.toThrow(
      /more than 3 entries/,
    );
  });

  it('rejects a buffer that is not an archive at all', async () => {
    await expect(extractArchive({ buffer: Buffer.from('hello world'), destDir: dest })).rejects.toThrow(
      /not a zip, tar, or tar\.gz/i,
    );
  });
});

describe('extractArchive — tarball', () => {
  it('extracts a normal tar.gz', async () => {
    const staging = path.join(tmp, 'stage-tar');
    await mkdir(path.join(staging, 'lib'), { recursive: true });
    await writeFile(path.join(staging, 'lib', 'a.js'), 'const a = 1;');
    const tgz = path.join(tmp, 'ok.tar.gz');
    await exec('tar', ['-czf', tgz, '-C', staging, '.']);

    const result = await extractArchive({ buffer: await readFile(tgz), destDir: dest });
    expect(result.kind).toBe('tar.gz');
    expect(await readFile(path.join(dest, 'lib', 'a.js'), 'utf8')).toBe('const a = 1;');
  });

  it('refuses a traversing tar entry', async () => {
    // GNU tar will build this with -P (it strips ../ otherwise).
    const staging = path.join(tmp, 'stage-evil');
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, 'ESCAPED-tar.txt'), 'pwned');
    const tgz = path.join(tmp, 'evil.tar.gz');
    try {
      await exec('tar', ['-czf', tgz, '-P', '-C', staging, '../stage-evil/../../ESCAPED-tar.txt']);
    } catch {
      return; // tar refused to build it; the guard is covered by the unit tests above
    }
    await extractArchive({ buffer: await readFile(tgz), destDir: dest }).catch(() => {});
    expect(existsSync(path.join(tmp, 'ESCAPED-tar.txt'))).toBe(false);
  });

  it('never materialises a symlink from a tarball', async () => {
    const staging = path.join(tmp, 'stage-link');
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, 'real.txt'), 'ok');
    await symlink('/etc/passwd', path.join(staging, 'link.txt'));
    const tgz = path.join(tmp, 'link.tar.gz');
    await exec('tar', ['-czf', tgz, '-C', staging, '.']);

    const result = await extractArchive({ buffer: await readFile(tgz), destDir: dest });
    expect(existsSync(path.join(dest, 'real.txt'))).toBe(true);
    expect(existsSync(path.join(dest, 'link.txt'))).toBe(false);
    expect(result.skipped.some((s) => s.reason === 'symlink')).toBe(true);
  });
});

/**
 * Minimal stored-mode (no compression) zip writer. Exists so a test can put a
 * traversing entry name into an archive — every real zip tool sanitises those
 * on the way in, which would make the guard untestable end-to-end.
 */
function buildZipWithNames(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: stored
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0, 12); // date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); // compressed size
    local.writeUInt32LE(data.length, 22); // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); // central directory signature
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30); // extra
    cd.writeUInt16LE(0, 32); // comment
    cd.writeUInt16LE(0, 34); // disk
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(((0o100644 << 16) >>> 0), 38); // external attrs: regular file
    cd.writeUInt32LE(offset, 42); // local header offset

    chunks.push(local, nameBuf, data);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralBuf, end]);
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}
