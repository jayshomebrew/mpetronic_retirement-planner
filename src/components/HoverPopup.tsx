import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Hover popup rendered in a portal with fixed positioning so it can never be clipped by the
 * table's scroll container or the panel header. It attaches to its parent element, opens on
 * hover, and picks above/below placement from the space available in the viewport.
 */
export const HoverPopup: React.FC<{
  align?: 'center' | 'right';
  className?: string;
  children: React.ReactNode;
}> = ({ align = 'center', className = '', children }) => {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const reposition = useCallback(() => {
    const host = anchorRef.current?.parentElement;
    const popup = popupRef.current;
    if (!host || !popup) return;
    const rect = host.getBoundingClientRect();
    const h = popup.offsetHeight;
    const w = popup.offsetWidth;
    const margin = 8;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const placeBelow = spaceBelow >= h || spaceBelow >= spaceAbove;
    let top = placeBelow ? rect.bottom + margin : rect.top - margin - h;
    top = Math.min(Math.max(top, margin), Math.max(margin, window.innerHeight - h - margin));
    let left = align === 'right' ? rect.right - w : rect.left + rect.width / 2 - w / 2;
    left = Math.min(Math.max(left, margin), Math.max(margin, window.innerWidth - w - margin));
    setPos({ top, left });
  }, [align]);

  useEffect(() => {
    const host = anchorRef.current?.parentElement;
    if (!host) return;
    const show = () => setOpen(true);
    const hide = () => {
      setOpen(false);
      setPos(null);
    };
    host.addEventListener('mouseenter', show);
    host.addEventListener('mouseleave', hide);
    return () => {
      host.removeEventListener('mouseenter', show);
      host.removeEventListener('mouseleave', hide);
    };
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
    };
  }, [open, reposition]);

  return (
    <>
      <span ref={anchorRef} className="hidden" aria-hidden="true" />
      {open &&
        createPortal(
          <div
            ref={popupRef}
            style={{
              position: 'fixed',
              top: pos?.top ?? 0,
              left: pos?.left ?? 0,
              visibility: pos ? 'visible' : 'hidden',
            }}
            className={`bg-slate-950/95 backdrop-blur-md border border-slate-800 rounded-2xl shadow-2xl z-[90] text-xs text-slate-300 pointer-events-none font-sans normal-case ${className}`}
          >
            {children}
          </div>,
          document.body
        )}
    </>
  );
};
