import type Database from 'better-sqlite3';
import seedrandom from 'seedrandom';
import type { ChannelParsed, ScheduleProgram, ScheduleBlockParsed, MediaItem } from '../types/index.js';
import type { MediaProvider } from './MediaProvider.js';
import * as queries from '../db/queries.js';
import { generateSeed } from '../utils/crypto.js';
import { getBlockStart, getBlockEnd, getNextBlockStart, getBlockHours, snapForwardTo15Min } from '../utils/time.js';
import { getHdrFlag } from '../utils/hdr.js';
import { titleKey } from './channelBuilder.js';
import { buildRelevance } from './relevance.js';
import { NOW_PLAYING_PRESET_ID } from '../data/channelPresets.js';

const DEFAULT_TRAILER_DURATION_MS = 150_000; // 2.5 min, used when yt-dlp duration not yet probed
const MIN_TRAILER_DURATION_MS = 30_000;      // ignore trailers shorter than this

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const EPISODE_RUN_LENGTH_MIN = 2;
const EPISODE_RUN_LENGTH_MAX = 5;
const EPISODE_RUN_CHANCE = 0.6; // On channels that mix movies and series
const DISCOVERY_CHANCE = 0.2; // Picks that ignore relevance
const HISTORY_DAYS = 30; // How far back the picker remembers what a channel aired
const REPEAT_GAP_MS = 24 * HOUR_MS; // Sooner than this counts as a repeat
const MIN_PROGRAM_SLOT_MS = 5 * MINUTE_MS; // Anything shorter becomes "Coming Up Next"
const GENRE_LOOKBACK = 3; // How many recent items to check for genre saturation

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

/** A movie, or a series with its episodes in order: the unit the picker chooses between. */
interface Title {
  key: string;
  isSeries: boolean;
  items: MediaItem[];
  bucket: 'kids' | 'adult';
  lastAiredMs: number; // -Infinity when not in the channel's history
  nextIndex: number;   // Episode to continue with
}

const isRested = (title: Title, nowMs: number) => nowMs - title.lastAiredMs >= REPEAT_GAP_MS;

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
   * Generate one schedule block for a channel, or finish one that was cut short.
   * The result depends only on the seed, the library and what the channel aired before.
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
    const blockEndMs = blockEnd.getTime();
    const seed = generateSeed(channel.id, blockStart.toISOString());
    const rng = seedrandom(seed);
    const tracker = globalTracker || { itemSlots: new Map(), seriesSlots: new Map() };
    const snap15 = queries.getSetting(this.db, 'schedule_alignment') === '15min';
    const { anthologyMode, shuffleMode } = channel.filter ?? {};

    const programs: ScheduleProgram[] =
      queries.getScheduleBlock(this.db, channel.id, blockStart.toISOString())?.programs ?? [];
    let nowMs = new Date(programs.at(-1)?.end_time ?? blockStart).getTime();
    const titles = this.getTitles(channel, nowMs, rng);

    const save = () => queries.upsertScheduleBlock(
      this.db, channel.id, blockStart.toISOString(), blockEnd.toISOString(),
      this.mergeAdjacentInterstitials(programs), seed
    );
    if (titles.length === 0) return save();

    const fillUntil = (endMs: number) => {
      if (endMs <= nowMs) return;
      programs.push(this.createInterstitial(new Date(nowMs), new Date(endMs), null));
      nowMs = endMs;
    };

    const hasSeries = titles.some(t => t.isSeries);
    const hasMovies = titles.some(t => !t.isSeries);
    const relevanceOf = buildRelevance(this.db, this.provider, blockStart);
    const recentGenres: string[][] = [];

    // Kids and adult content air in one stretch each: a block starts on either side, in proportion
    // to its titles, and changes sides at most once, when that side has nothing left but repeats.
    const kept = programs.flatMap(p => (p.type === 'program' && this.provider.getItem(p.media_item_id)) || []);
    const bucketOf = (item: MediaItem) =>
      titles.find(t => t.key === titleKey(item))?.bucket ?? getRatingBucket(item.OfficialRating);
    const lastKept = kept.at(-1);
    let bucket: Title['bucket'] = rng() < titles.filter(t => t.bucket === 'kids').length / titles.length ? 'kids' : 'adult';
    if (lastKept) bucket = bucketOf(lastKept);
    let canSwitch = new Set(kept.map(bucketOf)).size < 2;
    let lastWasMovie = lastKept?.Type === 'Movie';

    // Trimming removes the filler that lined the next program up
    if (snap15 && programs.length > 0) fillUntil(Math.min(snapForwardTo15Min(new Date(nowMs)).getTime(), blockEndMs));

    while (blockEndMs - nowMs >= MIN_PROGRAM_SLOT_MS) {
      await new Promise(resolve => setImmediate(resolve)); // Let API requests through

      const hasFresh = (side: Title['bucket']) => titles.some(t => t.bucket === side && isRested(t, nowMs));
      const otherSide = bucket === 'kids' ? 'adult' : 'kids';
      if (canSwitch && !hasFresh(bucket) && hasFresh(otherSide)) {
        bucket = otherSide;
        canSwitch = false;
      }

      // A movie on a mixed channel is always followed by a series
      const wantSeries = hasSeries && (!hasMovies || lastWasMovie || rng() < EPISODE_RUN_CHANCE);
      const picked = this.pickTitle(titles, {
        nowMs, blockEndMs, wantSeries, bucket, canSwitch, recentGenres, tracker, channelId: channel.id, rng,
        relevanceOf: rng() < DISCOVERY_CHANCE || shuffleMode ? () => 1 : relevanceOf,
      });
      if (!picked) break;

      const { title, allowOverlap } = picked;
      if (title.bucket !== bucket) canSwitch = false;
      bucket = title.bucket;
      lastWasMovie = !title.isSeries;
      const runLength = !title.isSeries || anthologyMode || shuffleMode ? 1 : Math.min(
        title.items.length,
        EPISODE_RUN_LENGTH_MIN + Math.floor(rng() * (EPISODE_RUN_LENGTH_MAX - EPISODE_RUN_LENGTH_MIN + 1))
      );
      for (let i = 0; i < runLength; i++) {
        const index = this.nextPlayable(title, nowMs, blockEndMs, tracker, allowOverlap);
        if (index === -1) break;
        const item = title.items[index];
        const endMs = nowMs + this.provider.getItemDurationMs(item);
        programs.push(this.createProgram(item, new Date(nowMs), new Date(endMs)));
        this.addToTracker(tracker, item.Id, nowMs, endMs, item.SeriesId, channel.id);
        title.lastAiredMs = endMs;
        title.nextIndex = (index + 1) % title.items.length;
        recentGenres.push(item.Genres || []);
        if (recentGenres.length > GENRE_LOOKBACK) recentGenres.shift();
        nowMs = endMs;
        if (snap15) fillUntil(Math.min(snapForwardTo15Min(new Date(nowMs)).getTime(), blockEndMs));
      }
    }

    fillUntil(blockEndMs);
    return save();
  }

  /** A channel's playable titles, with what its history says about when each last aired. */
  private getTitles(channel: ChannelParsed, nowMs: number, rng: () => number): Title[] {
    const groups = new Map<string, MediaItem[]>();
    for (const item of this.getChannelItems(channel)) {
      if (this.provider.getItemDurationMs(item) <= 0) continue;
      const key = titleKey(item);
      const existing = groups.get(key);
      if (existing) existing.push(item);
      else groups.set(key, [item]);
    }

    const lastAired = new Map<string, { itemId: string; endMs: number }>();
    const since = new Date(nowMs - HISTORY_DAYS * 24 * HOUR_MS).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    for (const program of queries.getAiredPrograms(this.db, channel.id, since, nowIso)) {
      const item = this.provider.getItem(program.media_item_id);
      if (item) lastAired.set(titleKey(item), { itemId: item.Id, endMs: new Date(program.end_time).getTime() });
    }

    return [...groups].map(([key, items]) => {
      const isSeries = items[0].Type === 'Episode';
      if (isSeries) {
        items.sort((a, b) =>
          (a.ParentIndexNumber || 0) - (b.ParentIndexNumber || 0) || (a.IndexNumber || 0) - (b.IndexNumber || 0)
        );
      }
      // A series new to this channel starts anywhere; otherwise it continues
      const randomIndex = Math.floor(rng() * items.length);
      const last = lastAired.get(key);
      const lastIndex = last ? items.findIndex(i => i.Id === last.itemId) : -1;
      return {
        key,
        isSeries,
        items,
        bucket: items.every(i => getRatingBucket(i.OfficialRating) === 'kids') ? 'kids' : 'adult',
        lastAiredMs: last?.endMs ?? -Infinity,
        nextIndex: lastIndex === -1 ? randomIndex : (lastIndex + 1) % items.length,
      };
    });
  }

  /** Index of the next item of a title that fits before the block ends, or -1. */
  private nextPlayable(
    title: Title, nowMs: number, blockEndMs: number, tracker: GlobalScheduleTracker, allowOverlap: boolean,
  ): number {
    for (let offset = 0; offset < title.items.length; offset++) {
      const index = (title.nextIndex + offset) % title.items.length;
      const item = title.items[index];
      const endMs = nowMs + this.provider.getItemDurationMs(item);
      if (endMs <= blockEndMs && (allowOverlap || !this.wouldConflict(tracker, item.Id, nowMs, endMs))) return index;
    }
    return -1;
  }

  /**
   * Pick what airs next: a weighted choice among the titles this channel has gone longest without.
   * Rules are dropped one at a time, least important first, because any program beats dead air.
   */
  private pickTitle(titles: Title[], slot: {
    nowMs: number; blockEndMs: number; wantSeries: boolean; bucket: Title['bucket']; canSwitch: boolean;
    recentGenres: string[][]; tracker: GlobalScheduleTracker; channelId: number; rng: () => number;
    relevanceOf: (item: MediaItem) => number;
  }): { title: Title; allowOverlap: boolean } | null {
    const { nowMs, blockEndMs, tracker, rng } = slot;
    const sameSide = (t: Title) => t.bucket === slot.bucket;
    const allowedSide = (t: Title) => sameSide(t) || slot.canSwitch;
    const rested = (t: Title) => isRested(t, nowMs);
    // Repeat a movie only once everything else has aired, not because it happens to fit the time left
    const nothingRested = !titles.some(t => sameSide(t) && rested(t));
    const due = (t: Title) => rested(t) || nothingRested;
    const shortestDueMs = Math.min(...titles.filter(t => sameSide(t) && due(t))
      .flatMap(t => t.items.map(i => this.provider.getItemDurationMs(i))));
    const rungs: { accepts: (t: Title) => boolean; allowOverlap?: boolean }[] = [
      { accepts: t => sameSide(t) && rested(t) && t.isSeries === slot.wantSeries },
      // A series can return sooner with new episodes, rather than airing movies back to back
      { accepts: t => sameSide(t) && slot.wantSeries && t.isSeries },
      { accepts: t => sameSide(t) && rested(t) },
      { accepts: t => sameSide(t) && due(t) },
      { accepts: t => allowedSide(t) && due(t) },
      { accepts: t => allowedSide(t) && due(t), allowOverlap: true },
    ];

    for (const { accepts, allowOverlap = false } of rungs) {
      const candidates = titles.filter(accepts)
        .map(title => ({ title, index: this.nextPlayable(title, nowMs, blockEndMs, tracker, allowOverlap) }))
        .filter(c => c.index !== -1)
        .sort((a, b) => a.title.lastAiredMs - b.title.lastAiredMs);
      if (candidates.length === 0) continue;

      // Keep the stalest third, including everything tied with its last entry. With three or more
      // titles keep at least two, or small channels would repeat in a fixed order.
      const keep = Math.max(candidates.length >= 3 ? 2 : 1, Math.ceil(candidates.length / 3));
      const cutoff = candidates[keep - 1].title.lastAiredMs;
      const stalest = candidates.filter(c => c.title.lastAiredMs <= cutoff);

      const weights = stalest.map(({ title, index }) => {
        const item = title.items[index];
        const endMs = nowMs + this.provider.getItemDurationMs(item);
        let weight = 0.8 + 0.4 * genreFreshnessScore(item.Genres, slot.recentGenres);
        weight *= slot.relevanceOf(item);
        weight *= this.seriesDiversityScore(tracker, item.SeriesId, slot.channelId, nowMs, endMs);
        // Avoid leaving a tail at the end of the block that nothing on this channel can fill
        const tailMs = blockEndMs - endMs;
        if (tailMs >= MIN_PROGRAM_SLOT_MS && tailMs < shortestDueMs) weight *= 0.1;
        return weight;
      });
      return { title: weightedRandomPick(stalest, weights, rng).title, allowOverlap };
    }
    return null;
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

    const cutoff = new Date(now.getTime() - HISTORY_DAYS * 24 * HOUR_MS);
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

    // Older blocks are the picker's memory; drop them once it no longer looks that far back
    const cutoff = new Date(now.getTime() - HISTORY_DAYS * 24 * HOUR_MS);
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

    // A rating filter can't vouch for unrated content
    const ratingFilter = queries.getSetting(this.db, 'rating_filter') as { ratings: string[] } | null | undefined;
    const requireRating = (ratingFilter?.ratings.length ?? 0) > 0;

    const items: MediaItem[] = [];
    for (const id of channel.item_ids) {
      const item = this.provider.getItem(id);
      if (!item) continue;
      if (enforceUnwatched && item.UserData?.Played) continue;
      if (requireRating && isUnratedOrNotRated(item.OfficialRating)) continue;
      items.push(item);
    }
    return items;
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
}
