import type Database from 'better-sqlite3';
import type { ChannelParsed, ChannelFilter, ChannelPreset, MediaItem } from '../types/index.js';
import type { MediaProvider } from './MediaProvider.js';
import { ScheduleEngine } from './ScheduleEngine.js';
import { groupLibrary, isEligible, itemsByKey, limitGenreOverlap, shapeGroups } from './channelBuilder.js';
import type { ChannelDraft, ChannelGroup, GlobalFilters } from './channelBuilder.js';
import { CHANNEL_PRESETS, PRESET_CATEGORIES, getPresetById, NOW_PLAYING_PRESET_ID } from '../data/channelPresets.js';
import * as queries from '../db/queries.js';

const MAX_CHANNELS = 200;

type ProgressCallback = (progress: { step: string; message: string; current?: number; total?: number }) => void;

/** Stable identity of a generated channel. Channels made before presets existed only have a genre. */
function channelKey(channel: Pick<ChannelParsed, 'preset_id' | 'genre'>): string | null {
  return channel.preset_id ?? (channel.genre && `auto-genres:${channel.genre.toLowerCase().replace(/\s+/g, '-')}`);
}

function presetOf(channel: ChannelParsed): ChannelPreset | undefined {
  const id = channelKey(channel)?.split(':')[0] ?? '';
  return getPresetById(id) ?? getPresetById(id.replace(/-(movies|tv)$/, ''));
}

/** The key of the group behind a channel: its own key, minus the suffix added by the movie/TV split. */
function groupKey(preset: ChannelPreset, channel: Pick<ChannelParsed, 'preset_id' | 'genre' | 'filter'>): string {
  const key = channelKey(channel) ?? '';
  const presetIsMixed = preset.filter.includeMovies !== false && preset.filter.includeEpisodes !== false;
  const isHalf = channel.filter?.includeMovies === false || channel.filter?.includeEpisodes === false;
  return presetIsMixed && isHalf ? key.replace(/-(movies|tv)$/, '') : key;
}

function isIncluded({ filter }: ChannelParsed, item: MediaItem): boolean {
  return item.Type === 'Movie' ? filter?.includeMovies !== false : filter?.includeEpisodes !== false;
}

function sameItems(a: string[], b: string[]): boolean {
  const known = new Set(b);
  return a.length === b.length && a.every(id => known.has(id));
}

export class ChannelManager {
  private db: Database.Database;
  private provider: MediaProvider;
  private scheduleEngine: ScheduleEngine;

  constructor(db: Database.Database, provider: MediaProvider, scheduleEngine: ScheduleEngine) {
    this.db = db;
    this.provider = provider;
    this.scheduleEngine = scheduleEngine;
  }

  setProvider(provider: MediaProvider): void {
    this.provider = provider;
  }

  /**
   * Get all channel presets and categories for UI
   */
  getChannelPresets() {
    return {
      categories: PRESET_CATEGORIES,
      presets: CHANNEL_PRESETS,
    };
  }

  /** Work out the channels a list of presets produces, without saving anything. */
  async buildDrafts(presetIds: string[], onProgress?: ProgressCallback): Promise<ChannelDraft[]> {
    const filters = this.getFilterSettings();
    const eligible = this.provider.getLibraryItems().filter(item => isEligible(item, filters));
    const usedNames = new Set(
      queries.getAllChannels(this.db).filter(c => c.type === 'custom').map(c => c.name)
    );
    const drafts: ChannelDraft[] = [];

    for (let i = 0; i < presetIds.length; i++) {
      // A repeated preset means "make N copies"; copies sit next to each other in the guide.
      let copies = 1;
      while (presetIds[i + copies] === presetIds[i]) copies++;

      const preset = getPresetById(presetIds[i]);
      if (preset) {
        onProgress?.({ step: 'generating', message: `Processing: ${preset.name}...`, current: i + 1, total: presetIds.length });

        let groups: ChannelGroup[];
        if (preset.id === NOW_PLAYING_PRESET_ID) {
          // Has no items of its own: ScheduleEngine fills it from what other channels air.
          groups = [{ key: preset.id, name: preset.name, filter: preset.filter, items: [] }];
          copies = 1;
        } else {
          const candidates = preset.isDynamic
            ? await groupLibrary(preset, eligible, this.provider)
            : [{ key: preset.id, name: preset.name, filter: preset.filter, items: this.filterItemsByChannelFilter(eligible, preset.filter) }];
          groups = shapeGroups(preset, candidates, filters, item => this.provider.getItemDurationMs(item));
        }

        for (const { key, name, filter, items, genre } of groups) {
          for (let copy = 1; copy <= copies; copy++) {
            drafts.push({
              name: this.getUniqueChannelName(copy === 1 ? name : `${name} ${copy}`, usedNames),
              preset_id: key,
              filter,
              item_ids: items.map(item => item.Id),
              genre,
            });
          }
        }
      }
      while (presetIds[i + 1] === presetIds[i]) i++;
    }

    return drafts.slice(0, MAX_CHANNELS);
  }

  /**
   * Make the generated channels match what the selected presets produce. Channels that still
   * qualify keep their ID, name and profile lineups; custom channels are untouched.
   */
  async generateChannelsFromPresets(presetIds: string[], onProgress?: ProgressCallback): Promise<ChannelParsed[]> {
    const drafts = await this.buildDrafts(presetIds, onProgress);

    // Remember where custom channels sat, as a fraction of the lineup
    const before = queries.getAllChannels(this.db);
    const customPositions = before
      .map((channel, i) => ({ channel, fraction: before.length > 1 ? i / (before.length - 1) : 0.5 }))
      .filter(({ channel }) => channel.type === 'custom')
      .map(({ channel, fraction }) => ({ id: channel.id, fraction }));

    onProgress?.({ step: 'preparing', message: 'Updating channels...' });
    const now = new Date();
    const existing = before.filter(c => c.type !== 'custom');
    const created = drafts.map(draft => {
      // Copies share a key, so each takes the next one in lineup order
      let matchIndex = existing.findIndex(c => channelKey(c) === draft.preset_id);
      if (matchIndex === -1) {
        // Channels from before the movie/TV split carry over to the first half
        const preset = getPresetById(draft.preset_id.split(':')[0]);
        const whole = preset && groupKey(preset, { ...draft, genre: null });
        matchIndex = existing.findIndex(c => !c.preset_id && channelKey(c) === whole);
      }
      if (matchIndex === -1) return queries.createChannel(this.db, { ...draft, type: 'preset' });
      const [match] = existing.splice(matchIndex, 1);
      const { item_ids, filter, preset_id } = draft;
      const itemIds = new Set(item_ids);
      this.scheduleEngine.trimUpcoming(match, now, p => itemIds.has(p.media_item_id));
      return queries.updateChannel(this.db, match.id, { item_ids, filter, preset_id, type: 'preset' })!;
    });
    for (const channel of existing) queries.deleteChannel(this.db, channel.id);
    // Custom channels keep their contents, but their upcoming schedule must pick up changed settings too
    for (const channel of before.filter(c => c.type === 'custom')) {
      this.scheduleEngine.trimUpcoming(channel, now, p => channel.item_ids.includes(p.media_item_id));
    }

    if (created.length > 0) {
      const finalOrder = created.map(c => c.id);
      const lastIndex = finalOrder.length + customPositions.length - 1;
      // Reverse order keeps earlier insertion indices stable
      for (const custom of customPositions.sort((a, b) => b.fraction - a.fraction)) {
        finalOrder.splice(Math.min(Math.round(custom.fraction * lastIndex), finalOrder.length), 0, custom.id);
      }
      finalOrder.forEach((id, i) => queries.updateChannel(this.db, id, { sort_order: i + 1, number: i + 1 }));
    }

    console.log(`[ChannelManager] Generated ${created.length} preset channels`);
    return created;
  }

  /**
   * Recompute what existing generated channels contain. Never adds, removes, renames or
   * reorders channels. Returns how many changed.
   */
  async refreshContents(): Promise<number> {
    const filters = this.getFilterSettings();
    const eligible = this.provider.getLibraryItems().filter(item => isEligible(item, filters));
    const eligibleIds = new Set(eligible.map(i => i.Id));

    // Group channels by the preset that made them
    const byPreset = new Map<ChannelPreset, ChannelParsed[]>();
    for (const channel of queries.getAllChannels(this.db)) {
      const preset = channel.type === 'custom' ? undefined : presetOf(channel);
      if (!preset || preset.id === NOW_PLAYING_PRESET_ID) continue;
      byPreset.set(preset, [...(byPreset.get(preset) ?? []), channel]);
    }

    const inUse = new Set([...byPreset].flatMap(([preset, channels]) => channels.map(c => groupKey(preset, c))));

    let changed = 0;
    for (const [preset, channels] of byPreset) {
      const groups = preset.isDynamic
        ? await groupLibrary(preset, eligible, this.provider, true)
        : [{ key: preset.id, name: preset.name, filter: preset.filter, items: this.filterItemsByChannelFilter(eligible, preset.filter) }];

      const contentsOf = itemsByKey(groups);

      // Copies of a channel share contents, so work per key
      let contents = [...new Map(channels.map(c => [channelKey(c), c])).values()].map(channel => {
        const keys = channel.filter?.mergedFrom ?? [groupKey(preset, channel)];
        let found = keys.flatMap(key => contentsOf.get(key) ?? []);
        let missing = !keys.every(key => contentsOf.has(key));
        let preset_id = channel.preset_id;
        let filter = channel.filter;
        if (missing && keys.length === 1 && (preset.dynamicType === 'collections' || preset.dynamicType === 'playlists')) {
          // The server may have reissued the collection's own ID. It must be a close match both ways:
          // a request that failed once looks the same, and a bigger collection may contain this one.
          const current = new Set(channel.item_ids);
          const ofSameType = (g: ChannelGroup) => g.items.filter(i => isIncluded(channel, i));
          const overlap = (g: ChannelGroup) => ofSameType(g).filter(i => current.has(i.Id)).length;
          const best = groups.filter(g => !inUse.has(g.key)).sort((a, b) => overlap(b) - overlap(a))[0];
          if (best && overlap(best) > 0 && overlap(best) * 2 >= Math.max(current.size, ofSameType(best).length)) {
            found = best.items;
            missing = false;
            preset_id = best.key + (channel.preset_id?.slice(keys[0].length) ?? '');
            filter = { ...channel.filter, ...best.filter, includeMovies: channel.filter?.includeMovies, includeEpisodes: channel.filter?.includeEpisodes };
          }
        }
        const items = [...new Map(found.map(i => [i.Id, i])).values()].filter(i => isIncluded(channel, i));
        // Without its group (say, a deleted collection) a channel keeps what still exists
        return { key: channelKey(channel), preset_id, filter, items, missing };
      });
      if (preset.dynamicType === 'genres') contents = limitGenreOverlap(contents);

      for (const channel of channels) {
        const next = contents.find(c => c.key === channelKey(channel))!;
        const kept = next.missing ? channel.item_ids.filter(id => eligibleIds.has(id)) : [];
        const item_ids = [...new Set([...next.items.map(i => i.Id), ...kept])];
        if (next.preset_id === channel.preset_id && sameItems(item_ids, channel.item_ids)) continue;
        queries.updateChannel(this.db, channel.id, { item_ids, preset_id: next.preset_id, filter: next.filter });
        changed++;
      }
    }
    return changed;
  }

  /** Generate from the saved presets, or the default lineup when none are saved or still exist. */
  async regenerate(): Promise<ChannelParsed[]> {
    const saved = (queries.getSetting(this.db, 'selected_presets') ?? []) as string[];
    return saved.some(id => getPresetById(id)) ? this.generateChannelsFromPresets(saved) : this.autoGenerateChannels();
  }

  /** Default lineup for a server with no preset selection. */
  async autoGenerateChannels(): Promise<ChannelParsed[]> {
    return this.generateChannelsFromPresets(['auto-genres']);
  }

  /**
   * Create a channel from a specific preset
   */
  createPresetChannel(presetId: string): ChannelParsed {
    const preset = getPresetById(presetId);
    if (!preset) {
      throw new Error(`Unknown preset: ${presetId}`);
    }

    const libraryItems = this.provider.getLibraryItems();
    const filteredItems = this.filterItemsByChannelFilter(libraryItems, preset.filter);

    if (filteredItems.length === 0) {
      throw new Error(`No content matches the "${preset.name}" preset`);
    }

    const usedNames = new Set(queries.getChannelNames(this.db));
    const channelName = this.getUniqueChannelName(preset.name, usedNames);
    const channel = queries.createChannel(this.db, {
      name: channelName,
      type: 'preset',
      preset_id: preset.id,
      filter: preset.filter,
      item_ids: filteredItems.map(i => i.Id),
    });

    // Generate schedule for the new channel
    this.scheduleEngine.ensureSchedule(channel);

    return channel;
  }

  /**
   * Create a custom channel from a list of item IDs
   */
  createCustomChannel(name: string, itemIds: string[], aiPrompt?: string): ChannelParsed {
    // Validate all IDs exist in the library
    const validIds = itemIds.filter(id => this.provider.getItem(id));

    if (validIds.length === 0) {
      throw new Error('No valid items found for channel');
    }

    const usedNames = new Set(queries.getChannelNames(this.db));
    const channelName = this.getUniqueChannelName(name, usedNames);
    const channel = queries.createChannel(this.db, {
      name: channelName,
      type: 'custom',
      item_ids: validIds,
      ai_prompt: aiPrompt,
    });

    // Generate schedule for the new channel
    this.scheduleEngine.ensureSchedule(channel);

    return channel;
  }

  /**
   * Filter library items based on a ChannelFilter
   */
  filterItemsByChannelFilter(items: MediaItem[], filter: ChannelFilter): MediaItem[] {
    return items.filter(item => {
      // Content type filter
      const includeMovies = filter.includeMovies ?? true;
      const includeEpisodes = filter.includeEpisodes ?? true;
      
      if (!includeMovies && item.Type === 'Movie') return false;
      if (!includeEpisodes && item.Type === 'Episode') return false;
      
      // If only one type is explicitly true and the other is explicitly false
      if (filter.includeMovies === true && filter.includeEpisodes === false && item.Type !== 'Movie') {
        return false;
      }
      if (filter.includeEpisodes === true && filter.includeMovies === false && item.Type !== 'Episode') {
        return false;
      }

      // Genre filter (include)
      if (filter.genres && filter.genres.length > 0) {
        const itemGenres = (item.Genres || []).map(g => g.toLowerCase());
        const hasMatchingGenre = filter.genres.some(fg => 
          itemGenres.some(ig => ig.includes(fg.toLowerCase()) || fg.toLowerCase().includes(ig))
        );
        if (!hasMatchingGenre) return false;
      }

      // Genre filter (exclude)
      if (filter.excludeGenres && filter.excludeGenres.length > 0) {
        const itemGenres = (item.Genres || []).map(g => g.toLowerCase());
        const hasExcludedGenre = filter.excludeGenres.some(fg =>
          itemGenres.some(ig => ig.includes(fg.toLowerCase()))
        );
        if (hasExcludedGenre) return false;
      }

      // Year filter
      if (filter.minYear && (item.ProductionYear || 0) < filter.minYear) return false;
      if (filter.maxYear && (item.ProductionYear || 9999) > filter.maxYear) return false;

      // Recently added filter
      if (filter.releasedInLastDays && item.DateCreated) {
        const addedDate = new Date(item.DateCreated);
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - filter.releasedInLastDays);
        if (addedDate < cutoff) return false;
      }

      // Rating filter (include)
      if (filter.ratings && filter.ratings.length > 0) {
        if (!item.OfficialRating || !filter.ratings.includes(item.OfficialRating)) {
          return false;
        }
      }

      // Rating filter (exclude)
      if (filter.excludeRatings && filter.excludeRatings.length > 0) {
        if (item.OfficialRating && filter.excludeRatings.includes(item.OfficialRating)) {
          return false;
        }
      }

      // Duration filter
      const durationMinutes = this.provider.getItemDurationMs(item) / 60000;
      if (filter.minDurationMinutes && durationMinutes < filter.minDurationMinutes) return false;
      if (filter.maxDurationMinutes && durationMinutes > filter.maxDurationMinutes) return false;

      // Studio filter
      if (filter.studios && filter.studios.length > 0) {
        const itemStudios = (item.Studios || []).map(s => s.Name.toLowerCase());
        const hasMatchingStudio = filter.studios.some(fs =>
          itemStudios.some(is => is.includes(fs.toLowerCase()))
        );
        if (!hasMatchingStudio) return false;
      }

      // Behavioral filters (require UserData)
      if (filter.unwatchedOnly && item.UserData?.Played) return false;
      if (filter.favoritesOnly && !item.UserData?.IsFavorite) return false;

      // Continue watching (partially watched)
      if (filter.continueWatching) {
        const played = item.UserData?.Played;
        const percentage = item.UserData?.PlayedPercentage ?? 0;
        if (played || percentage === 0 || percentage > 90) return false;
      }

      // Forgotten gems (not watched in X days)
      if (filter.notWatchedInDays && item.UserData?.LastPlayedDate) {
        const lastPlayed = new Date(item.UserData.LastPlayedDate);
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - filter.notWatchedInDays);
        if (lastPlayed > cutoff) return false;
      }

      // Series filter
      if (filter.seriesIds && filter.seriesIds.length > 0) {
        if (item.Type === 'Episode' && item.SeriesId) {
          if (!filter.seriesIds.includes(item.SeriesId)) return false;
        } else if (item.Type === 'Movie') {
          // For movies in franchise, would need Tags check
          return false;
        }
      }

      // Director filter
      if (filter.directors && filter.directors.length > 0) {
        const itemDirectors = (item.People || [])
          .filter(p => p.Type === 'Director')
          .map(p => p.Name.toLowerCase());
        const hasMatchingDirector = filter.directors.some(fd =>
          itemDirectors.some(id => id === fd.toLowerCase())
        );
        if (!hasMatchingDirector) return false;
      }

      // Actor filter
      if (filter.actors && filter.actors.length > 0) {
        const itemActors = (item.People || [])
          .filter(p => p.Type === 'Actor')
          .map(p => p.Name.toLowerCase());
        const hasMatchingActor = filter.actors.some(fa =>
          itemActors.some(ia => ia === fa.toLowerCase())
        );
        if (!hasMatchingActor) return false;
      }

      // Composer filter
      if (filter.composers && filter.composers.length > 0) {
        const itemComposers = (item.People || [])
          .filter(p => p.Type === 'Composer')
          .map(p => p.Name.toLowerCase());
        const hasMatchingComposer = filter.composers.some(fc =>
          itemComposers.some(ic => ic === fc.toLowerCase())
        );
        if (!hasMatchingComposer) return false;
      }

      return true;
    });
  }

  /**
   * Get all available genres from the library
   */
  getAvailableGenres(): { genre: string; count: number; totalDurationMs: number }[] {
    const genres = this.provider.getGenres();
    const result: { genre: string; count: number; totalDurationMs: number }[] = [];

    for (const [genre, items] of genres) {
      const totalDurationMs = items.reduce(
        (sum, item) => sum + this.provider.getItemDurationMs(item),
        0
      );
      result.push({ genre, count: items.length, totalDurationMs });
    }

    return result.sort((a, b) => b.count - a.count);
  }

  /**
   * Get all available content ratings from the library and count of items with no rating.
   */
  getAvailableRatings(): { ratings: { rating: string; count: number }[]; unratedCount: number } {
    const libraryItems = this.provider.getLibraryItems();
    const ratingCounts = new Map<string, number>();
    let unratedCount = 0;

    for (const item of libraryItems) {
      const rating = item.OfficialRating;
      if (!rating || rating.trim() === '' || rating.toLowerCase().trim() === 'not rated') {
        unratedCount++;
      } else {
        ratingCounts.set(rating, (ratingCounts.get(rating) || 0) + 1);
      }
    }

    const ratings: { rating: string; count: number }[] = [];
    for (const [rating, count] of ratingCounts) {
      ratings.push({ rating, count });
    }
    ratings.sort((a, b) => b.count - a.count);

    return { ratings, unratedCount };
  }

  /** Preview what a preset would create, using the same path as generation. */
  async previewPreset(presetId: string): Promise<{ count: number; totalDurationMs: number; isDynamic?: boolean; dynamicChannels?: { name: string; count: number }[] }> {
    const drafts = await this.buildDrafts([presetId]);
    const count = drafts.reduce((sum, d) => sum + d.item_ids.length, 0);
    const totalDurationMs = drafts.flatMap(d => d.item_ids).reduce((sum, id) => {
      const item = this.provider.getItem(id);
      return sum + (item ? this.provider.getItemDurationMs(item) : 0);
    }, 0);
    if (!getPresetById(presetId)?.isDynamic) return { count, totalDurationMs };
    return { count, totalDurationMs, isDynamic: true, dynamicChannels: drafts.map(d => ({ name: d.name, count: d.item_ids.length })) };
  }

  /**
   * Search library items by query (for manual channel creation)
   */
  searchLibrary(query: string): MediaItem[] {
    const items = this.provider.getLibraryItems();
    const lower = query.toLowerCase();

    return items.filter(item => {
      const name = (item.Name || '').toLowerCase();
      const seriesName = (item.SeriesName || '').toLowerCase();
      const genres = (item.Genres || []).map(g => g.toLowerCase());
      return name.includes(lower) || seriesName.includes(lower) || genres.some(g => g.includes(lower));
    }).slice(0, 100); // Limit results
  }

  // ─── Private helpers ──────────────────────────────────

  private getUniqueChannelName(baseName: string, usedNames: Set<string>): string {
    let name = baseName;
    let n = 1;
    while (usedNames.has(name)) {
      name = `${baseName} (${++n})`;
    }
    usedNames.add(name);
    return name;
  }

  private getFilterSettings(): GlobalFilters {
    const genreFilter = (queries.getSetting(this.db, 'genre_filter') as { mode: string; genres: string[] }) || { mode: 'allow', genres: [] };
    const contentTypes = (queries.getSetting(this.db, 'content_types') as { movies: boolean; tv_shows: boolean }) || { movies: true, tv_shows: true };
    const ratingFilter = (queries.getSetting(this.db, 'rating_filter') as { mode: string; ratings: string[]; ratingSystem: string }) || { mode: 'allow', ratings: [], ratingSystem: 'us' };
    const separateContentTypes = (queries.getSetting(this.db, 'separate_content_types') as boolean) ?? true;
    const unwatchedOnly = (queries.getSetting(this.db, 'unwatched_only') as boolean) ?? false;
    return { genreFilter, contentTypes, ratingFilter, separateContentTypes, unwatchedOnly };
  }

}
