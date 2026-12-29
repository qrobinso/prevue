import type { ScheduleProgram } from '../../types';
import { sanitizeImageUrl } from '../../utils/sanitize';

const FEATURE_MIN_LEAD_MS = 20 * 60_000;
const FEATURE_MAX_LEAD_MS = 4 * 60 * 60_000;
/** Quarter past keeps the ad clear of the :00 / :30 now-and-next promos. */
const FEATURE_FROM_MINUTE = 15;
const FEATURE_UNTIL_MINUTE = 25;
const FEATURE_GAP_MS = 50 * 60_000;

export function startMsOf(program: ScheduleProgram): number {
  return program.start_ms ?? new Date(program.start_time).getTime();
}

export function promoArt(program: ScheduleProgram): string | undefined {
  const url = program.backdrop_url || program.thumbnail_url || program.banner_url;
  if (!url) return undefined;
  return sanitizeImageUrl(`${url}${url.includes('?') ? '&' : '?'}maxWidth=960`) ?? undefined;
}

export function relevanceScore(candidate: ScheduleProgram, current: ScheduleProgram): number {
  const shared = candidate.genres?.filter((g) => current.genres?.includes(g)).length ?? 0;
  const sameRating = current.rating && candidate.rating === current.rating ? 1 : 0;
  return shared * 2 + sameRating;
}

/** The hourly ad airs once in the :15–:25 window. */
export function isFeatureDue(now: number, lastAiredAt: number): boolean {
  const minute = new Date(now).getMinutes();
  return minute >= FEATURE_FROM_MINUTE && minute < FEATURE_UNTIL_MINUTE
    && now - lastAiredAt >= FEATURE_GAP_MS;
}

/** Pick something later on any channel, closest in taste to what's on; soonest wins a tie. */
export function pickFeature(
  scheduleByChannel: Map<number, ScheduleProgram[]>,
  current: ScheduleProgram,
  now: number,
  lastItemId: string | null,
): { program: ScheduleProgram; channelId: number } | null {
  let best: { program: ScheduleProgram; channelId: number } | null = null;
  let bestScore = -1;
  for (const [channelId, programs] of scheduleByChannel) {
    for (const program of programs) {
      const lead = startMsOf(program) - now;
      if (program.type !== 'program' || lead < FEATURE_MIN_LEAD_MS || lead > FEATURE_MAX_LEAD_MS) continue;
      if (program.media_item_id === current.media_item_id || program.media_item_id === lastItemId) continue;
      const score = relevanceScore(program, current);
      if (score > bestScore || (score === bestScore && best && startMsOf(program) < startMsOf(best.program))) {
        best = { program, channelId };
        bestScore = score;
      }
    }
  }
  return best;
}

/** "Tonight" from 6 PM to 5 AM, as TV would say it; otherwise "Later today". */
export function featureWhen(startMs: number): string {
  const hour = new Date(startMs).getHours();
  return hour >= 18 || hour < 5 ? 'Tonight' : 'Later today';
}
