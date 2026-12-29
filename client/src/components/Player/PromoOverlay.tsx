import { useEffect, useRef, useCallback } from 'react';
import type { Channel, ScheduleProgram } from '../../types';
import { usePref } from '../../hooks/usePref';
import { useNotifications } from '../../notifications';
import { featureWhen, isFeatureDue, pickFeature, promoArt, relevanceScore, startMsOf } from './promoPicks';

export interface PromoOverlayHandle {
  trigger: () => void;
}

/** Duration the "Starting Soon" promo stays on screen (ms). */
const STARTING_SOON_DURATION_MS = 10_000;
const STARTING_SOON_ID = 'starting-soon';
const STARTING_SOON_PRIORITY = 10; // Lower than iconic scene (20)

const PROMO_ID = 'promo-card';
const PROMO_PRIORITY = 5; // Lower than starting-soon (10) and iconic scene (20)

const FEATURE_ID = 'feature';
const FEATURE_PRIORITY = 4; // Lowest: an ad never bumps anything else
const FEATURE_DURATION_MS = 9_000;

/** Quiet time after tuning in, and between promos that could air at any minute. */
const INITIAL_DELAY_MS = 15_000;
const COOLDOWN_MS = 3 * 60 * 1000;

// Module-level so moving between the guide and the player doesn't replay the hourly ad.
let lastFeatureAt = 0;
let lastFeatureItemId: string | null = null;

interface PromoOverlayProps {
  currentProgram: ScheduleProgram;
  upcomingPrograms: ScheduleProgram[];
  isInterstitial: boolean;
  enabled: boolean;
  /** Separate toggle for "Starting Soon" cross-channel notifications */
  startingSoonEnabled: boolean;
  /** Separate toggle for the hourly bottom-quarter ad */
  featureEnabled: boolean;
  creditsVisible: boolean;
  /** Full schedule map for cross-channel "Starting Soon" lookup */
  scheduleByChannel?: Map<number, ScheduleProgram[]>;
  /** Channel list for resolving channel names */
  channels?: Channel[];
  /** Current channel ID so we skip it when searching other channels */
  currentChannelId?: number;
  /** Ref handle for imperative trigger (e.g. keyboard shortcut) */
  triggerRef?: React.MutableRefObject<PromoOverlayHandle | null>;
  /** Called when user clicks a "Starting Soon" promo — receives the target channel ID */
  onTuneChannel?: (channelId: number) => void;
}

/** Return the next :00 and :30 wall-clock marks that fall within the program window. */
function schedulePromoTimes(startMs: number, endMs: number): number[] {
  const now = Date.now();
  const effectiveStart = Math.max(startMs, now) + 30_000;
  const effectiveEnd = endMs - 120_000;

  if (effectiveEnd <= effectiveStart) return [];

  const firstMark = new Date(effectiveStart);
  firstMark.setSeconds(0, 0);
  if (firstMark.getMinutes() % 30 !== 0) {
    const m = firstMark.getMinutes();
    firstMark.setMinutes(m < 30 ? 30 : 60);
  }
  if (firstMark.getTime() < effectiveStart) {
    firstMark.setMinutes(firstMark.getMinutes() + 30);
  }

  const times: number[] = [];
  let t = firstMark.getTime();
  while (t <= effectiveEnd) {
    times.push(t);
    t += 30 * 60 * 1000;
  }

  return times;
}

function findStartingSoon(
  scheduleByChannel: Map<number, ScheduleProgram[]>,
  currentChannelId: number,
  currentProgram: ScheduleProgram,
): { program: ScheduleProgram; channelId: number } | null {
  const now = Date.now();
  const oneMinFromNow = now + 60_000;
  const contentType = currentProgram.content_type;

  let best: {
    program: ScheduleProgram;
    channelId: number;
    score: number;
    startsAt: number;
  } | null = null;

  for (const [channelId, programs] of scheduleByChannel) {
    if (channelId === currentChannelId) continue;
    for (const p of programs) {
      if (p.type !== 'program') continue;
      const startMs = startMsOf(p);
      if (startMs <= now || startMs > oneMinFromNow) continue;
      if (contentType && p.content_type !== contentType) continue;
      const score = relevanceScore(p, currentProgram);
      if (!best || score > best.score || (score === best.score && startMs < best.startsAt)) {
        best = { program: p, channelId, score, startsAt: startMs };
      }
    }
  }

  return best ? { program: best.program, channelId: best.channelId } : null;
}

const SLOT_DURATION_MS = 5000;

export default function PromoOverlay({
  currentProgram,
  upcomingPrograms,
  isInterstitial,
  enabled,
  startingSoonEnabled,
  featureEnabled,
  creditsVisible,
  scheduleByChannel,
  channels,
  currentChannelId,
  triggerRef,
  onTuneChannel,
}: PromoOverlayProps) {
  const scheduledTimesRef = useRef<number[]>([]);
  const sequenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startAppearanceRef = useRef<() => void>(() => {});
  const startingSoonShownRef = useRef<string | null>(null);
  const startingSoonLastShownAt = useRef<number>(0);
  const programStartedAtRef = useRef<number>(Date.now());
  const promoVisibleRef = useRef(false);

  const [clockFormat] = usePref('clock_format', '12h');
  const { overlay } = useNotifications();
  const { show: showNotification, hide: hideNotification } = overlay;

  const clearSequenceTimer = useCallback(() => {
    if (sequenceTimerRef.current) {
      clearTimeout(sequenceTimerRef.current);
      sequenceTimerRef.current = null;
    }
  }, []);

  const nextProgram = upcomingPrograms[0] ?? null;

  const hidePromo = useCallback(() => {
    promoVisibleRef.current = false;
    clearSequenceTimer();
    hideNotification(PROMO_ID);
  }, [clearSequenceTimer, hideNotification]);

  const showPromoForProgram = useCallback((prog: ScheduleProgram, label: string, totalMs: number) => {
    promoVisibleRef.current = true;
    showNotification(PROMO_ID, PROMO_PRIORITY, {
      placement: 'left',
      label,
      title: prog.title,
      subtitle: prog.subtitle || [prog.year, prog.rating].filter(Boolean).join(', ') || undefined,
      autoDismissMs: totalMs,
      onDismiss: hidePromo,
    });
  }, [showNotification, hidePromo]);

  // Start the two-phase promo sequence
  const startAppearance = useCallback(() => {
    if (isInterstitial || creditsVisible || !enabled) return;

    clearSequenceTimer();
    const totalMs = nextProgram ? SLOT_DURATION_MS * 2 : SLOT_DURATION_MS;
    showPromoForProgram(currentProgram, 'Now watching', totalMs);

    if (nextProgram) {
      sequenceTimerRef.current = setTimeout(() => {
        const startTime = new Date(nextProgram.start_time)
          .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: clockFormat !== '24h' });
        showPromoForProgram(nextProgram, `Up next at ${startTime}`, totalMs);
        sequenceTimerRef.current = setTimeout(() => {
          hidePromo();
        }, SLOT_DURATION_MS);
      }, SLOT_DURATION_MS);
    } else {
      sequenceTimerRef.current = setTimeout(() => {
        hidePromo();
      }, SLOT_DURATION_MS);
    }
  }, [currentProgram, nextProgram, isInterstitial, creditsVisible, enabled, clockFormat, clearSequenceTimer, showPromoForProgram, hidePromo]);

  startAppearanceRef.current = startAppearance;

  // Expose imperative trigger handle
  useEffect(() => {
    if (triggerRef) {
      triggerRef.current = { trigger: startAppearance };
    }
    return () => {
      if (triggerRef) triggerRef.current = null;
    };
  }, [triggerRef, startAppearance]);

  // Schedule promo appearances when program changes
  useEffect(() => {
    programStartedAtRef.current = Date.now();

    hidePromo();
    startingSoonShownRef.current = null;
    hideNotification(STARTING_SOON_ID);
    hideNotification(FEATURE_ID);

    if (!enabled || currentProgram.type === 'interstitial') {
      scheduledTimesRef.current = [];
      return;
    }

    const startMs = startMsOf(currentProgram);
    const endMs = currentProgram.end_ms ?? new Date(currentProgram.end_time).getTime();
    scheduledTimesRef.current = schedulePromoTimes(startMs, endMs);

    const interval = setInterval(() => {
      const now = Date.now();
      const times = scheduledTimesRef.current;
      const idx = times.findIndex((t) => t <= now);
      if (idx >= 0) {
        scheduledTimesRef.current = times.filter((_, i) => i !== idx);
        startAppearanceRef.current();
      }
    }, 1000);

    return () => {
      clearInterval(interval);
      clearSequenceTimer();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProgram.media_item_id, currentProgram.start_time, currentProgram.end_time, currentProgram.start_ms, currentProgram.end_ms, currentProgram.type, enabled, clearSequenceTimer]);

  // "Starting Soon" — check every second for a matching program about to start on another channel
  useEffect(() => {
    if (!startingSoonEnabled || !scheduleByChannel || !channels || currentChannelId == null) return;

    const interval = setInterval(() => {
      if (isInterstitial || creditsVisible || promoVisibleRef.current) return;

      if (Date.now() - programStartedAtRef.current < INITIAL_DELAY_MS) return;
      if (Date.now() - Math.max(startingSoonLastShownAt.current, lastFeatureAt) < COOLDOWN_MS) return;

      const match = findStartingSoon(scheduleByChannel, currentChannelId, currentProgram);
      if (!match) return;

      if (match.program.media_item_id === startingSoonShownRef.current) return;
      startingSoonShownRef.current = match.program.media_item_id;
      startingSoonLastShownAt.current = Date.now();

      const ch = channels.find((c) => c.id === match.channelId);

      showNotification(STARTING_SOON_ID, STARTING_SOON_PRIORITY, {
        placement: 'right',
        label: 'Starting in 1 minute',
        title: match.program.title,
        subtitle: match.program.subtitle || ch?.name,
        artUrl: promoArt(match.program),
        slab: ch && { top: 'CH', main: String(ch.number) },
        autoDismissMs: STARTING_SOON_DURATION_MS,
        pauseOnHover: true,
        // Unregister on dismiss, or the scope would block every later one too.
        onDismiss: () => hideNotification(STARTING_SOON_ID),
        onClick: onTuneChannel ? () => {
          onTuneChannel(match.channelId);
          hideNotification(STARTING_SOON_ID);
        } : undefined,
      });
    }, 1000);

    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startingSoonEnabled, scheduleByChannel, channels, currentChannelId, currentProgram, isInterstitial, creditsVisible, showNotification, hideNotification, onTuneChannel]);

  // Feature ad — about once an hour, never close to another promo
  useEffect(() => {
    if (!featureEnabled || !scheduleByChannel || !channels || isInterstitial || creditsVisible) return;

    const interval = setInterval(() => {
      const now = Date.now();
      if (promoVisibleRef.current || !isFeatureDue(now, lastFeatureAt)) return;
      if (now - programStartedAtRef.current < INITIAL_DELAY_MS) return;
      if (now - startingSoonLastShownAt.current < COOLDOWN_MS) return;

      const pick = pickFeature(scheduleByChannel, currentProgram, now, lastFeatureItemId);
      const ch = pick && channels.find((c) => c.id === pick.channelId);
      if (!pick || !ch) return;
      lastFeatureAt = now;
      lastFeatureItemId = pick.program.media_item_id;

      const startMs = startMsOf(pick.program);
      const time = new Date(startMs)
        .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: clockFormat !== '24h' })
        .replace(/\s?[AP]M$/, '');
      showNotification(FEATURE_ID, FEATURE_PRIORITY, {
        placement: 'banner',
        label: `${featureWhen(startMs)} on ${ch.name}`,
        title: pick.program.title,
        subtitle: pick.program.subtitle || [pick.program.year, pick.program.rating].filter(Boolean).join(', ') || undefined,
        artUrl: promoArt(pick.program),
        slab: { top: `CH ${ch.number}`, main: time },
        autoDismissMs: FEATURE_DURATION_MS,
        pauseOnHover: true,
        onDismiss: () => hideNotification(FEATURE_ID),
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [featureEnabled, scheduleByChannel, channels, currentProgram, isInterstitial, creditsVisible, clockFormat, showNotification, hideNotification]);

  // Suppress if conditions change mid-display
  useEffect(() => {
    if (promoVisibleRef.current && (isInterstitial || creditsVisible || !enabled)) {
      hidePromo();
    }
    if (isInterstitial || creditsVisible) {
      hideNotification(STARTING_SOON_ID);
      hideNotification(FEATURE_ID);
    }
  }, [isInterstitial, creditsVisible, enabled, hideNotification, hidePromo]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      hideNotification(STARTING_SOON_ID);
      hideNotification(PROMO_ID);
      hideNotification(FEATURE_ID);
    };
  }, [hideNotification]);

  return null; // All rendering handled by NotificationScope
}
