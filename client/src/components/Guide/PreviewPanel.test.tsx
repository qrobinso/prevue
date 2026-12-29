import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import PreviewPanel from './PreviewPanel';
import type { ScheduleProgram } from '../../types';
import type { ChannelWithProgram } from '../../services/api';

vi.mock('../../contexts/ProfileContext', () => ({
  usePref: (_key: string, fallback: unknown) => [fallback, vi.fn()],
  useProfile: () => ({ prefs: {}, setPref: vi.fn() }),
}));
vi.mock('../../notifications', () => ({
  NotificationScope: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../Player/InterstitialScreen', () => ({ default: () => null }));
vi.mock('../Player/PromoOverlay', () => ({ default: () => null }));
vi.mock('../Player/IconicSceneOverlay', () => ({ default: () => null }));
vi.mock('../Player/CatchUpOverlay', () => ({ default: () => null }));

const channel = { id: 1, number: 1, name: 'Test Channel' } as ChannelWithProgram;
const program = (id: string) => ({
  media_item_id: id,
  type: 'program',
  title: `Show ${id}`,
  start_time: '2026-01-01T00:00:00.000Z',
  end_time: '2026-01-01T01:00:00.000Z',
  duration_ms: 3600000,
}) as ScheduleProgram;

describe('PreviewPanel guide menu', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function setup() {
    const onMenu = vi.fn();
    const panel = (id: string) => (
      <PreviewPanel channel={channel} program={program(id)} currentTime={new Date()}
        streamingPaused onTune={vi.fn()} onMenuVisibilityChange={onMenu} />
    );
    const view = render(panel('a'));
    const tap = () => {
      fireEvent.click(screen.getAllByText(/^Show /)[0]);
      act(() => { vi.advanceTimersByTime(500); });
    };
    return { onMenu, tap, change: () => view.rerender(panel('b')) };
  }

  it('stays hidden on load and when the programme changes', () => {
    const { onMenu, change } = setup();
    change();
    expect(onMenu).not.toHaveBeenCalledWith(true);
  });

  it('shows on the first tap, hides on the next', () => {
    const { onMenu, tap } = setup();
    tap();
    expect(onMenu).toHaveBeenLastCalledWith(true);
    tap();
    expect(onMenu).toHaveBeenLastCalledWith(false);
  });

  it('hides again on its own after a tap', () => {
    const { onMenu, tap } = setup();
    tap();
    act(() => { vi.advanceTimersByTime(5000); });
    expect(onMenu).toHaveBeenLastCalledWith(false);
  });
});
