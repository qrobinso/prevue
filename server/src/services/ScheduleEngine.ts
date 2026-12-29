import type Database from 'better-sqlite3';
import seedrandom from 'seedrandom';
import type { ChannelParsed, ScheduleProgram, ScheduleBlockParsed, MediaItem } from '../types/index.js';
import type { MediaProvider } from './MediaProvider.js';
import * as queries from '../db/queries.js';
import { generateSeed } from '../utils/crypto.js';
import { getBlockStart, getBlockEnd, getNextBlockStart, getBlockHours, snapForwardTo15Min } from '../utils/time.js';
import { getHdrFlag } from '../utils/hdr.js';
import { NOW_PLAYING_PRESET_ID } from '../data/channelPresets.js';

const DEFAULT_TRAILER_DURATION_MS = 150_000; // 2.5 min, used when yt-dlp duration not yet probed
const MIN_TRAILER_DURATION_MS = 30_000;      // ignore trailers shorter than this

const EPISODE_RUN_LENGTH_MIN = 2;
const EPISODE_RUN_LENGTH_MAX = 5;
const MAX_GAP_MS = 30 * 60 * 1000; // Maximum 30-minute gap before we try to fill it
const INTERSTITIAL_FALLBACK_MS = 5 * 60 * 1000; // Minimal interstitial when no content fits (was 30 min)
const COOLDOWN_HOURS = 24; // Avoid reusing same program within this many hours
const COOLDOWN_HOURS_MOVIE_CHANNEL = 8; // Shorter cooldown for movie-only channels = more back-to-back content
const MOVIE_POOL_SIZE = 20; // Pick randomly from top N candidates (more = more variety)
const MIN_REPEAT_GAP_MS = 2 * 60 * 60 * 1000; // Don't re-schedule same episode within 2 hours of schedule time
const GENRE_LOOKBACK = 3; // How many recent items to check for genre saturation
const MAX_SERIES_RUNS_PER_BLOCK = 3; // No series gets more than 3 episode runs in a 24h block

/** Kids/family ratings (US); everything else is treated as adult so we don't mix with kids. */
const KIDS_RATINGS = new Set([
  'g', 'pg', 'tv-y', 'tv-y7', 'tv-y7-fv', 'tv-g', 'tv-pg'
]);

function getRatingBucket(rating: string | undefined): 'kids' | 'adult' {
  if (!rating) return 'adult';
  return KIDS_RATINGS.has(rating.toLowerCase().trim()) ? 'kids' : 'adult';
}

function isUnratedOrNotRated(rating: string | undefined): boolean {
  if (!rating || rating.trim() === '') return true;
  return rating.toLowerCase().trim() === 'not rated';
}


/** Extract a human-readable resolution label from Jellyfin MediaSources.
 *  Checks all MediaSources and picks the highest resolution video stream. */
function getResolutionLabel(item: MediaItem): string | null {
  if (!Array.isArray(item.MediaSources) || item.MediaSources.length === 0) return null;
  let maxHeight = 0;
  for (const source of item.MediaSources) {
    const streams = source.MediaStreams;
    if (!Array.isArray(streams)) continue;
    const video = streams.find(s => s.Type === 'Video');
    if (!video) continue;
    // Use Height if available, otherwise infer from Width (assuming 16:9)
    const h = video.Height || (video.Width ? Math.round(video.Width * 9 / 16) : 0);
    if (h > maxHeight) maxHeight = h;
  }
  if (maxHeight === 0) return null;
  if (maxHeight >= 2160) return '4K';
  if (maxHeight >= 1080) return '1080p';
  if (maxHeight >= 720) return '720p';
  if (maxHeight >= 480) return '480p';
  return 'SD';
}

/**
 * Score how "fresh" an item's genres are relative to recently scheduled content.
 * Returns 0.0 (all genres recently seen) to 1.0 (completely fresh genres).
 */
function genreFreshnessScore(itemGenres: string[] | undefined, recentGenres: string[][]): number {
  if (!itemGenres || itemGenres.length === 0) return 0.5;
  if (recentGenres.length === 0) return 1.0;

  const recentFlat = new Map<string, number>();
  for (const genreList of recentGenres) {
    for (const g of genreList) {
      recentFlat.set(g.toLowerCase(), (recentFlat.get(g.toLowerCase()) || 0) + 1);
    }
  }
  if (recentFlat.size === 0) return 1.0;

  let overlapCount = 0;
  for (const g of itemGenres) {
    if (recentFlat.has(g.toLowerCase())) overlapCount++;
  }
  return 1.0 - (overlapCount / itemGenres.length);
}

/**
 * Score how well an item's duration fits a remaining time gap.
 * Returns 0.0 (exceeds gap) to 1.0 (fills 90-100% of gap).
 */
function durationFitScore(durationMs: number, remainingMs: number): number {
  if (durationMs <= 0 || remainingMs <= 0) return 0.0;
  if (durationMs > remainingMs) return 0.0;
  const ratio = durationMs / remainingMs;
  if (ratio >= 0.9) return 1.0;
  if (ratio >= 0.7) return 0.8;
  if (ratio >= 0.5) return 0.6;
  return 0.3 + (ratio * 0.6);
}

/**
 * Compute a selection weight for an item combining community rating and genre freshness.
 */
function computeSelectionWeight(
  item: MediaItem,
  recentGenres: string[][],
  usedInBlock: boolean,
  inCooldown: boolean
): number {
  let weight = 1.0;
  const rating = item.CommunityRating ?? 6.0;
  weight *= 0.7 + (rating / 10.0) * 0.6; // Range: 0.7 to 1.3
  const freshness = genreFreshnessScore(item.Genres, recentGenres);
  weight *= 0.8 + freshness * 0.4; // Range: 0.8 to 1.2
  if (usedInBlock) weight *= 0.5;
  if (inCooldown) weight *= 0.6;
  return weight;
}

/** Weighted random selection from a list using provided weights. */
function weightedRandomPick<T>(items: T[], weights: number[], rng: () => number): T {
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  let roll = rng() * totalWeight;
  for (let i = 0; i < items.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return items[i];
  }
  return items[items.length - 1];
}

function sortNowPlayingLast<T extends { preset_id: string | null }>(channels: T[]): T[] {
  return [
    ...channels.filter(c => c.preset_id !== NOW_PLAYING_PRESET_ID),
    ...channels.filter(c => c.preset_id === NOW_PLAYING_PRESET_ID),
  ];
}

/**
 * Tracks which items are playing at which times across all channels.
 * Used to prevent the same movie/show from playing on multiple channels simultaneously.
 * Also tracks series-level scheduling to promote diversity across channels.
 */
interface GlobalScheduleTracker {
  // Map of itemId -> array of [startMs, endMs] time ranges when it's scheduled
  itemSlots: Map<string, Array<[number, number]>>;
  // Map of seriesId -> array of [startMs, endMs, channelId] for cross-channel series diversity
  seriesSlots: Map<string, Array<[number, number, number]>>;
}

export class ScheduleEngine {
  private db: Database.Database;
  private provider: MediaProvider;

  constructor(db: Database.Database, provider: MediaProvider) {
    this.db = db;
    this.provider = provider;
  }

  setProvider(provider: MediaProvider): void {
    this.provider = provider;
  }

  /**
   * Build a tracker of all currently scheduled items across all channels for a time range.
   * This is used to prevent duplicate content playing simultaneously.
   */
  private buildGlobalTracker(blockStart: Date, blockEnd: Date): GlobalScheduleTracker {
    const tracker: GlobalScheduleTracker = { itemSlots: new Map(), seriesSlots: new Map() };
    const allBlocks = queries.getAllScheduleBlocksInRange(
      this.db,
      blockStart.toISOString(),
      blockEnd.toISOString()
    );

    for (const block of allBlocks) {
      for (const prog of block.programs) {
        // Trailers reference a source library item but don't actually play it,
        // so they must not contribute to the "currently airing" tracker.
        if (prog.type === 'interstitial' || prog.type === 'trailer' || !prog.media_item_id) continue;

        const startMs = new Date(prog.start_time).getTime();
        const endMs = new Date(prog.end_time).getTime();

        const existing = tracker.itemSlots.get(prog.media_item_id) || [];
        existing.push([startMs, endMs]);
        tracker.itemSlots.set(prog.media_item_id, existing);

        // Track series-level slots for cross-channel diversity
        const item = this.provider.getItem(prog.media_item_id);
        if (item?.Type === 'Episode' && item.SeriesId) {
          const seriesExisting = tracker.seriesSlots.get(item.SeriesId) || [];
          seriesExisting.push([startMs, endMs, block.channel_id]);
          tracker.seriesSlots.set(item.SeriesId, seriesExisting);
        }
      }
    }

    return tracker;
  }

  /**
   * Check if the exact same item would conflict with existing schedules
   * (same episode/movie playing at the same time on another channel).
   */
  private wouldConflict(
    tracker: GlobalScheduleTracker,
    itemId: string,
    startMs: number,
    endMs: number,
  ): boolean {
    const slots = tracker.itemSlots.get(itemId);
    if (slots) {
      for (const [existingStart, existingEnd] of slots) {
        if (startMs < existingEnd && endMs > existingStart) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Check if a series is already playing on a DIFFERENT channel during the proposed time window.
   * Returns a diversity score: 1.0 = no conflict, 0.3 = overlapping on another channel,
   * 0.6 = on another channel but at a different time in this block.
   */
  private seriesDiversityScore(
    tracker: GlobalScheduleTracker,
    seriesId: string | undefined,
    channelId: number,
    startMs: number,
    endMs: number,
  ): number {
    if (!seriesId) return 1.0;
    const slots = tracker.seriesSlots.get(seriesId);
    if (!slots) return 1.0;

    let onOtherChannel = false;
    let overlapsOtherChannel = false;

    for (const [existingStart, existingEnd, existingChannelId] of slots) {
      if (existingChannelId === channelId) continue; // Same channel, ignore
      onOtherChannel = true;
      // Check time overlap
      if (startMs < existingEnd && endMs > existingStart) {
        overlapsOtherChannel = true;
        break;
      }
    }

    if (overlapsOtherChannel) return 0.3; // Same show at same time on another channel
    if (onOtherChannel) return 0.6;       // Same show on another channel but different time
    return 1.0;                           // Not on any other channel
  }

  /**
   * Add a scheduled item to the tracker
   */
  private addToTracker(
    tracker: GlobalScheduleTracker,
    itemId: string,
    startMs: number,
    endMs: number,
    seriesId?: string,
    channelId?: number,
  ): void {
    const existing = tracker.itemSlots.get(itemId) || [];
    existing.push([startMs, endMs]);
    tracker.itemSlots.set(itemId, existing);

    // Track series-level slots for cross-channel diversity
    if (seriesId && channelId !== undefined) {
      const seriesExisting = tracker.seriesSlots.get(seriesId) || [];
      seriesExisting.push([startMs, endMs, channelId]);
      tracker.seriesSlots.set(seriesId, seriesExisting);
    }
  }

  /**
   * Generate schedules for all channels (current block + next block).
   * Yields between channels so API requests (e.g. GET /api/schedule) can be served during boot.
   *
   * Now Playing channels are processed last because they read sibling channels'
   * just-written schedule_blocks to decide which trailers to air.
   */
  async generateAllSchedules(): Promise<void> {
    const channels = sortNowPlayingLast(queries.getAllChannels(this.db));
    const now = new Date();
    const currentBlockStart = getBlockStart(now);
    const nextBlockStart = getNextBlockStart(currentBlockStart);
    const blockEnd = getBlockEnd(nextBlockStart);

    // Build global tracker from any existing schedules
    const tracker = this.buildGlobalTracker(currentBlockStart, blockEnd);

    for (const channel of channels) {
      await this.ensureSchedule(channel, now, tracker);
      // Yield to event loop so incoming API requests (schedule, channels) can be handled
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  /**
   * Ensure a channel has current and next block schedules
   */
  async ensureSchedule(
    channel: ChannelParsed,
    now: Date = new Date(),
    tracker?: GlobalScheduleTracker
  ): Promise<void> {
    const currentBlockStart = getBlockStart(now);
    const nextBlockStart = getNextBlockStart(currentBlockStart);
    const blockEnd = getBlockEnd(nextBlockStart);

    // Build tracker if not provided (for single-channel regeneration)
    const globalTracker = tracker || this.buildGlobalTracker(currentBlockStart, blockEnd);

    for (const blockStart of [currentBlockStart, nextBlockStart]) {
      if (!this.hasFullBlock(channel.id, blockStart)) {
        await this.generateBlock(channel, blockStart, globalTracker);
      }
    }
  }

  /** False when a block is missing, or was cut short and still needs its remaining programs. */
  private hasFullBlock(channelId: number, blockStart: Date): boolean {
    const block = queries.getScheduleBlock(this.db, channelId, blockStart.toISOString());
    const last = block?.programs.at(-1);
    return !!block && !!last && last.end_time >= block.block_end;
  }

  /**
   * Remove everything on a channel that has not aired yet, so it can be generated again.
   * The program on air stays, as long as `keepOnAir` accepts it.
   */
  trimUpcoming(channel: ChannelParsed, now: Date, keepOnAir: (program: ScheduleProgram) => boolean): void {
    const nowIso = now.toISOString();
    for (const block of queries.getUnfinishedBlocks(this.db, channel.id, nowIso)) {
      const kept = channel.preset_id === NOW_PLAYING_PRESET_ID ? [] : block.programs.filter(p =>
        p.end_time <= nowIso || (p.start_time <= nowIso && (p.type === 'interstitial' || keepOnAir(p)))
      );
      if (kept.length === 0) queries.deleteScheduleBlock(this.db, block.id);
      else queries.upsertScheduleBlock(this.db, channel.id, block.block_start, block.block_end, kept, block.seed);
    }
  }

  /** Rebuild whatever is still due to air an item the library no longer has. Returns the channels repaired. */
  async repairSchedules(now: Date = new Date()): Promise<number> {
    const exists = (p: ScheduleProgram) => this.provider.getItem(p.media_item_id) !== undefined;
    const nowIso = now.toISOString();
    const broken = queries.getAllChannels(this.db).filter(channel =>
      queries.getUnfinishedBlocks(this.db, channel.id, nowIso).some(b =>
        b.programs.some(p => p.end_time > nowIso && p.type !== 'interstitial' && !exists(p))
      )
    );
    for (const channel of broken) this.trimUpcoming(channel, now, exists);
    await this.extendSchedules();
    return broken.length;
  }

  /**
   * Generate a single 24-hour schedule block for a channel (4am–4am).
   * Yields periodically to allow API requests to be processed during generation.
   * Uses globalTracker to avoid scheduling the same content at the same time as other channels.
   */
  async generateBlock(
    channel: ChannelParsed,
    blockStart: Date,
    globalTracker?: GlobalScheduleTracker
  ): Promise<ScheduleBlockParsed> {
    // Now Playing channels program trailers based on what other channels are airing —
    // their content is derived, not filtered from a library item set.
    if (channel.preset_id === NOW_PLAYING_PRESET_ID) {
      return this.generateNowPlayingBlock(channel, blockStart);
    }

    const blockEnd = getBlockEnd(blockStart);
    const seed = generateSeed(channel.id, blockStart.toISOString());
    const rng = seedrandom(seed);

    // Create a local tracker if none provided
    const tracker = globalTracker || { itemSlots: new Map(), seriesSlots: new Map() };

    // Items scheduled in last 24h for this channel - avoid reusing (cooldown)
    const cooldownStart = new Date(blockStart.getTime() - COOLDOWN_HOURS * 60 * 60 * 1000);
    const scheduledInLast24h = queries.getItemIdsScheduledInRangeForChannel(
      this.db, channel.id, cooldownStart.toISOString(), blockEnd.toISOString()
    );

    let items = this.getChannelItems(channel);
    const standaloneItemsPreview = items.filter(i => i.Type === 'Movie');
    const seriesMapPreview = this.groupBySeries(items);
    const isMovieOnlyChannel = standaloneItemsPreview.length > 0 && seriesMapPreview.size === 0;

    // Movie-only channels: shorter cooldown so we have more content for back-to-back scheduling
    const cooldownHours = isMovieOnlyChannel ? COOLDOWN_HOURS_MOVIE_CHANNEL : COOLDOWN_HOURS;
    const cooldownStartForChannel = new Date(blockStart.getTime() - cooldownHours * 60 * 60 * 1000);
    const scheduledInCooldown = queries.getItemIdsScheduledInRangeForChannel(
      this.db, channel.id, cooldownStartForChannel.toISOString(), blockEnd.toISOString()
    );

    // Schedule alignment: 'seamless' (default) or '15min' (snap to 15-minute boundaries)
    const scheduleAlignment = (queries.getSetting(this.db, 'schedule_alignment') as string) || 'seamless';
    const snap15 = scheduleAlignment === '15min';

    // When rating filter is on, exclude unrated / "Not Rated" from the schedule
    const ratingFilter = (queries.getSetting(this.db, 'rating_filter') as { mode: string; ratings: string[] } | null) ?? { ratings: [] };
    if (ratingFilter.ratings.length > 0) {
      items = items.filter(i => !isUnratedOrNotRated(i.OfficialRating));
    }

    if (items.length === 0) {
      // Empty channel - return block with no programs
      return queries.upsertScheduleBlock(
        this.db, channel.id,
        blockStart.toISOString(), blockEnd.toISOString(),
        [], seed
      );
    }

    // Continue a block that was cut short by trimUpcoming
    const programs: ScheduleProgram[] = queries.getScheduleBlock(this.db, channel.id, blockStart.toISOString())?.programs ?? [];
    let currentTime = new Date(programs.at(-1)?.end_time ?? blockStart);
    const blockEndMs = blockEnd.getTime();
    let lastItemId: string | null = null;
    let yieldCounter = 0; // Yield every N iterations to keep event loop responsive

    // Group episodes by series for episode runs
    const seriesMap = this.groupBySeries(items);
    const seriesIds = Array.from(seriesMap.keys());
    const standaloneItems = items.filter(i => i.Type === 'Movie');

    // Series in cooldown: at least one episode was scheduled in last 24h
    const seriesInCooldown = new Set<string>();
    for (const [sid, episodes] of seriesMap) {
      if (episodes.some(ep => scheduledInLast24h.has(ep.Id))) {
        seriesInCooldown.add(sid);
      }
    }

    // Rating buckets: don't mix kids and adult content
    const seriesBucket = new Map<string, 'kids' | 'adult'>();
    for (const [sid, episodes] of seriesMap) {
      const first = episodes[0];
      if (first) seriesBucket.set(sid, getRatingBucket(first.OfficialRating));
    }

    // Track episode position per series - start at random positions for variety
    const seriesEpisodeIndex = new Map<string, number>();
    for (const [seriesId, episodes] of seriesMap) {
      // Start each series at a random episode for more diverse scheduling
      const randomStartIdx = Math.floor(rng() * episodes.length);
      seriesEpisodeIndex.set(seriesId, randomStartIdx);
    }

    // Track items used in this block to prefer variety
    const usedInBlock = new Set<string>();
    // Track when each item was last scheduled (schedule-time end position) to enforce minimum repeat gap
    const lastScheduledEndMs = new Map<string, number>();
    // Track how many times each series has been used in this block (for diversity weighting)
    const seriesUsedCount = new Map<string, number>();
    let failedAttempts = 0;
    const MAX_FAILED_ATTEMPTS = 50; // Prevent infinite loops
    /** Current rating bucket so we don't mix kids and adult content. */
    let lastScheduledBucket: 'kids' | 'adult' | null = null;
    /** Prevent back-to-back movies on mixed channels by forcing an episode run after a movie. */
    let lastWasMovie = false;
    /** Track genres of last N scheduled items for genre rotation. */
    const recentGenres: string[][] = [];

    while (currentTime.getTime() < blockEndMs && failedAttempts < MAX_FAILED_ATTEMPTS) {
      const remainingMs = blockEndMs - currentTime.getTime();
      // Only stop if less than 5 minutes left (we'll fill with interstitials after)
      if (remainingMs < 5 * 60 * 1000) break;

      // Yield to event loop every 10 iterations so API requests can be processed
      yieldCounter++;
      if (yieldCounter % 10 === 0) {
        await new Promise(resolve => setImmediate(resolve));
      }

      const timeBeforeIteration = currentTime.getTime();
      const startMs = currentTime.getTime();

      // Decide: episode run or standalone (movie-only channels: always movies, back-to-back)
      // Force episode run after a movie to prevent back-to-back movies (unless movie-only channel)
      const doEpisodeRun = seriesIds.length > 0 && (standaloneItems.length === 0 || (!isMovieOnlyChannel && (lastWasMovie || rng() < 0.6)));

      let scheduledSomething = false;

      if (doEpisodeRun && seriesIds.length > 0) {
        // Restrict to same rating bucket (don't mix kids and adult)
        const seriesIdsInBucket = lastScheduledBucket === null
          ? seriesIds
          : seriesIds.filter(s => seriesBucket.get(s) === lastScheduledBucket);
        const candidateSeriesIds = seriesIdsInBucket.length > 0 ? seriesIdsInBucket : seriesIds;
        // Filter out series that have hit the max runs cap for this block
        const eligibleSeriesIds = candidateSeriesIds.filter(s =>
          (seriesUsedCount.get(s) || 0) < MAX_SERIES_RUNS_PER_BLOCK
        );
        const poolForSelection = eligibleSeriesIds.length > 0 ? eligibleSeriesIds : candidateSeriesIds;
        // Sort by least-used-in-block first
        const sortedByUsage = [...poolForSelection].sort((a, b) =>
          (seriesUsedCount.get(a) || 0) - (seriesUsedCount.get(b) || 0)
        );
        const minUsage = seriesUsedCount.get(sortedByUsage[0]) || 0;
        // Pick from the least-used tier (exact minimum only for tighter balancing)
        const leastUsedTier = sortedByUsage.filter(s =>
          (seriesUsedCount.get(s) || 0) === minUsage
        );
        const preferred = leastUsedTier.filter(s =>
          s !== lastItemId && !seriesInCooldown.has(s)
        );
        const fallback = leastUsedTier.filter(s => s !== lastItemId);
        const seriesCandidates = preferred.length > 0 ? preferred : fallback.length > 0 ? fallback : poolForSelection;
        // Genre-aware + cross-channel diversity selection
        const scoredSeries = seriesCandidates.map(sid => {
          const eps = seriesMap.get(sid) || [];
          const firstEp = eps[0];
          const freshness = genreFreshnessScore(firstEp?.Genres, recentGenres);
          // Penalize series already airing on other channels (soft preference, not hard block)
          const avgEpDurForScore = eps.reduce((sum, ep) => sum + this.provider.getItemDurationMs(ep), 0) / (eps.length || 1);
          const diversity = this.seriesDiversityScore(tracker, sid, channel.id, startMs, startMs + avgEpDurForScore);
          return { sid, score: freshness * diversity };
        });
        scoredSeries.sort((a, b) => b.score - a.score);
        const topHalf = scoredSeries.slice(0, Math.max(1, Math.ceil(scoredSeries.length / 2)));
        const seriesId = topHalf[Math.floor(rng() * topHalf.length)].sid;
        const episodes = seriesMap.get(seriesId) || [];
        if (episodes.length > 0) {
          let runLength = EPISODE_RUN_LENGTH_MIN + Math.floor(rng() * (EPISODE_RUN_LENGTH_MAX - EPISODE_RUN_LENGTH_MIN + 1));
          // Dynamic run length: reduce if remaining time is tight
          const avgEpDur = episodes.reduce((sum, ep) => sum + this.provider.getItemDurationMs(ep), 0) / episodes.length;
          if (avgEpDur > 0 && runLength * avgEpDur > remainingMs * 0.8) {
            runLength = Math.max(EPISODE_RUN_LENGTH_MIN, Math.floor((remainingMs * 0.8) / avgEpDur));
          }
          let episodeIdx = seriesEpisodeIndex.get(seriesId) || 0;
          const startingIdx = episodeIdx;

          // Episodes play back-to-back with no gaps
          for (let i = 0; i < runLength && currentTime.getTime() < blockEndMs; i++) {
            // Try multiple episodes to find one that doesn't conflict and isn't in cooldown
            // Prefer episodes not yet used in this block for diversity
            let found = false;
            let bestCandidate: { episode: MediaItem; attempt: number; durationMs: number; usedInBlock: boolean } | null = null;

            for (let attempt = 0; attempt < episodes.length; attempt++) {
              const episode = episodes[(episodeIdx + attempt) % episodes.length];
              const durationMs = this.provider.getItemDurationMs(episode);
              if (durationMs === 0) continue;

              const epStartMs = currentTime.getTime();
              const epEndMs = epStartMs + durationMs;
              if (epEndMs > blockEndMs) continue;

              // Skip if in 24h cooldown (already scheduled recently on this channel)
              if (scheduledInLast24h.has(episode.Id)) continue;

              // Check for conflict with other channels (item-level and series-level)
              if (this.wouldConflict(tracker, episode.Id, epStartMs, epEndMs)) {
                continue;
              }

              // Enforce minimum gap before repeating the same episode
              const prevEnd = lastScheduledEndMs.get(episode.Id);
              const tooSoon = prevEnd !== undefined && epStartMs < prevEnd + MIN_REPEAT_GAP_MS;

              // If not used in block, use immediately (best case)
              if (!usedInBlock.has(episode.Id)) {
                bestCandidate = { episode, attempt, durationMs, usedInBlock: false };
                break;
              }

              // Otherwise keep as fallback only if enough time has passed since last airing
              if (!bestCandidate && !tooSoon) {
                bestCandidate = { episode, attempt, durationMs, usedInBlock: true };
              }
            }

            if (bestCandidate) {
              const { episode, attempt, durationMs } = bestCandidate;
              const epStartMs = currentTime.getTime();
              const epEndMs = epStartMs + durationMs;
              const endTime = new Date(epEndMs);
              programs.push(this.createProgram(episode, currentTime, endTime));
              this.addToTracker(tracker, episode.Id, epStartMs, epEndMs, episode.SeriesId, channel.id);
              usedInBlock.add(episode.Id);
              lastScheduledEndMs.set(episode.Id, epEndMs);
              lastItemId = seriesId;
              lastScheduledBucket = getRatingBucket(episode.OfficialRating);
              lastWasMovie = false;
              recentGenres.push(episode.Genres || []);
              if (recentGenres.length > GENRE_LOOKBACK) recentGenres.shift();
              currentTime = endTime;
              // Snap to next 15-min boundary and fill gap with interstitial
              if (snap15) {
                const snapped = snapForwardTo15Min(currentTime);
                if (snapped.getTime() > currentTime.getTime() && snapped.getTime() <= blockEndMs) {
                  programs.push(this.createInterstitial(currentTime, snapped, null));
                  currentTime = snapped;
                }
              }
              episodeIdx = (episodeIdx + attempt + 1) % episodes.length;
              found = true;
              scheduledSomething = true;
            }
            if (!found) break;
          }

          seriesEpisodeIndex.set(seriesId, episodeIdx);
          // Track how many runs this series has had in this block
          seriesUsedCount.set(seriesId, (seriesUsedCount.get(seriesId) || 0) + 1);
        }
      }
      
      // If episode scheduling didn't work or wasn't chosen, try movies
      if (!scheduledSomething && standaloneItems.length > 0) {
        // Restrict to same rating bucket (don't mix kids and adult)
        const moviesInBucket = lastScheduledBucket === null
          ? standaloneItems
          : standaloneItems.filter(i => getRatingBucket(i.OfficialRating) === lastScheduledBucket);
        const moviePool = moviesInBucket.length > 0 ? moviesInBucket : standaloneItems;
        // Get all movies, preferring ones not used in this block, not in cooldown, and not conflicting.
        // Never schedule an item that would play at the same time on another channel.
        const movieCandidates = moviePool
          .filter(i => {
            const dur = this.provider.getItemDurationMs(i);
            return dur > 0 && dur <= remainingMs;
          })
          .map(i => {
            const dur = this.provider.getItemDurationMs(i);
            const prevEnd = lastScheduledEndMs.get(i.Id);
            return {
              item: i,
              duration: dur,
              conflicts: this.wouldConflict(tracker, i.Id, startMs, startMs + dur),
              usedBefore: usedInBlock.has(i.Id),
              tooSoon: prevEnd !== undefined && startMs < prevEnd + MIN_REPEAT_GAP_MS,
              inCooldown: scheduledInCooldown.has(i.Id),
              isLastItem: i.Id === lastItemId
            };
          })
          .filter(c => !c.conflicts && !c.tooSoon)
          .sort((a, b) => {
            // Prefer: not in cooldown > not used before > not last item > genre freshness > duration fit
            if (a.inCooldown !== b.inCooldown) return a.inCooldown ? 1 : -1;
            if (a.usedBefore !== b.usedBefore) return a.usedBefore ? 1 : -1;
            if (a.isLastItem !== b.isLastItem) return a.isLastItem ? 1 : -1;
            // Genre freshness: prefer movies from different genres than recent content
            const aFresh = genreFreshnessScore(a.item.Genres, recentGenres);
            const bFresh = genreFreshnessScore(b.item.Genres, recentGenres);
            if (Math.abs(aFresh - bFresh) > 0.3) return bFresh - aFresh;
            // Duration fit: when less than 4h remain, prefer content that fits the gap
            if (remainingMs < 4 * 60 * 60 * 1000) {
              const aFit = durationFitScore(a.duration, remainingMs);
              const bFit = durationFitScore(b.duration, remainingMs);
              if (Math.abs(aFit - bFit) > 0.2) return bFit - aFit;
            }
            return b.duration - a.duration;
          });

        // Movie-only channels: if no candidates (all in cooldown), allow cooldown reuse to avoid interstitials (still no cross-channel conflict)
        let movieCandidatesToUse = movieCandidates;
        if (movieCandidatesToUse.length === 0 && isMovieOnlyChannel) {
          movieCandidatesToUse = moviePool
            .filter(i => {
              const dur = this.provider.getItemDurationMs(i);
              return dur > 0 && dur <= remainingMs;
            })
            .map(i => {
              const dur = this.provider.getItemDurationMs(i);
              const prevEnd = lastScheduledEndMs.get(i.Id);
              return {
                item: i,
                duration: dur,
                conflicts: this.wouldConflict(tracker, i.Id, startMs, startMs + dur),
                usedBefore: usedInBlock.has(i.Id),
                tooSoon: prevEnd !== undefined && startMs < prevEnd + MIN_REPEAT_GAP_MS,
                inCooldown: scheduledInCooldown.has(i.Id),
                isLastItem: i.Id === lastItemId
              };
            })
            .filter(c => !c.conflicts && !c.tooSoon)
            .sort((a, b) => {
              if (a.inCooldown !== b.inCooldown) return a.inCooldown ? 1 : -1;
              if (a.usedBefore !== b.usedBefore) return a.usedBefore ? 1 : -1;
              if (a.isLastItem !== b.isLastItem) return a.isLastItem ? 1 : -1;
              return b.duration - a.duration;
            });
        }
        if (movieCandidatesToUse.length > 0) {
          // Pick from top N candidates using weighted random (genre freshness + community rating)
          const topCandidates = movieCandidatesToUse.slice(0, Math.min(MOVIE_POOL_SIZE, movieCandidatesToUse.length));
          const weights = topCandidates.map(c =>
            computeSelectionWeight(c.item, recentGenres, c.usedBefore, c.inCooldown)
          );
          const selected = weightedRandomPick(topCandidates, weights, rng);
          
          const endMs = startMs + selected.duration;
          const endTime = new Date(endMs);
          
          programs.push(this.createProgram(selected.item, currentTime, endTime));
          this.addToTracker(tracker, selected.item.Id, startMs, endMs);
          usedInBlock.add(selected.item.Id);
          lastScheduledEndMs.set(selected.item.Id, endMs);
          lastItemId = selected.item.Id;
          lastScheduledBucket = getRatingBucket(selected.item.OfficialRating);
          lastWasMovie = true;
          recentGenres.push(selected.item.Genres || []);
          if (recentGenres.length > GENRE_LOOKBACK) recentGenres.shift();
          currentTime = endTime;
          // Snap to next 15-min boundary and fill gap with interstitial
          if (snap15) {
            const snapped = snapForwardTo15Min(currentTime);
            if (snapped.getTime() > currentTime.getTime() && snapped.getTime() <= blockEndMs) {
              programs.push(this.createInterstitial(currentTime, snapped, null));
              currentTime = snapped;
            }
          }
          scheduledSomething = true;
        }
      }

      // If nothing was scheduled, increment failed attempts
      if (!scheduledSomething || currentTime.getTime() === timeBeforeIteration) {
        failedAttempts++;
        // Last resort: try scheduling with fully relaxed constraints (any rating, allow cooldown)
        if (failedAttempts >= MAX_FAILED_ATTEMPTS / 2) {
          const allItemsForRelaxed = [...standaloneItems, ...items.filter(i => i.Type === 'Episode')];

          // Smart gap detection: check if ANY content physically fits before wasting iterations
          const anyFits = allItemsForRelaxed.some(i => {
            const dur = this.provider.getItemDurationMs(i);
            return dur > 0 && dur <= remainingMs;
          });
          if (!anyFits) {
            // No content fits the remaining time — skip to gap filling
            break;
          }

          const relaxedCandidates = allItemsForRelaxed
            .map(i => {
              const dur = this.provider.getItemDurationMs(i);
              const prevEnd = lastScheduledEndMs.get(i.Id);
              return {
                item: i,
                duration: dur,
                conflicts: this.wouldConflict(tracker, i.Id, startMs, startMs + dur),
                tooSoon: prevEnd !== undefined && startMs < prevEnd + MIN_REPEAT_GAP_MS
              };
            })
            .filter(x => x.duration > 0 && x.duration <= remainingMs)
            .sort((a, b) => {
              // Strongly prefer no-conflict items, but allow conflicts as dead-air fallback.
              if (a.conflicts !== b.conflicts) return a.conflicts ? 1 : -1;
              if (a.tooSoon !== b.tooSoon) return a.tooSoon ? 1 : -1;
              // Duration fit: prefer content that fills remaining time well
              const aFit = durationFitScore(a.duration, remainingMs);
              const bFit = durationFitScore(b.duration, remainingMs);
              if (Math.abs(aFit - bFit) > 0.2) return bFit - aFit;
              return b.duration - a.duration;
            });
          const relaxedNoConflict = relaxedCandidates.filter(c => !c.conflicts);
          const relaxedPool = relaxedNoConflict.length > 0 ? relaxedNoConflict : relaxedCandidates;
          const relaxed = relaxedPool.length > 0
            ? relaxedPool[Math.floor(rng() * Math.min(MOVIE_POOL_SIZE, relaxedPool.length))]
            : null;
          if (relaxed) {
            const endMs = startMs + relaxed.duration;
            const endTime = new Date(endMs);
            programs.push(this.createProgram(relaxed.item, currentTime, endTime));
            this.addToTracker(tracker, relaxed.item.Id, startMs, endMs, relaxed.item.SeriesId, channel.id);
            usedInBlock.add(relaxed.item.Id);
            lastScheduledEndMs.set(relaxed.item.Id, endMs);
            lastItemId = relaxed.item.Id;
            lastScheduledBucket = getRatingBucket(relaxed.item.OfficialRating);
            recentGenres.push(relaxed.item.Genres || []);
            if (recentGenres.length > GENRE_LOOKBACK) recentGenres.shift();
            currentTime = endTime;
            // Snap to next 15-min boundary and fill gap with interstitial
            if (snap15) {
              const snapped = snapForwardTo15Min(currentTime);
              if (snapped.getTime() > currentTime.getTime() && snapped.getTime() <= blockEndMs) {
                programs.push(this.createInterstitial(currentTime, snapped, null));
                currentTime = snapped;
              }
            }
            failedAttempts = 0;
          } else {
            // No content fits constraints: fill remaining intelligently
            const remainingToEnd = blockEndMs - currentTime.getTime();
            if (remainingToEnd <= 30 * 60 * 1000) {
              // Last 30 min — one interstitial to end
              programs.push(this.createInterstitial(currentTime, blockEnd, null));
              break;
            }
            // Find the shortest content available to size the interstitial skip
            const shortestDur = allItemsForRelaxed
              .map(i => this.provider.getItemDurationMs(i))
              .filter(d => d > 0)
              .sort((a, b) => a - b)[0];
            const skipMs = shortestDur && shortestDur <= remainingToEnd
              ? Math.min(shortestDur, remainingToEnd)
              : INTERSTITIAL_FALLBACK_MS;
            const skipEnd = new Date(currentTime.getTime() + skipMs);
            if (skipEnd.getTime() < blockEndMs) {
              programs.push(this.createInterstitial(currentTime, skipEnd, null));
              currentTime = skipEnd;
              lastScheduledBucket = null;
              failedAttempts = Math.floor(MAX_FAILED_ATTEMPTS * 0.4);
            } else {
              programs.push(this.createInterstitial(currentTime, blockEnd, null));
              break;
            }
          }
        }
      } else {
        failedAttempts = 0;
      }
    }

    // Fill any remaining gap at the end - try to add more content
    if (currentTime.getTime() < blockEndMs) {
      const allItems = [...standaloneItems, ...items.filter(i => i.Type === 'Episode')];
      
      // Keep trying to fill gaps with content - allow reusing items if needed
      let gapFillAttempts = 0;
      while (currentTime.getTime() < blockEndMs && gapFillAttempts < 100) {
        gapFillAttempts++;
        const startMs = currentTime.getTime();
        const remainingGap = blockEndMs - startMs;
        
        // For very small gaps (< 5 min), just create a single interstitial and be done
        if (remainingGap < 5 * 60 * 1000) {
          programs.push(this.createInterstitial(currentTime, blockEnd, null));
          currentTime = blockEnd;
          break;
        }

        // Prefer same rating bucket, then all items; prefer no cooldown, then allow cooldown
        const gapPool = lastScheduledBucket === null
          ? allItems
          : allItems.filter(i => getRatingBucket(i.OfficialRating) === lastScheduledBucket);
        const itemsForGap = gapPool.length > 0 ? gapPool : allItems;
        const buildGapCandidates = (allowCooldown: boolean) =>
          itemsForGap
            .map(i => {
              const dur = this.provider.getItemDurationMs(i);
              const prevEnd = lastScheduledEndMs.get(i.Id);
              return {
                item: i,
                duration: dur,
                conflicts: this.wouldConflict(tracker, i.Id, startMs, startMs + dur),
                usedInBlock: usedInBlock.has(i.Id),
                tooSoon: prevEnd !== undefined && startMs < prevEnd + MIN_REPEAT_GAP_MS,
                inCooldown: scheduledInCooldown.has(i.Id)
              };
            })
            .filter(x => x.duration > 0 && x.duration <= remainingGap && !x.conflicts && (allowCooldown || !x.inCooldown))
            .sort((a, b) => {
              // Prefer items that aren't too-soon repeats
              if (a.tooSoon !== b.tooSoon) return a.tooSoon ? 1 : -1;
              if (a.inCooldown !== b.inCooldown) return a.inCooldown ? 1 : -1;
              if (a.usedInBlock !== b.usedInBlock) return a.usedInBlock ? 1 : -1;
              // Duration fit: prefer content that fills the remaining gap well
              const aFit = durationFitScore(a.duration, remainingGap);
              const bFit = durationFitScore(b.duration, remainingGap);
              if (Math.abs(aFit - bFit) > 0.2) return bFit - aFit;
              return b.duration - a.duration;
            });
        let candidates = buildGapCandidates(false);
        if (candidates.length === 0) {
          candidates = buildGapCandidates(true);
        }
        // Second resort: try all items (any rating) with cooldown allowed, still no cross-channel conflict
        if (candidates.length === 0 && itemsForGap.length < allItems.length) {
          candidates = allItems
            .map(i => {
              const dur = this.provider.getItemDurationMs(i);
              const prevEnd = lastScheduledEndMs.get(i.Id);
              return {
                item: i,
                duration: dur,
                conflicts: this.wouldConflict(tracker, i.Id, startMs, startMs + dur),
                usedInBlock: usedInBlock.has(i.Id),
                tooSoon: prevEnd !== undefined && startMs < prevEnd + MIN_REPEAT_GAP_MS,
                inCooldown: scheduledInCooldown.has(i.Id)
              };
            })
            .filter(x => x.duration > 0 && x.duration <= remainingGap && !x.conflicts)
            .sort((a, b) => {
              if (a.tooSoon !== b.tooSoon) return a.tooSoon ? 1 : -1;
              const aFit = durationFitScore(a.duration, remainingGap);
              const bFit = durationFitScore(b.duration, remainingGap);
              if (Math.abs(aFit - bFit) > 0.2) return bFit - aFit;
              return b.duration - a.duration;
            });
        }
        // Final resort: allow overlap conflicts. Duplicate content is preferable to dead air.
        if (candidates.length === 0) {
          candidates = allItems
            .map(i => {
              const dur = this.provider.getItemDurationMs(i);
              const prevEnd = lastScheduledEndMs.get(i.Id);
              return {
                item: i,
                duration: dur,
                conflicts: this.wouldConflict(tracker, i.Id, startMs, startMs + dur),
                usedInBlock: usedInBlock.has(i.Id),
                tooSoon: prevEnd !== undefined && startMs < prevEnd + MIN_REPEAT_GAP_MS,
                inCooldown: scheduledInCooldown.has(i.Id)
              };
            })
            .filter(x => x.duration > 0 && x.duration <= remainingGap)
            .sort((a, b) => {
              if (a.conflicts !== b.conflicts) return a.conflicts ? 1 : -1;
              if (a.tooSoon !== b.tooSoon) return a.tooSoon ? 1 : -1;
              if (a.usedInBlock !== b.usedInBlock) return a.usedInBlock ? 1 : -1;
              const aFit = durationFitScore(a.duration, remainingGap);
              const bFit = durationFitScore(b.duration, remainingGap);
              if (Math.abs(aFit - bFit) > 0.2) return bFit - aFit;
              return b.duration - a.duration;
            });
        }

        if (candidates.length > 0) {
          const topN = Math.min(MOVIE_POOL_SIZE, candidates.length);
          const { item, duration } = candidates[Math.floor(rng() * topN)];
          const endMs = startMs + duration;
          const endTime = new Date(endMs);
          programs.push(this.createProgram(item, currentTime, endTime));
          this.addToTracker(tracker, item.Id, startMs, endMs, item.SeriesId, channel.id);
          usedInBlock.add(item.Id);
          lastScheduledEndMs.set(item.Id, endMs);
          lastScheduledBucket = getRatingBucket(item.OfficialRating);
          currentTime = endTime;
          // Snap to next 15-min boundary and fill gap with interstitial
          if (snap15) {
            const snapped = snapForwardTo15Min(currentTime);
            if (snapped.getTime() > currentTime.getTime() && snapped.getTime() <= blockEndMs) {
              programs.push(this.createInterstitial(currentTime, snapped, null));
              currentTime = snapped;
            }
          }
        } else {
          // No content fits: use ONE interstitial to fill the entire remaining gap
          // (avoids many small "Coming Up Next" blocks)
          programs.push(this.createInterstitial(currentTime, blockEnd, null));
          currentTime = blockEnd;
          lastScheduledBucket = null;
          break;
        }
      }
    }

    // Merge adjacent interstitials to reduce clutter
    const mergedPrograms = this.mergeAdjacentInterstitials(programs);

    return queries.upsertScheduleBlock(
      this.db, channel.id,
      blockStart.toISOString(), blockEnd.toISOString(),
      mergedPrograms, seed
    );
  }

  /**
   * Maintain schedules - generate upcoming blocks and clean old ones.
   * Uses a shared global tracker so the same program is not scheduled at the same time on different channels.
   */
  async maintainSchedules(): Promise<void> {
    const now = new Date();
    const channels = sortNowPlayingLast(queries.getAllChannels(this.db));
    const currentBlockStart = getBlockStart(now);
    const currentBlockEnd = getBlockEnd(currentBlockStart);
    const oneHourFromNow = new Date(now.getTime() + 60 * 60 * 1000);
    const nextBlockStart = getNextBlockStart(currentBlockStart);
    const nextNextBlockStart = getNextBlockStart(nextBlockStart);
    const blockEndForTracker = getBlockEnd(nextNextBlockStart);
    const tracker = this.buildGlobalTracker(currentBlockStart, blockEndForTracker);

    for (const channel of channels) {
      await this.ensureSchedule(channel, now, tracker);

      if (oneHourFromNow.getTime() >= currentBlockEnd.getTime()) {
        if (!this.hasFullBlock(channel.id, nextNextBlockStart)) {
          await this.generateBlock(channel, nextNextBlockStart, tracker);
        }
      }
    }

    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    queries.cleanOldScheduleBlocks(this.db, cutoff.toISOString());
  }

  /**
   * Extend schedules for all channels to ensure content is available far into the future.
   * Generates enough blocks so each channel has at least 24 hours of schedule from now.
   * Designed to run periodically (e.g. every 4 hours) so returning users always have content.
   */
  async extendSchedules(): Promise<void> {
    const channels = sortNowPlayingLast(queries.getAllChannels(this.db));
    if (channels.length === 0) return;

    const now = new Date();
    const currentBlockStart = getBlockStart(now);
    const blockHours = getBlockHours();

    // Number of blocks needed to cover at least 24 hours from current block start
    const blocksNeeded = Math.ceil(24 / blockHours) + 1;

    // Calculate the farthest block end for the global tracker
    let farEnd = new Date(currentBlockStart);
    for (let i = 0; i < blocksNeeded; i++) {
      farEnd = new Date(farEnd.getTime() + blockHours * 60 * 60 * 1000);
    }
    const tracker = this.buildGlobalTracker(currentBlockStart, farEnd);

    let blocksCreated = 0;
    for (const channel of channels) {
      let blockStart = new Date(currentBlockStart);
      for (let i = 0; i < blocksNeeded; i++) {
        if (!this.hasFullBlock(channel.id, blockStart)) {
          await this.generateBlock(channel, blockStart, tracker);
          blocksCreated++;
        }
        blockStart = getNextBlockStart(blockStart);
      }
      // Yield to event loop between channels
      await new Promise(resolve => setImmediate(resolve));
    }

    // Clean blocks older than 24 hours
    const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    queries.cleanOldScheduleBlocks(this.db, cutoff.toISOString());

    if (blocksCreated > 0) {
      console.log(`[ScheduleEngine] Extended schedules: created ${blocksCreated} new blocks for ${channels.length} channels`);
    }
  }

  /**
   * Get what's currently playing on a channel
   */
  getCurrentProgram(channelId: number): { program: ScheduleProgram; next: ScheduleProgram | null; seekMs: number } | null {
    const now = new Date();
    const blocks = queries.getCurrentAndNextBlocks(this.db, channelId, now.toISOString());

    // Gather all programs across blocks
    const allPrograms: ScheduleProgram[] = [];
    for (const block of blocks) {
      allPrograms.push(...block.programs);
    }

    // Find the currently airing program
    const nowMs = now.getTime();
    for (let i = 0; i < allPrograms.length; i++) {
      const prog = allPrograms[i];
      const startMs = new Date(prog.start_time).getTime();
      const endMs = new Date(prog.end_time).getTime();

      if (nowMs >= startMs && nowMs < endMs) {
        const seekMs = nowMs - startMs;
        const next = i + 1 < allPrograms.length ? allPrograms[i + 1] : null;
        return { program: prog, next, seekMs };
      }
    }

    return null;
  }

  /**
   * Regenerate what a channel has not aired yet
   */
  async regenerateForChannel(channelId: number): Promise<void> {
    const channel = queries.getChannelById(this.db, channelId);
    if (!channel) return;
    const now = new Date();
    this.trimUpcoming(channel, now, p => channel.item_ids.includes(p.media_item_id));
    await this.ensureSchedule(channel, now);
  }

  // ─── Helpers ──────────────────────────────────────────

  private getChannelItems(channel: ChannelParsed): MediaItem[] {
    // Re-check the unwatched filter at schedule time so items watched on the
    // media server after channel generation drop out of upcoming schedule blocks
    // without forcing a full channel regeneration.
    const globalUnwatchedOnly = (queries.getSetting(this.db, 'unwatched_only') as boolean) ?? false;
    const channelUnwatchedOnly = channel.filter?.unwatchedOnly ?? false;
    const enforceUnwatched = globalUnwatchedOnly || channelUnwatchedOnly;

    const items: MediaItem[] = [];
    for (const id of channel.item_ids) {
      const item = this.provider.getItem(id);
      if (!item) continue;
      if (enforceUnwatched && item.UserData?.Played) continue;
      items.push(item);
    }
    return items;
  }

  private groupBySeries(items: MediaItem[]): Map<string, MediaItem[]> {
    const seriesMap = new Map<string, MediaItem[]>();
    for (const item of items) {
      if (item.Type === 'Episode' && item.SeriesId) {
        const existing = seriesMap.get(item.SeriesId) || [];
        existing.push(item);
        seriesMap.set(item.SeriesId, existing);
      }
    }
    // Sort episodes within each series by season and episode number
    for (const [, episodes] of seriesMap) {
      episodes.sort((a, b) => {
        const seasonDiff = (a.ParentIndexNumber || 0) - (b.ParentIndexNumber || 0);
        if (seasonDiff !== 0) return seasonDiff;
        return (a.IndexNumber || 0) - (b.IndexNumber || 0);
      });
    }
    return seriesMap;
  }

  private pickRandom<T>(preferred: T[], fallback: T[], rng: () => number): T {
    const pool = preferred.length > 0 ? preferred : fallback;
    return pool[Math.floor(rng() * pool.length)];
  }

  private createProgram(item: MediaItem, start: Date, end: Date): ScheduleProgram {
    const isEpisode = item.Type === 'Episode';
    const title = isEpisode
      ? (item.SeriesName || item.Name)
      : item.Name;

    // Only show subtitle for episodes (season/episode info), not for movies
    const subtitle = isEpisode
      ? `S${String(item.ParentIndexNumber || 1).padStart(2, '0')}E${String(item.IndexNumber || 1).padStart(2, '0')} - ${item.Name}`
      : null;

    const hasBackdrop = Array.isArray(item.BackdropImageTags) && item.BackdropImageTags.length > 0;
    const hasParentBackdrop = Array.isArray(item.ParentBackdropImageTags) && item.ParentBackdropImageTags.length > 0 && Boolean(item.ParentBackdropItemId);
    const backdropUrl = hasBackdrop
      ? `/api/images/${item.Id}/Backdrop`
      : hasParentBackdrop
        ? `/api/images/${item.ParentBackdropItemId}/Backdrop`
        : null;

    return {
      media_item_id: item.Id,
      title,
      subtitle,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      duration_ms: end.getTime() - start.getTime(),
      type: 'program',
      content_type: isEpisode ? 'episode' : 'movie',
      backdrop_url: backdropUrl,
      guide_url: `/api/images/${item.Id}/Guide`,
      thumbnail_url: `/api/images/${item.Id}/Primary`,
      banner_url: `/api/images/${item.Id}/Banner`,
      year: item.ProductionYear || null,
      rating: item.OfficialRating || null,
      resolution: getResolutionLabel(item),
      is_hdr: getHdrFlag(item) || null,
      genres: item.Genres && item.Genres.length > 0 ? item.Genres : null,
      description: item.Overview || null,
      community_rating: item.CommunityRating ?? null,
      audience_rating: item.AudienceRating ?? null,
      rating_image: item.RatingImage ?? null,
      audience_rating_image: item.AudienceRatingImage ?? null,
    };
  }

  private createInterstitial(start: Date, end: Date, nextItem: MediaItem | null): ScheduleProgram {
    const hasBackdrop = nextItem && Array.isArray(nextItem.BackdropImageTags) && nextItem.BackdropImageTags.length > 0;
    const hasParentBackdrop =
      nextItem &&
      Array.isArray(nextItem.ParentBackdropImageTags) &&
      nextItem.ParentBackdropImageTags.length > 0 &&
      Boolean(nextItem.ParentBackdropItemId);
    const nextBackdropUrl = hasBackdrop
      ? `/api/images/${nextItem!.Id}/Backdrop`
      : hasParentBackdrop
        ? `/api/images/${nextItem!.ParentBackdropItemId}/Backdrop`
        : null;

    return {
      media_item_id: '',
      title: nextItem ? `Next Up: ${nextItem.SeriesName || nextItem.Name}` : 'Coming Up Next',
      subtitle: null,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      duration_ms: end.getTime() - start.getTime(),
      type: 'interstitial',
      content_type: null,
      backdrop_url: nextBackdropUrl,
      guide_url: nextItem ? `/api/images/${nextItem.Id}/Guide` : null,
      thumbnail_url: nextItem ? `/api/images/${nextItem.Id}/Primary` : null,
      banner_url: nextItem ? `/api/images/${nextItem.Id}/Banner` : null,
      year: null,
      rating: null,
      resolution: null,
      is_hdr: null,
      genres: null,
      description: null,
    };
  }

  /** Merge consecutive interstitials into single blocks to reduce clutter. */
  private mergeAdjacentInterstitials(programs: ScheduleProgram[]): ScheduleProgram[] {
    if (programs.length < 2) return programs;
    const merged: ScheduleProgram[] = [];
    for (const prog of programs) {
      const last = merged[merged.length - 1];
      if (last && last.type === 'interstitial' && prog.type === 'interstitial') {
        last.end_time = prog.end_time;
        last.duration_ms = new Date(last.end_time).getTime() - new Date(last.start_time).getTime();
        // Keep the more informative title/backdrop
        if (prog.title !== 'Coming Up Next' && last.title === 'Coming Up Next') {
          last.title = prog.title;
          last.backdrop_url = prog.backdrop_url;
          last.guide_url = prog.guide_url;
          last.thumbnail_url = prog.thumbnail_url;
        }
      } else {
        merged.push({ ...prog });
      }
    }
    return merged;
  }

  // ─── Now Playing channel ──────────────────────────────────

  /**
   * Generate a 24-hour block for a Now Playing meta channel.
   * Walks the time horizon and, at each slot, picks a YouTube trailer for
   * an item currently airing on a sibling channel. Trailer durations come
   * from the cached MediaItem.RemoteTrailers[].DurationMs (or a default
   * if not yet probed).
   *
   * Sibling channels' schedule_blocks must already be written for this
   * range — generateAllSchedules / extendSchedules / maintainSchedules
   * order channels so Now Playing runs last.
   */
  async generateNowPlayingBlock(
    channel: ChannelParsed,
    blockStart: Date,
  ): Promise<ScheduleBlockParsed> {
    const blockEnd = getBlockEnd(blockStart);
    const seed = generateSeed(channel.id, blockStart.toISOString());
    const blockEndMs = blockEnd.getTime();

    // Pull every program airing on every other (non-now-playing) channel during this block.
    const siblingBlocks = queries.getAllScheduleBlocksInRange(
      this.db,
      blockStart.toISOString(),
      blockEnd.toISOString(),
    );

    type SiblingProg = { prog: ScheduleProgram; channel_id: number; startMs: number; endMs: number };
    const siblingPrograms: SiblingProg[] = [];
    const siblingChannelIds = new Set<number>();
    for (const block of siblingBlocks) {
      if (block.channel_id === channel.id) continue;
      const sourceChannel = queries.getChannelById(this.db, block.channel_id);
      if (sourceChannel?.preset_id === NOW_PLAYING_PRESET_ID) continue;
      siblingChannelIds.add(block.channel_id);
      for (const prog of block.programs) {
        if (prog.type !== 'program' || !prog.media_item_id) continue;
        siblingPrograms.push({
          prog,
          channel_id: block.channel_id,
          startMs: new Date(prog.start_time).getTime(),
          endMs: new Date(prog.end_time).getTime(),
        });
      }
    }

    if (siblingPrograms.length === 0) {
      console.log(`[ScheduleEngine] Now Playing channel ${channel.id}: no sibling programs in block ${blockStart.toISOString()}, writing empty block`);
      return queries.upsertScheduleBlock(
        this.db, channel.id,
        blockStart.toISOString(), blockEnd.toISOString(),
        [], seed,
      );
    }

    // On-demand: fetch RemoteTrailers for the items we're about to consider.
    // Cheaper than enriching every library item at sync time, and the cost
    // amortizes across regenerations because results are cached on the item.
    const distinctItemIds = Array.from(new Set(siblingPrograms.map(s => s.prog.media_item_id)));
    try {
      await this.provider.ensureRemoteTrailers(distinctItemIds);
    } catch (err) {
      console.warn('[ScheduleEngine] ensureRemoteTrailers failed:', (err as Error).message);
    }

    let itemsWithTrailers = 0;
    let itemsMissing = 0;
    for (const id of distinctItemIds) {
      const item = this.provider.getItem(id);
      if (!item) { itemsMissing++; continue; }
      const hasTrailer = (item.RemoteTrailers || []).some(t => !!t.Url && t.Url.length > 0);
      if (hasTrailer) itemsWithTrailers++;
    }
    console.log(`[ScheduleEngine] Now Playing channel ${channel.id} sources: ${siblingChannelIds.size} channels, ${distinctItemIds.length} distinct items (${itemsWithTrailers} with trailers, ${itemsMissing} not in cache)`);
    if (itemsWithTrailers === 0) {
      console.warn(`[ScheduleEngine] Now Playing channel ${channel.id}: 0 items in the airing set have RemoteTrailers. Either Jellyfin didn't return trailer URLs (check the item's metadata provider) or yt-dlp/your network couldn't reach them.`);
    }

    // Sort by start time so the at-T scan can short-circuit.
    siblingPrograms.sort((a, b) => a.startMs - b.startMs);

    const programs: ScheduleProgram[] = [];
    const channelRotation = new Map<number, number>();
    const rng = seedrandom(seed);
    let currentTime = new Date(blockStart);
    const ADVANCE_ON_NO_TRAILER_MS = 60_000;
    let yieldCounter = 0;

    while (currentTime.getTime() < blockEndMs) {
      const nowMs = currentTime.getTime();
      yieldCounter++;
      if (yieldCounter % 25 === 0) {
        await new Promise(resolve => setImmediate(resolve));
      }

      // Programs airing at nowMs across sibling channels.
      const candidates = siblingPrograms.filter(p => p.startMs <= nowMs && p.endMs > nowMs);
      if (candidates.length === 0) {
        // No siblings airing — fill with a short interstitial and try again.
        const fillerEnd = Math.min(nowMs + ADVANCE_ON_NO_TRAILER_MS, blockEndMs);
        if (fillerEnd > nowMs) {
          programs.push(this.createInterstitial(currentTime, new Date(fillerEnd), null));
        }
        currentTime = new Date(fillerEnd);
        continue;
      }

      // Round-robin across source channels: prefer least-used so far in this block.
      const sortedCandidates = [...candidates].sort((a, b) => {
        const ua = channelRotation.get(a.channel_id) || 0;
        const ub = channelRotation.get(b.channel_id) || 0;
        if (ua !== ub) return ua - ub;
        return rng() - 0.5;
      });

      let picked: { sib: SiblingProg; trailerUrl: string; durationMs: number; sourceItem: MediaItem } | null = null;
      for (const sib of sortedCandidates) {
        const sourceItem = this.provider.getItem(sib.prog.media_item_id);
        if (!sourceItem) continue;
        const trailers = (sourceItem.RemoteTrailers || []).filter(
          (t): t is { Url: string; Name?: string | null; DurationMs?: number } =>
            !!t.Url && t.Url.length > 0,
        );
        if (trailers.length === 0) continue;

        // Skip trailers we know are too short. Unknown durations are allowed
        // (the player will probe and cache on first play).
        const trailer = trailers.find(t => !t.DurationMs || t.DurationMs >= MIN_TRAILER_DURATION_MS);
        if (!trailer) continue;

        const durationMs = trailer.DurationMs ?? DEFAULT_TRAILER_DURATION_MS;
        if (nowMs + durationMs > blockEndMs) {
          // Doesn't fit; let the next iteration with a smaller default try again,
          // but we'll still cap at blockEnd via the interstitial filler.
          continue;
        }
        picked = { sib, trailerUrl: trailer.Url, durationMs, sourceItem };
        break;
      }

      if (!picked) {
        const fillerEnd = Math.min(nowMs + ADVANCE_ON_NO_TRAILER_MS, blockEndMs);
        if (fillerEnd > nowMs) {
          programs.push(this.createInterstitial(currentTime, new Date(fillerEnd), null));
        }
        currentTime = new Date(fillerEnd);
        continue;
      }

      const endTime = new Date(nowMs + picked.durationMs);
      programs.push(this.createTrailerProgram(
        picked.sourceItem,
        picked.trailerUrl,
        picked.durationMs,
        currentTime,
        endTime,
        picked.sib.channel_id,
      ));
      channelRotation.set(picked.sib.channel_id, (channelRotation.get(picked.sib.channel_id) || 0) + 1);
      currentTime = endTime;
    }

    const merged = this.mergeAdjacentInterstitials(programs);
    console.log(`[ScheduleEngine] Now Playing channel ${channel.id}: emitted ${merged.length} entries (${merged.filter(p => p.type === 'trailer').length} trailers) from ${siblingChannelIds.size} source channels`);

    return queries.upsertScheduleBlock(
      this.db, channel.id,
      blockStart.toISOString(), blockEnd.toISOString(),
      merged, seed,
    );
  }

  /**
   * Build a ScheduleProgram entry for a trailer. media_item_id points to the SOURCE
   * library item so the EPG can reuse its title/backdrop; trailer_url and trailer_duration_ms
   * are what the player streams.
   */
  private createTrailerProgram(
    sourceItem: MediaItem,
    trailerUrl: string,
    durationMs: number,
    start: Date,
    end: Date,
    sourceChannelId: number,
  ): ScheduleProgram {
    const sourceTitle = sourceItem.Type === 'Episode'
      ? (sourceItem.SeriesName || sourceItem.Name)
      : sourceItem.Name;

    const hasBackdrop = Array.isArray(sourceItem.BackdropImageTags) && sourceItem.BackdropImageTags.length > 0;
    const hasParentBackdrop =
      Array.isArray(sourceItem.ParentBackdropImageTags) &&
      sourceItem.ParentBackdropImageTags.length > 0 &&
      Boolean(sourceItem.ParentBackdropItemId);
    const backdropUrl = hasBackdrop
      ? `/api/images/${sourceItem.Id}/Backdrop`
      : hasParentBackdrop
        ? `/api/images/${sourceItem.ParentBackdropItemId}/Backdrop`
        : null;

    return {
      media_item_id: sourceItem.Id,
      title: `Trailer: ${sourceTitle}`,
      subtitle: null,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      duration_ms: end.getTime() - start.getTime(),
      type: 'trailer',
      content_type: null,
      backdrop_url: backdropUrl,
      guide_url: `/api/images/${sourceItem.Id}/Guide`,
      thumbnail_url: `/api/images/${sourceItem.Id}/Primary`,
      banner_url: `/api/images/${sourceItem.Id}/Banner`,
      year: sourceItem.ProductionYear || null,
      rating: null,
      resolution: null,
      is_hdr: null,
      genres: sourceItem.Genres && sourceItem.Genres.length > 0 ? sourceItem.Genres : null,
      description: sourceItem.Overview || null,
      trailer_url: trailerUrl,
      trailer_duration_ms: durationMs,
      source_channel_id: sourceChannelId,
    };
  }

  /**
   * Create interstitials for a gap, breaking into chunks of MAX_GAP_MS or less
   */
  private createInterstitialsForGap(
    start: Date,
    end: Date,
    nextItem: MediaItem | null
  ): ScheduleProgram[] {
    const interstitials: ScheduleProgram[] = [];
    let currentStart = new Date(start);
    const endMs = end.getTime();

    while (currentStart.getTime() < endMs) {
      const remainingMs = endMs - currentStart.getTime();
      const chunkMs = Math.min(remainingMs, MAX_GAP_MS);
      const chunkEnd = new Date(currentStart.getTime() + chunkMs);
      interstitials.push(this.createInterstitial(currentStart, chunkEnd, nextItem));
      currentStart = chunkEnd;
    }

    return interstitials;
  }
}
