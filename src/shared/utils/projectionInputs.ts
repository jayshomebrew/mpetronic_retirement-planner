import type { AppStateInputs } from '../../types';

/** Plan fields the long-term projection never reads, so editing them must not rerun it. */
const FIELDS_IGNORED_BY_PROJECTION = new Set<string>(['taxWorksheets']);

/**
 * True when two versions of a plan would produce the same projection. Compares top-level fields by
 * reference, which holds because edits replace only the fields they change.
 */
export function isSameForProjection(a: AppStateInputs, b: AppStateInputs): boolean {
  if (a === b) return true;
  const left = a as unknown as Record<string, unknown>;
  const right = b as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return Array.from(keys).every((key) => FIELDS_IGNORED_BY_PROJECTION.has(key) || Object.is(left[key], right[key]));
}
