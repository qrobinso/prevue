import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X } from '@phosphor-icons/react';
import type { OverlayData } from './types';

interface OverlayRendererProps {
  /** The current overlay data, or null when idle. */
  data: OverlayData | null;
  /** Controls visibility. When false, triggers exit animation then notifies onExited. */
  visible: boolean;
  /** User swipe/X button dismiss. Consumer should flip visible to false. */
  onDismiss: () => void;
  /** Called after exit animation completes. */
  onExited: () => void;
}

const SWIPE_THRESHOLD = 40;
const EXIT_TRANSITION_MS = 550;
const TEXT_SWAP_MS = 300;
const LIFT_GAP_PX = 10;

/** Broadcast-style lower third ("snipe"): a flat panel that wipes on, then its text rises. */
export default function OverlayRenderer({
  data,
  visible,
  onDismiss,
  onExited,
}: OverlayRendererProps) {
  const [rendered, setRendered] = useState(false);

  const layerRef = useRef<HTMLDivElement>(null);
  const snipeRef = useRef<HTMLDivElement>(null);
  const touchStartY = useRef<number | null>(null);
  const exitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissStartedAt = useRef(0);
  const dismissRemaining = useRef(0);

  // When the headline changes in place, slide the old text out before the new text rises.
  const textKey = data ? `${data.label}|${data.title}` : '';
  const [shownKey, setShownKey] = useState(textKey);
  const lastShown = useRef(data);
  const swapping = textKey !== shownKey;
  if (!swapping) lastShown.current = data;
  const text = lastShown.current;

  useEffect(() => {
    if (!swapping) return;
    const timer = setTimeout(() => setShownKey(textKey), TEXT_SWAP_MS);
    return () => clearTimeout(timer);
  }, [swapping, textKey]);

  const clearDismissTimer = useCallback(() => {
    if (dismissTimer.current) {
      clearTimeout(dismissTimer.current);
      dismissTimer.current = null;
    }
  }, []);

  useEffect(() => {
    if (visible) {
      if (exitTimer.current) {
        clearTimeout(exitTimer.current);
        exitTimer.current = null;
      }
      setRendered(true);
    } else if (rendered) {
      clearDismissTimer();
      exitTimer.current = setTimeout(() => {
        setRendered(false);
        onExited();
      }, EXIT_TRANSITION_MS);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const autoDismissMs = data?.autoDismissMs ?? 0;
  const pauseOnHover = data?.pauseOnHover ?? false;

  useEffect(() => {
    if (visible && autoDismissMs > 0) {
      dismissStartedAt.current = Date.now();
      dismissRemaining.current = autoDismissMs;
      dismissTimer.current = setTimeout(() => onDismiss(), autoDismissMs);
      return () => clearDismissTimer();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, autoDismissMs]);

  useEffect(() => {
    return () => {
      if (exitTimer.current) clearTimeout(exitTimer.current);
      clearDismissTimer();
    };
  }, [clearDismissTimer]);

  // Tell the host view how far to lift subtitles and controls so nothing is covered.
  useLayoutEffect(() => {
    const layer = layerRef.current;
    const host = layer?.parentElement;
    if (!visible || !layer || !host || !snipeRef.current) return;
    const lift = layer.offsetHeight - snipeRef.current.offsetTop + LIFT_GAP_PX;
    host.style.setProperty('--snipe-lift', `${lift}px`);
    return () => { host.style.removeProperty('--snipe-lift'); };
  }, [visible, rendered, data, shownKey]);

  const handleMouseEnter = useCallback(() => {
    if (!pauseOnHover || !dismissTimer.current) return;
    const elapsed = Date.now() - dismissStartedAt.current;
    dismissRemaining.current = Math.max(0, dismissRemaining.current - elapsed);
    clearDismissTimer();
  }, [pauseOnHover, clearDismissTimer]);

  const handleMouseLeave = useCallback(() => {
    if (!pauseOnHover || dismissRemaining.current <= 0 || !visible) return;
    dismissStartedAt.current = Date.now();
    dismissTimer.current = setTimeout(() => onDismiss(), dismissRemaining.current);
  }, [pauseOnHover, visible, onDismiss]);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    e.stopPropagation();
    touchStartY.current = e.touches[0].clientY;
  }, []);

  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    e.stopPropagation();
    if (touchStartY.current === null) return;
    const deltaY = e.changedTouches[0].clientY - touchStartY.current;
    touchStartY.current = null;
    if (deltaY > SWIPE_THRESHOLD) onDismiss();
  }, [onDismiss]);

  if (!rendered || !data || !text) return null;

  const { onClick, slab } = data;
  const Panel = onClick ? 'button' : 'div';

  return (
    <div className="snipe-layer" ref={layerRef}>
      <div
        ref={snipeRef}
        className={[
          'snipe',
          `snipe--${data.placement}`,
          data.wrap && 'snipe--wrap',
          pauseOnHover && 'snipe--pausable',
          !visible && 'snipe--exiting',
        ].filter(Boolean).join(' ')}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        // Keep Enter/Space on the snipe from also reaching the view behind it.
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
      >
        <Panel
          className="snipe-panel"
          {...(onClick && {
            type: 'button' as const,
            onClick: (e: React.MouseEvent) => { e.stopPropagation(); onClick(); },
          })}
        >
          {data.placement === 'left' && <span className="snipe-edge" />}
          {data.artUrl && (
            <span className="snipe-art">
              <img src={data.artUrl} alt="" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
            </span>
          )}
          <span key={shownKey} className={`snipe-text${swapping ? ' snipe-text--out' : ''}`}>
            <span className="snipe-label">{text.label}</span>
            <span className="snipe-title">{text.title}</span>
            {text.subtitle && <span className="snipe-subtitle">{text.subtitle}</span>}
          </span>
          {slab && (
            <span className="snipe-slab">
              <small>{slab.top}</small>
              {slab.main}
            </span>
          )}
          {autoDismissMs > 0 && (
            <span className="snipe-timer" style={{ animationDuration: `${autoDismissMs}ms` }} />
          )}
        </Panel>
        <button
          type="button"
          className="snipe-close"
          onClick={(e) => { e.stopPropagation(); onDismiss(); }}
          aria-label="Close notification"
        >
          <X size={16} weight="bold" />
        </button>
      </div>
    </div>
  );
}
