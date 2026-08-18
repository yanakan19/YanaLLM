import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import * as tar from 'tar';
import { resolveEntryPath } from './safePath.js';

// Archive extraction. Two well-audited libraries do the format parsing —
// yauzl (zip) and node-tar (tar/tar.gz) — because hand-rolling a zip central
// directory parser is exactly the kind of code that grows CVEs. What we do NOT
// delegate is the path safety decision: every entry name from either library is
// run through our own resolveEntryPath (see safePath.js) before anything is
// written, so the zip-slip guard is one testable function rather than trust in
// a dependency's internals.
//
// Beyond path traversal, three other archive-shaped attacks are bounded here:
//   - zip bombs: total uncompressed bytes and entry count are capped, and the
//     caps are enforced DURING extraction, not from the declared header sizes
//     (which an attacker writes).
//   - symlink escapes: a symlink entry pointing at /etc plus a later regular
//     entry writing "through" it escapes the root even with per-entry path
//     checks. We simply refuse to create links of any kind.
//   - device/fifo entries: refused for the same reason.

export const ARCHIVE_LIMITS = Object.freeze({
  maxEntries: Number(process.env.WORKSPACE_MAX_ARCHIVE_ENTRIES) || 20_000,
  maxTotalBytes: Number(process.env.WORKSPACE_MAX_ARCHIVE_UNPACKED_BYTES) || 200 * 1024 * 1024,
  maxEntryBytes: Number(process.env.WORKSPACE_MAX_ARCHIVE_ENTRY_BYTES) || 32 * 1024 * 1024,
});

export const ArchiveKinds = Object.freeze({ ZIP: 'zip', TAR: 'tar', TAR_GZ: 'tar.gz', UNKNOWN: 'unknown' });

/**
 * Identifies an archive from its magic bytes rather than its filename or the
 * Content-Type header, both of which the uploader controls.
 */
export function sniffArchiveKind(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return ArchiveKinds.UNKNOWN;
  // "PK\x03\x04" (and the empty/spanned variants PK\x05\x06 / PK\x07\x08).
  if (buffer[0] === 0x50 && buffer[1] === 0x4b && [0x03, 0x05, 0x07].includes(buffer[2])) return ArchiveKinds.ZIP;
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) return ArchiveKinds.TAR_GZ; // gzip
  // A plain tar carries "ustar" at offset 257.
  if (buffer.length > 262 && buffer.subarray(257, 262).toString('latin1') === 'ustar') return ArchiveKinds.TAR;
  return ArchiveKinds.UNKNOWN;
}

class ExtractError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function budget(limits) {
  const l = { ...ARCHIVE_LIMITS, ...(limits ?? {}) };
  let entries = 0;
  let bytes = 0;
  return {
    limits: l,
    countEntry() {
      entries += 1;
      if (entries > l.maxEntries) {
        throw new ExtractError('too_many_entries', `Archive has more than ${l.maxEntries} entries.`);
      }
    },
    addBytes(n) {
      bytes += n;
      if (bytes > l.maxTotalBytes) {
        throw new ExtractError(
          'archive_too_large_unpacked',
          `Archive unpacks to more than ${l.maxTotalBytes} bytes — refusing (possible zip bomb).`,
        );
      }
    },
    get stats() {
      return { entries, bytes };
    },
  };
}

/**
 * Extracts a zip buffer into destDir.
 * Skipped entries (unsafe paths, symlinks, oversize members) are reported in
 * `skipped` rather than silently dropped, so a caller can surface them.
 */
export function extractZip({ buffer, destDir, limits } = {}) {
  const b = budget(limits);
  const skipped = [];

  return new Promise((resolve, reject) => {
    // decodeStrings:false hands us the raw filename bytes rather than letting
    // yauzl validate and decode them. Two deliberate reasons:
    //   1. yauzl's own path check emits a FATAL error on the zipfile, aborting
    //      the whole import. One hostile entry should be SKIPPED, not destroy a
    //      legitimate 500-file upload.
    //   2. It makes OUR guard the load-bearing one, so the zip-slip tests
    //      exercise the code we actually rely on instead of a dependency's
    //      internals that a version bump could quietly change.
    yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: true, decodeStrings: false }, (openErr, zip) => {
      if (openErr) return reject(new ExtractError('bad_archive', `Not a readable zip: ${openErr.message}`));

      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try {
          zip.close();
        } catch {
          /* already closed */
        }
        reject(err);
      };

      zip.on('error', (err) => fail(new ExtractError('bad_archive', String(err?.message ?? err))));
      zip.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ ...b.stats, skipped });
      });

      zip.on('entry', (entry) => {
        (async () => {
          b.countEntry();

          // With decodeStrings:false the name is a Buffer. Decode as UTF-8 and
          // reject anything that did not round-trip: a name carrying invalid
          // sequences is either corrupt or an encoding-confusion attempt, and
          // either way it is not something we want to create a file from.
          const nameBuf = Buffer.isBuffer(entry.fileName) ? entry.fileName : Buffer.from(String(entry.fileName));
          const name = nameBuf.toString('utf8');
          if (name.includes('\uFFFD')) {
            skipped.push({ entry: name, reason: 'undecodable_name' });
            return zip.readEntry();
          }

          const isDir = name.endsWith('/');
          const resolved = resolveEntryPath(destDir, name);
          if (!resolved.ok) {
            skipped.push({ entry: name, reason: resolved.reason });
            return zip.readEntry();
          }

          // The unix mode lives in the top 16 bits of externalFileAttributes.
          // S_IFLNK (0xA000) means symlink — never materialise one.
          const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
          const fileType = unixMode & 0xf000;
          if (fileType === 0xa000) {
            skipped.push({ entry: name, reason: 'symlink' });
            return zip.readEntry();
          }
          if (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000) {
            skipped.push({ entry: name, reason: 'not_a_regular_file' });
            return zip.readEntry();
          }

          if (isDir) {
            await mkdir(resolved.absolute, { recursive: true });
            return zip.readEntry();
          }
          if (entry.uncompressedSize > b.limits.maxEntryBytes) {
            skipped.push({ entry: name, reason: 'entry_too_large' });
            return zip.readEntry();
          }

          await mkdir(path.dirname(resolved.absolute), { recursive: true });
          const readStream = await new Promise((res, rej) =>
            zip.openReadStream(entry, (err, stream) => (err ? rej(err) : res(stream))),
          );

          // Count real bytes off the stream, not entry.uncompressedSize: the
          // header is attacker-written and a bomb lies about it.
          let entryBytes = 0;
          readStream.on('data', (chunk) => {
            entryBytes += chunk.length;
            if (entryBytes > b.limits.maxEntryBytes) {
              readStream.destroy(new ExtractError('entry_too_large', `Entry ${name} exceeds the per-file cap.`));
            }
          });

          await pipeline(readStream, createWriteStream(resolved.absolute));
          b.addBytes(entryBytes);
          zip.readEntry();
        })().catch(fail);
      });

      zip.readEntry();
    });
  });
}

/**
 * Extracts a tar / tar.gz buffer into destDir. node-tar streams from a file, so
 * the buffer is spooled to a temp file first and removed afterwards.
 */
export async function extractTarball({ buffer, destDir, gzip = true, limits } = {}) {
  const b = budget(limits);
  const skipped = [];
  const spoolDir = await mkdtemp(path.join(os.tmpdir(), 'yanallm-spool-'));
  const spoolPath = path.join(spoolDir, 'upload.tar');
  await writeFile(spoolPath, buffer);

  try {
    await mkdir(destDir, { recursive: true });
    await tar.x({
      file: spoolPath,
      cwd: destDir,
      gzip,
      // Both of these are node-tar's own guards; ours runs in `filter` too.
      preservePaths: false,
      strip: 0,
      // Never let a warning (odd header, unknown type) abort the whole import.
      onwarn: () => {},
      filter: (entryPath, entry) => {
        b.countEntry();
        if (entry.type !== 'File' && entry.type !== 'Directory') {
          // Covers SymbolicLink, Link, CharacterDevice, BlockDevice, FIFO.
          skipped.push({ entry: entryPath, reason: entry.type === 'SymbolicLink' || entry.type === 'Link' ? 'symlink' : 'not_a_regular_file' });
          return false;
        }
        const resolved = resolveEntryPath(destDir, entryPath);
        if (!resolved.ok) {
          skipped.push({ entry: entryPath, reason: resolved.reason });
          return false;
        }
        if (entry.type === 'File') {
          if (entry.size > b.limits.maxEntryBytes) {
            skipped.push({ entry: entryPath, reason: 'entry_too_large' });
            return false;
          }
          b.addBytes(entry.size);
        }
        return true;
      },
    });
    return { ...b.stats, skipped };
  } finally {
    await rm(spoolDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Dispatches on sniffed magic bytes. Throws ExtractError with a `code`. */
export async function extractArchive({ buffer, destDir, limits } = {}) {
  const kind = sniffArchiveKind(buffer);
  if (kind === ArchiveKinds.ZIP) return { kind, ...(await extractZip({ buffer, destDir, limits })) };
  if (kind === ArchiveKinds.TAR_GZ) return { kind, ...(await extractTarball({ buffer, destDir, gzip: true, limits })) };
  if (kind === ArchiveKinds.TAR) return { kind, ...(await extractTarball({ buffer, destDir, gzip: false, limits })) };
  throw new ExtractError('unsupported_archive', 'Upload is not a zip, tar, or tar.gz archive.');
}

export { ExtractError };
