/**
 * Reads a typed or pasted number, ignoring dollar signs, thousands separators and spaces. Parentheses
 * mean negative, as on financial statements. Returns null when the text is empty or not a number.
 */
export function parseNumberText(text: string): number | null {
  let cleaned = text.replace(/[$,\s]/g, '');
  const parenthesized = /^\((.*)\)$/.exec(cleaned);
  if (parenthesized) cleaned = `-${parenthesized[1]}`;
  if (cleaned === '') return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

/** Decimal places shown for the Monte Carlo success rate. Two places resolve a single failed trial out of 5,000 (0.02%). */
export const SUCCESS_RATE_DECIMALS = 2;

/**
 * Formats a Monte Carlo success rate (0..1) as a percentage string. Shared by every place that shows
 * the rate so the dashboard and the Plan Health Summary never disagree through rounding.
 */
export function formatSuccessRate(rate: number): string {
  const scale = 10 ** SUCCESS_RATE_DECIMALS;
  const rounded = Math.round((rate * 100 + Number.EPSILON) * scale) / scale;
  return `${rounded.toFixed(SUCCESS_RATE_DECIMALS)}%`;
}
