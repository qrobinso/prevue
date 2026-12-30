import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { NotificationProvider, NotificationScope, useNotifications } from '.';
import type { OverlayApi, OverlayData } from '.';

let overlay: OverlayApi;
function Grab() { overlay = useNotifications().overlay; return null; }

const soon: OverlayData = { placement: 'right', label: 'Starting in 1 minute', title: 'Saltwater Kings' };
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe('broadcast overlays', () => {
  const behind = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    behind.mockClear();
    render(<NotificationProvider><div onClick={behind}><NotificationScope><Grab /></NotificationScope></div></NotificationProvider>);
  });
  afterEach(() => vi.useRealTimers());

  it('tunes from a click without also clicking the view behind', () => {
    const onClick = vi.fn();
    act(() => overlay.show('soon', 10, { ...soon, onClick }));
    fireEvent.click(screen.getByRole('button', { name: /Saltwater Kings/ }));
    expect(onClick).toHaveBeenCalledOnce();
    expect(behind).not.toHaveBeenCalled();
  });

  it('can air again after being dismissed when the owner hides it', () => {
    const show = () => act(() => overlay.show('soon', 10, { ...soon, onDismiss: () => overlay.hide('soon') }));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Close notification' }));
    tick(600);
    expect(screen.queryByText('Saltwater Kings')).toBeNull();
    show();
    expect(screen.getByText('Saltwater Kings')).toBeInTheDocument();
  });

  it('closes on Back before the view behind sees it, but not from under a dialog', () => {
    const back = vi.fn();
    const press = () => fireEvent.keyDown(document.body, { key: 'Escape' });
    window.addEventListener('keydown', back);
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    try {
      act(() => overlay.show('soon', 10, soon));
      document.body.append(dialog);
      press();
      tick(600);
      expect(back).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Saltwater Kings')).toBeInTheDocument();
      dialog.remove();
      press();
      tick(600);
      expect(back).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('Saltwater Kings')).toBeNull();
      press();
      expect(back).toHaveBeenCalledTimes(2);
    } finally {
      dialog.remove();
      window.removeEventListener('keydown', back);
    }
  });

  it('swaps now watching for up next in the same panel, then leaves on time', () => {
    act(() => overlay.show('promo', 5, { placement: 'left', label: 'Now watching', title: 'One', autoDismissMs: 10_000 }));
    tick(5000);
    act(() => overlay.show('promo', 5, { placement: 'left', label: 'Up next', title: 'Two', autoDismissMs: 10_000 }));
    expect(screen.getByText('One')).toBeInTheDocument();
    tick(300);
    expect(screen.getByText('Two')).toBeInTheDocument();
    tick(4700);
    tick(600);
    expect(screen.queryByText('Two')).toBeNull();
  });
});
