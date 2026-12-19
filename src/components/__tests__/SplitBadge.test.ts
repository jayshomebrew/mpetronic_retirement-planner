import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SplitBadge } from '../SplitBadge';

const render = (props: { totalCents?: number; rowCount?: number }) =>
  renderToStaticMarkup(createElement(SplitBadge, props));

describe('SplitBadge', () => {
  it('shows the receipt total and describes the receipt on hover', () => {
    const html = render({ totalCents: 8420, rowCount: 3 });
    expect(html).toContain('$84.20');
    expect(html).toContain('title="Part of a split receipt: 3 rows, $84.20 total"');
  });

  it('uses the singular for a one-row receipt', () => {
    expect(render({ totalCents: 2500, rowCount: 1 })).toContain('1 row, $25.00 total');
  });

  it('falls back to a plain label when the total is unknown', () => {
    const html = render({});
    expect(html).toContain('title="Part of a split receipt"');
    expect(html).not.toContain('$');
  });

  it('keeps the amber pill look used in the expense list', () => {
    expect(render({ totalCents: 100 })).toContain('bg-amber-500/15 text-amber-300 border border-amber-500/30');
  });
});
