import { Minimatch } from 'minimatch';

interface CompiledPattern {
  matches(candidatePath: string, name: string): boolean;
}

// Patterns are compiled once per excludedPaths list: a sync checks every file
// of the workspace, each with all its parent folders.
const compiledLists = new WeakMap<readonly string[], CompiledPattern[]>();

function compile(pattern: string): CompiledPattern {
  const withoutTrailingSlash = pattern.replace(/\/$/, '');
  const anchored = withoutTrailingSlash.startsWith('/');
  const body = anchored ? withoutTrailingSlash.slice(1) : withoutTrailingSlash;
  // Without a slash the pattern is about a name, wherever it is.
  const matchesNameAtAnyDepth = !anchored && !body.includes('/');
  const glob = new Minimatch(body, { matchBase: matchesNameAtAnyDepth, dot: true });
  return {
    // The plain comparison covers names such as "[id]", which as a glob would
    // match a single letter only.
    matches: (candidatePath, name) =>
      candidatePath === body || (matchesNameAtAnyDepth && name === body) || glob.match(candidatePath),
  };
}

/**
 * True when a workspace-relative path ('/' separated) is covered by one of the
 * patterns, by the rules of a .gitignore at the workspace root (register I-04):
 * a pattern without a slash matches a file or folder of that name at any depth,
 * one with a slash belongs to the workspace root, and a matching folder covers
 * everything in it. Negations (!) are not supported.
 */
export function isExcludedPath(relativePath: string, patterns: readonly string[]): boolean {
  let compiledPatterns = compiledLists.get(patterns);
  if (!compiledPatterns) {
    compiledPatterns = patterns.map(compile);
    compiledLists.set(patterns, compiledPatterns);
  }
  const segments = relativePath.split('/');
  let candidatePath = '';
  for (const segment of segments) {
    candidatePath = candidatePath === '' ? segment : `${candidatePath}/${segment}`;
    if (compiledPatterns.some(compiledPattern => compiledPattern.matches(candidatePath, segment))) {
      return true;
    }
  }
  return false;
}
