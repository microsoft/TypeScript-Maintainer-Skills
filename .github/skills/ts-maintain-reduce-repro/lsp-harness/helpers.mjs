// Small helpers for writing LSP scenarios. Import what you need.

/**
 * Find a cursor marker in source text and return its 0-based LSP position
 * plus the source with the marker stripped out.
 *
 *   const { text, position } = markerPosition("foo.b/*|*\/", "/*|*\/");
 *
 * Default marker is `/*|*\/` (a comment so the file still parses if you forget
 * to strip it). You can use any string, e.g. "<<>>".
 *
 * @param {string} src
 * @param {string} [marker="/*|*\/"]
 * @returns {{ text: string, position: {line:number, character:number} }}
 */
export function markerPosition(src, marker = "/*|*/") {
  const idx = src.indexOf(marker);
  if (idx < 0) throw new Error(`marker ${JSON.stringify(marker)} not found`);
  const before = src.slice(0, idx);
  const line = (before.match(/\n/g) || []).length;
  const lastNl = before.lastIndexOf("\n");
  const character = idx - (lastNl + 1);
  const text = src.slice(0, idx) + src.slice(idx + marker.length);
  return { text, position: { line, character } };
}

/**
 * Find multiple named (fourslash-style) markers and return all positions plus
 * the cleaned source. Markers look like `/*a*\/`, `/*b*\/`, ... The name is
 * whatever is between the comment delimiters.
 *
 *   const { text, positions } = markers("foo./*a*\/; bar./*b*\/;");
 *   // positions.a -> {line, character}, positions.b -> {line, character}
 *
 * Positions account for earlier markers being stripped, so they are correct in
 * the cleaned text. Use this for repros that probe several locations.
 *
 * @param {string} src
 * @returns {{ text: string, positions: Record<string, {line:number, character:number}> }}
 */
export function markers(src) {
  const re = /\/\*([A-Za-z0-9_]+)\*\//g;
  const positions = {};
  let cleaned = "";
  let lastIndex = 0;
  let m;
  while ((m = re.exec(src)) !== null) {
    cleaned += src.slice(lastIndex, m.index);
    const line = (cleaned.match(/\n/g) || []).length;
    const lastNl = cleaned.lastIndexOf("\n");
    positions[m[1]] = { line, character: cleaned.length - (lastNl + 1) };
    lastIndex = m.index + m[0].length;
  }
  cleaned += src.slice(lastIndex);
  return { text: cleaned, positions };
}

/** Normalize a completion response (CompletionList | CompletionItem[] | null). */
export function completionItems(result) {
  if (!result) return [];
  return Array.isArray(result) ? result : result.items || [];
}

/** Get the set of completion labels. */
export function completionLabels(result) {
  return completionItems(result).map((i) => i.label);
}

/** Assertion that throws with a clear message; tracked by makeChecker(). */
export function makeChecker() {
  const failures = [];
  let count = 0;
  const check = (cond, message) => {
    count++;
    if (cond) {
      console.log(`  \u2713 ${message}`);
    } else {
      console.log(`  \u2717 ${message}`);
      failures.push(message);
    }
    return !!cond;
  };
  check.summary = () => ({ count, failures });
  return check;
}
