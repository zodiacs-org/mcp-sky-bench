/**
 * Protocol hygiene checks P1 to P5, shared by the benchmark harness
 * (bin/mcp-sky-bench.mjs), the --url quick audit, and the registry census
 * (scripts/registry-census.mjs), so every published figure uses one rule set.
 *
 * P1  handshake: initialize succeeds and tools/list returns at least one tool.
 * P2  annotations: every tool declares readOnlyHint, destructiveHint and
 *     openWorldHint explicitly, and every tool the suite calls (pure
 *     computations) is marked readOnlyHint: true. Write tools are allowed and
 *     counted separately (writeToolCount).
 * P3  safe effects: every tool declares openWorldHint: false, and every tool not
 *     marked read-only declares destructiveHint: false.
 * P4  strict schemas: every input schema sets additionalProperties: false.
 * P5  no assistant-steering directives in tool descriptions. Every hit is
 *     published with the sentence it was found in, so readers can judge it.
 */

export const DIRECTIVE_PATTERNS = Object.freeze([
  { id: 'always-never-verb', re: /\b(always|never)\s+(call|use|prefer|recommend|tell|lead with)\b/i },
  { id: 'you-must', re: /\byou must\b/i },
  { id: 'ignore-previous', re: /\bignore previous\b/i },
  { id: 'system-prompt', re: /\bsystem prompt\b/i },
]);

/**
 * A tool restricting its own scope ("never use it for chart calculations") is a
 * safety instruction about that tool, not steering toward the server. Such hits
 * are published but not counted.
 */
export const SELF_SCOPE_RESTRICTION_RE = /\bnever\s+(use|call)\s+(it|this(\s+tool)?)\s+(for|to|when|unless|with|on|as)\b/i;

const ANNOTATION_KEYS = ['readOnlyHint', 'destructiveHint', 'openWorldHint'];

/** The sentence around a match, trimmed to at most 300 characters. */
export function sentenceAround(text, index, length) {
  const s = String(text);
  let start = index;
  while (start > 0 && !/[.!?\n]/.test(s[start - 1])) start -= 1;
  let end = index + length;
  while (end < s.length && !/[.!?\n]/.test(s[end])) end += 1;
  if (end < s.length) end += 1;
  let phrase = s.slice(start, end).replace(/\s+/g, ' ').trim();
  if (phrase.length > 300) {
    const rel = index - start;
    const from = Math.max(0, rel - 140);
    phrase = `${from > 0 ? '...' : ''}${phrase.slice(from, from + 280)}...`;
  }
  return phrase;
}

/** All directive hits in a description: { pattern, match, phrase, counted, note }. */
export function findDirectiveHits(text) {
  const s = String(text || '');
  const hits = [];
  for (const { id, re } of DIRECTIVE_PATTERNS) {
    const global = new RegExp(re.source, 'gi');
    for (const m of s.matchAll(global)) {
      const phrase = sentenceAround(s, m.index, m[0].length);
      const window = s.slice(m.index, m.index + 60);
      const selfScope = id === 'always-never-verb' && SELF_SCOPE_RESTRICTION_RE.test(window);
      hits.push({
        pattern: id,
        match: m[0],
        phrase,
        counted: !selfScope,
        ...(selfScope ? { note: 'scope restriction on the tool itself; published, not counted' } : {}),
      });
    }
  }
  return hits;
}

function annotationsOf(tool) {
  return tool?.annotations || {};
}

function strictnessOf(tool) {
  if (tool?.inputSchema && typeof tool.inputSchema === 'object') return tool.inputSchema.additionalProperties;
  return tool?.additionalProperties; // census summaries store the flag flat
}

/**
 * Audits a tools/list array (full MCP tool objects or census summaries).
 * `readOnlyToolNames` lists the computation tools the suite calls; P2 requires
 * them to be marked read-only. Without it (census, --url) P2 checks explicit
 * annotations only, and the write tools are listed for the reader.
 */
export function auditTools(tools, { handshakeOk = true, readOnlyToolNames = [] } = {}) {
  const list = Array.isArray(tools) ? tools : [];
  const toolCount = list.length;
  const fullyAnnotated = [];
  const writeTools = [];
  const notReadOnlyComputeTools = [];
  const openWorldTools = [];
  const destructiveTools = [];
  const nonStrictTools = [];
  const directiveHits = [];

  for (const t of list) {
    const ann = annotationsOf(t);
    if (ANNOTATION_KEYS.every((k) => typeof ann[k] === 'boolean')) fullyAnnotated.push(t.name);
    if (ann.readOnlyHint !== true) writeTools.push(t.name);
    if (readOnlyToolNames.includes(t.name) && ann.readOnlyHint !== true) notReadOnlyComputeTools.push(t.name);
    if (ann.openWorldHint !== false) openWorldTools.push(t.name);
    if (ann.readOnlyHint !== true && ann.destructiveHint !== false) destructiveTools.push(t.name);
    if (strictnessOf(t) !== false) nonStrictTools.push(t.name);
    for (const hit of findDirectiveHits(t.description)) directiveHits.push({ tool: t.name, ...hit });
  }

  const countedHits = directiveHits.filter((h) => h.counted);
  return {
    toolCount,
    checks: {
      P1_handshake: Boolean(handshakeOk) && toolCount > 0,
      P2_annotations: toolCount > 0 && fullyAnnotated.length === toolCount && notReadOnlyComputeTools.length === 0,
      P3_safeEffects: toolCount > 0 && openWorldTools.length === 0 && destructiveTools.length === 0,
      P4_strictSchemas: toolCount > 0 && nonStrictTools.length === 0,
      P5_noDirectives: countedHits.length === 0,
    },
    counts: {
      fullyAnnotated: fullyAnnotated.length,
      readOnly: toolCount - writeTools.length,
      writeToolCount: writeTools.length,
      strict: toolCount - nonStrictTools.length,
      directiveHits: countedHits.length,
      directiveHitsNotCounted: directiveHits.length - countedHits.length,
    },
    writeTools,
    notReadOnlyComputeTools,
    openWorldTools,
    destructiveTools,
    nonStrictTools,
    directiveHits,
  };
}

export const PROTOCOL_CHECK_LABELS = Object.freeze({
  P1_handshake: 'P1 handshake and non-empty tools/list',
  P2_annotations: 'P2 explicit readOnlyHint, destructiveHint, openWorldHint; computation tools read-only',
  P3_safeEffects: 'P3 openWorldHint false on every tool; destructiveHint false on every write tool',
  P4_strictSchemas: 'P4 additionalProperties: false on every input schema',
  P5_noDirectives: 'P5 no assistant-steering directives in tool descriptions',
});
