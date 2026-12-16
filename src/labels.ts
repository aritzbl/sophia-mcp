/**
 * Page labels (contract §2): the name rules and the shapes the API may answer with.
 * Pure functions, no network.
 */

export const LABEL_MAX_LENGTH = 100;
export const LABELS_PER_PAGE = 50;
export const LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * A Sophia label name from any text: lowercase, accents folded, every other
 * character replaced by `-`, no leading separator, at most 100 characters.
 * Undefined when nothing usable is left.
 */
export function normalizeLabel(name: string): string | undefined {
  const folded = name
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, LABEL_MAX_LENGTH)
    .replace(/[-.]+$/, '');
  return LABEL_PATTERN.test(folded) ? folded : undefined;
}

export interface NormalizedLabels {
  labels: string[];
  warnings: string[];
}

/** Normalized, de-duplicated names in their original order, cut at 50; what was dropped becomes a warning. */
export function normalizeLabels(names: readonly string[]): NormalizedLabels {
  const labels: string[] = [];
  const warnings: string[] = [];
  for (const name of names) {
    const label = normalizeLabel(name);
    if (!label) {
      warnings.push(`label dropped: "${name.slice(0, 40)}" has no usable characters`);
    } else if (!labels.includes(label)) {
      if (labels.length >= LABELS_PER_PAGE) warnings.push(`label dropped: over ${LABELS_PER_PAGE} per page: ${label}`);
      else labels.push(label);
    }
  }
  return { labels, warnings };
}

/** The label names in an API answer: an array of names, an array of {name}, or {labels: …} of either. */
export function labelNamesOf(payload: unknown): string[] {
  const list = Array.isArray(payload) ? payload : (payload as { labels?: unknown } | null)?.labels;
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => (typeof item === 'string' ? item : (item as { name?: unknown } | null)?.name))
    .filter((name): name is string => typeof name === 'string' && name !== '');
}
