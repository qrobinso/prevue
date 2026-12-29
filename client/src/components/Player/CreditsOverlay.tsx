import { useEffect } from 'react';
import type { ScheduleProgram } from '../../types';
import { useNotifications } from '../../notifications';
import { promoArt } from './promoPicks';

const CREDITS_ID = 'credits';
const CREDITS_PRIORITY = 30; // Above every other overlay

interface CreditsOverlayProps {
  nextProgram: ScheduleProgram;
  currentProgram: ScheduleProgram | null;
}

/** Bottom-quarter "Up next" banner with a live countdown while the credits roll. */
export default function CreditsOverlay({ nextProgram, currentProgram }: CreditsOverlayProps) {
  const { show, hide } = useNotifications().overlay;

  useEffect(() => {
    const endMs = new Date(currentProgram?.end_time ?? nextProgram.start_time).getTime();
    const startTime = new Date(nextProgram.start_time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((endMs - Date.now()) / 1000));
      show(CREDITS_ID, CREDITS_PRIORITY, {
        placement: 'banner',
        label: `Up next at ${startTime}`,
        title: nextProgram.title,
        subtitle: nextProgram.subtitle || undefined,
        artUrl: promoArt(nextProgram),
        slab: { top: 'Starts in', main: `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}` },
      });
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [nextProgram, currentProgram, show]);

  useEffect(() => () => hide(CREDITS_ID), [hide]);

  return null; // Rendering handled by NotificationScope
}
