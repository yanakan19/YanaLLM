// A deliberately small .gitignore matcher. Full gitignore semantics are a
// surprisingly deep spec (nested ignore files, per-directory precedence,
// `**` in every position, negation interacting with parent-directory
// exclusion). We implement the subset that actually changes which files get
// indexed in practice, and the failure mode is chosen on purpose: when a
// pattern is beyond us we DON'T ignore the file, so the worst case is that
// indexing sees a file it did not need to — never that it silently skips one
// the user expects to be able to ask about.
//
// Supported: comments (#), blank lines, trailing-slash directory patterns,
// leading-slash anchoring, negation (!), `*`, `?`, `**`, and character classes.
// Not supported: escaped `#`/`!`/trailing-space subtleties, nested .gitignore
// files below the repo root.

/** Turns one gitignore glob into an anchored RegExp over a posix relative path. */
function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // `**/` matches zero or more directories; a bare `**` matches anything.
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*'; // a single * never crosses a directory boundary
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[') {
      const close = glob.indexOf(']', i + 1);
      if (close === -1) {
        out += '\\[';
      } else {
        let cls = glob.slice(i + 1, close);
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
        out += `[${cls}]`;
        i = close;
      }
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return out;
}

/** Parses .gitignore text into rule objects. */
export function parseIgnoreRules(text) {
  const rules = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    let pattern = line;
    let negated = false;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1);
    }

    let dirOnly = false;
    if (pattern.endsWith('/')) {
      dirOnly = true;
      pattern = pattern.slice(0, -1);
    }
    if (!pattern) continue;

    // A pattern containing a slash anywhere but the end is anchored to the
    // repo root; one without is matched against any path segment.
    const anchored = pattern.startsWith('/') || pattern.slice(0, -1).includes('/');
    if (pattern.startsWith('/')) pattern = pattern.slice(1);

    const body = globToRegExp(pattern);
    const source = anchored ? `^${body}(?:/.*)?$` : `^(?:.*/)?${body}(?:/.*)?$`;
    let re;
    try {
      re = new RegExp(source);
    } catch {
      continue; // unparseable pattern => ignore the rule, not the file
    }
    rules.push({ raw: line, negated, dirOnly, re });
  }
  return rules;
}

/**
 * Last matching rule wins, which is what git does — that is how a later `!x`
 * un-ignores something an earlier rule caught.
 */
export function isIgnored(relPath, rules, { isDir = false } = {}) {
  const p = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir && !rule.re.test(p)) continue;
    if (rule.dirOnly && !isDir) {
      // A `build/` rule still hides files *inside* build/, which the
      // `(?:/.*)?` tail in the compiled source already matches.
      if (!rule.re.test(p)) continue;
    }
    if (rule.re.test(p)) ignored = !rule.negated;
  }
  return ignored;
}
