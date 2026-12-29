// ── Toast ──────────────────────────────────────────
export type ToastVariant = 'success' | 'error' | 'info' | 'warn';

export interface ToastOptions {
  message: string;
  variant?: ToastVariant;
  /** Auto-dismiss after ms. 0 = sticky. Default: 3500. */
  duration?: number;
  /** Provide to update/replace an existing toast in place. */
  id?: string;
}

// ── Confirm ────────────────────────────────────────
export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

// ── Overlay (bottom, priority-queued, view-scoped) ──
export interface OverlayData {
  /** Where it airs: this channel (left), another channel (right), or a bottom-quarter banner. */
  placement: 'left' | 'right' | 'banner';
  label: string;
  title: string;
  subtitle?: string;
  /** Let the title and subtitle run over several lines (left placement). */
  wrap?: boolean;
  /** Solid colour block carrying a channel number, time or countdown. */
  slab?: { top: string; main: string };
  artUrl?: string;
  /** Auto-dismiss after this many ms. 0 = stay until dismissed. */
  autoDismissMs?: number;
  /** Pause auto-dismiss on mouse hover. */
  pauseOnHover?: boolean;
  /** Called when the overlay is dismissed (X button, swipe, auto-dismiss). */
  onDismiss?: () => void;
  /** Make the whole panel a button. */
  onClick?: () => void;
}

export interface OverlayApi {
  /** Show or update an overlay. Higher priority wins. */
  show: (id: string, priority: number, data: OverlayData) => void;
  /** Remove an overlay by id. */
  hide: (id: string) => void;
}

// ── Internal shapes ────────────────────────────────
export interface ToastItem {
  id: string;
  message: string;
  variant: ToastVariant;
  duration: number;
  createdAt: number;
}

export interface ConfirmItem {
  id: string;
  options: ConfirmOptions;
  resolve: (value: boolean) => void;
}
