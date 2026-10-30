// Lightweight SQL statement classification for the admin playground and saved
// leaderboards.
//
// This is a convenience guard, not a security boundary: a deployment that lets
// untrusted people use the admin page should still give the app a read-only
// database user. The guard exists so "allow write" and "save as leaderboard"
// cannot be bypassed by hiding a write behind a comment or a locking read.

const READ_KEYWORDS = new Set([
  'select',
  'show',
  'describe',
  'desc',
  'explain',
  'table',
  'values',
]);

const STATEMENT_KEYWORDS = new Set(['select', 'insert', 'update', 'delete', 'replace']);

/**
 * Remove SQL comments while leaving quoted strings and identifiers untouched.
 * MySQL executable comments (the `/*!` form) are deliberately not treated as
 * ordinary comments; callers must reject those separately.
 */
function stripComments(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < sql.length) {
        const c = sql[i];
        out += c;
        if (c === '\\' && quote !== '`' && i + 1 < sql.length) {
          out += sql[i + 1];
          i += 2;
          continue;
        }
        if (c === quote) {
          // Doubled quotes are escapes in SQL strings/identifiers.
          if (quote !== '`' && sql[i + 1] === quote) {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }

    if (ch === '#') {
      i += 1;
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

/** Replace quoted strings/identifiers with spaces, for keyword regex checks. */
function stripQuoted(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ' ';
      i += 1;
      while (i < sql.length) {
        const c = sql[i];
        if (c === '\\' && quote !== '`' && i + 1 < sql.length) {
          i += 2;
          continue;
        }
        if (c === quote) {
          if (quote !== '`' && sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Words that appear at parenthesis depth zero, in order. Quoted strings and
 * identifiers are skipped, so `SELECT 'delete'` is not mistaken for a write.
 */
function topLevelWords(sql) {
  const words = [];
  let depth = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < sql.length) {
        const c = sql[i];
        if (c === '\\' && quote !== '`' && i + 1 < sql.length) {
          i += 2;
          continue;
        }
        if (c === quote) {
          if (quote !== '`' && sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j += 1;
      if (depth === 0) words.push(sql.slice(i, j).toLowerCase());
      i = j;
      continue;
    }

    i += 1;
  }

  return words;
}

function isSelectWords(words) {
  if (words[0] === 'with') {
    const main = words.find((word) => STATEMENT_KEYWORDS.has(word));
    return main === 'select';
  }
  return words[0] === 'select';
}

/** True when `sql` is a read-only statement the admin playground may run freely. */
export function isReadOnlyStatement(sql) {
  const text = String(sql || '');
  // Executable comments can hide arbitrary statements from the classifier.
  if (/\/\*!/.test(text)) return false;

  const cleaned = stripComments(text).trim();
  if (!cleaned) return false;

  const words = topLevelWords(cleaned);
  const first = words[0];

  if (first === 'with') {
    if (!isSelectWords(words)) return false;
  } else if (!READ_KEYWORDS.has(first)) {
    return false;
  }

  // `EXPLAIN ANALYZE` actually executes the inner statement on MySQL, so a
  // DML statement hidden behind it still needs the write opt-in. Plain
  // `EXPLAIN DELETE` only produces a plan and is safe.
  if (first === 'explain') {
    const analyzeIndex = words.indexOf('analyze');
    if (analyzeIndex !== -1) {
      const inner = words
        .slice(analyzeIndex + 1)
        .find((word) => STATEMENT_KEYWORDS.has(word) || word === 'table' || word === 'values');
      if (inner && inner !== 'select' && inner !== 'table' && inner !== 'values') {
        return false;
      }
    }
  }

  // These start with SELECT but write outside the transaction or take locks.
  const unquoted = stripQuoted(cleaned);
  // A second statement after a semicolon must not ride along with a read-only
  // first statement. (The pool also disables multipleStatements, but the guard
  // should not depend on that configuration.)
  if (/;\s*\S/.test(unquoted)) return false;
  if (/\binto\s+(outfile|dumpfile)\b/i.test(unquoted)) return false;
  if (/\bfor\s+(update|share)\b/i.test(unquoted)) return false;
  if (/\block\s+in\s+share\s+mode\b/i.test(unquoted)) return false;

  return true;
}

/**
 * True when `sql` is a single SELECT (or WITH ... SELECT) statement.
 *
 * This only classifies the statement type. Callers that need to prevent side
 * effects (for example `INTO OUTFILE` or `FOR UPDATE`) must also check
 * `isReadOnlyStatement()`.
 */
export function isSelectStatement(sql) {
  const text = String(sql || '');
  if (/\/\*!/.test(text)) return false;

  const cleaned = stripComments(text).trim();
  if (!cleaned) return false;

  return isSelectWords(topLevelWords(cleaned));
}
