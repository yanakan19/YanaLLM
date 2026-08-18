import path from 'node:path';

// The zip-slip guard. An archive entry name is attacker-controlled text, and
// the classic exploit is an entry literally called `../../../../etc/cron.d/x`
// (or `/etc/passwd`, or `C:\boot.ini`, or `foo/../../bar` which only escapes
// after normalisation). Extractors that call `path.join(dest, entry.name)`
// without checking write straight outside the destination.
//
// Two independent checks run here, deliberately overlapping:
//   (a) a syntactic pass that rejects absolute paths, drive letters, UNC paths
//       and any `..` segment before normalisation, and
//   (b) a containment pass that resolves the joined path and requires it to sit
//       under the destination root.
// (b) alone is the real guarantee; (a) exists so the rejection reason is
// specific and so a platform quirk in path.resolve cannot silently widen (b).

export const MAX_ENTRY_PATH_CHARS = 1024;

function reject(reason) {
  return { ok: false, reason };
}

/**
 * Resolves an archive entry name against a destination root.
 * Returns `{ ok: true, absolute, relative }` or `{ ok: false, reason }`.
 * Never throws, never touches the filesystem.
 */
export function resolveEntryPath(root, entryName) {
  if (typeof entryName !== 'string' || !entryName) return reject('empty_entry');
  if (entryName.length > MAX_ENTRY_PATH_CHARS) return reject('entry_too_long');
  if (entryName.includes('\u0000')) return reject('null_byte');

  // Windows-style separators must be normalised BEFORE the `..` scan, or
  // `..\..\evil` slips past a scan that only splits on `/`.
  const normalisedSeparators = entryName.replace(/\\/g, '/');

  // UNC before the plain-absolute check: `//server/share` also starts with a
  // `/`, and the more specific reason is the more useful one to report.
  if (normalisedSeparators.startsWith('//')) return reject('unc_path');
  if (normalisedSeparators.startsWith('/')) return reject('absolute_path');
  if (/^[a-zA-Z]:/.test(normalisedSeparators)) return reject('drive_letter');
  if (normalisedSeparators.startsWith('~')) return reject('home_expansion');

  const segments = normalisedSeparators.split('/');
  if (segments.some((s) => s === '..')) return reject('parent_traversal');

  const relative = segments.filter((s) => s && s !== '.').join('/');
  if (!relative) return reject('empty_entry');

  const rootResolved = path.resolve(root);
  const absolute = path.resolve(rootResolved, relative);
  // Containment check. The trailing-separator comparison is what stops
  // `/tmp/ws-evil` from passing as "inside" `/tmp/ws`.
  if (absolute !== rootResolved && !absolute.startsWith(rootResolved + path.sep)) {
    return reject('escapes_root');
  }
  return { ok: true, absolute, relative };
}

/** Convenience predicate for filter callbacks. */
export function isSafeEntryPath(root, entryName) {
  return resolveEntryPath(root, entryName).ok === true;
}
