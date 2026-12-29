import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb, createMockMovieLibrary, createMockEpisodeSeries } from '../helpers/setup.js';
import { ChannelManager } from '../../src/services/ChannelManager.js';
import { ScheduleEngine } from '../../src/services/ScheduleEngine.js';
import { CHANNEL_PRESETS } from '../../src/data/channelPresets.js';
import * as queries from '../../src/db/queries.js';
import type { MediaItem } from '../../src/types/index.js';

function createMockJellyfin(items: MediaItem[]) {
  const itemMap = new Map<string, MediaItem>();
  for (const item of items) itemMap.set(item.Id, item);

  return {
    getItem: (id: string) => itemMap.get(id),
    getItemDurationMs: (item: MediaItem) =>
      item.RunTimeTicks ? Math.round(item.RunTimeTicks / 10000) : 0,
    getLibraryItems: () => items,
    getGenres: () => {
      const genres = new Map<string, MediaItem[]>();
      for (const item of items) {
        for (const genre of item.Genres || []) {
          const existing = genres.get(genre) || [];
          existing.push(item);
          genres.set(genre, existing);
        }
      }
      return genres;
    },
  } as any;
}

describe('ChannelManager', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createTestDb();
  });

  describe('autoGenerateChannels', () => {
    it('should create channels for genres with enough content', async () => {
      const movies = createMockMovieLibrary(10, 'Action'); // 10 * 2h = 20h > 4h minimum
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const channels = await manager.autoGenerateChannels();
      expect(channels.length).toBe(1);
      expect(channels[0].name).toBe('Action Movies');
      expect(channels[0].type).toBe('preset');
      expect(channels[0].item_ids).toHaveLength(10);
    });

    it('should skip genres with insufficient content', async () => {
      // 1 movie = 2 hours, less than 4-hour minimum
      const movies = createMockMovieLibrary(1, 'Niche');
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const channels = await manager.autoGenerateChannels();
      expect(channels.length).toBe(0);
    });

    it('should create multiple genre channels', async () => {
      const actionMovies = createMockMovieLibrary(10, 'Action');
      const comedyMovies = createMockMovieLibrary(10, 'Comedy');
      const allMovies = [...actionMovies, ...comedyMovies];

      const mockJf = createMockJellyfin(allMovies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const channels = await manager.autoGenerateChannels();
      expect(channels.length).toBe(2);
      const names = channels.map(c => c.name).sort();
      expect(names).toEqual(['Action Movies', 'Comedy Movies']);
    });

    it('should replace existing generated channels on regeneration', async () => {
      const movies = createMockMovieLibrary(10, 'Action');
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      await manager.autoGenerateChannels();
      const first = queries.getAllChannels(db);
      expect(first.length).toBe(1);

      // Regenerate - should still have exactly 1
      await manager.autoGenerateChannels();
      const second = queries.getAllChannels(db);
      expect(second.length).toBe(1);
    });

    it('should not delete custom channels on auto-regeneration', async () => {
      const movies = createMockMovieLibrary(10, 'Action');
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      // Create a custom channel first
      queries.createChannel(db, { name: 'My Custom', type: 'custom', item_ids: ['a'] });

      await manager.autoGenerateChannels();
      const all = queries.getAllChannels(db);
      expect(all.length).toBe(2); // 1 custom + 1 auto
      expect(all.some(c => c.name === 'My Custom' && c.type === 'custom')).toBe(true);
    });

    it('should respect genre deny filter', async () => {
      const action = createMockMovieLibrary(10, 'Action');
      const comedy = createMockMovieLibrary(10, 'Comedy');
      const mockJf = createMockJellyfin([...action, ...comedy]);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      // 'deny' mode is legacy: per ChannelManager.isGenreAllowed, in 'deny' mode the
      // `genres` list is treated as the allow-list ("block all except selected"), unlike
      // the simplified 'allow' mode where the list is the blocked set. So genres:['Action']
      // here means only Action survives and Comedy is excluded.
      queries.setSetting(db, 'genre_filter', { mode: 'deny', genres: ['Action'] });

      const channels = await manager.autoGenerateChannels();
      expect(channels.length).toBe(1);
      expect(channels[0].name).toBe('Action Movies');
    });

    it('should respect content type filter', async () => {
      const movies = createMockMovieLibrary(10, 'Action');
      const episodes = createMockEpisodeSeries('s1', 'Show', 20, 'Action');
      const mockJf = createMockJellyfin([...movies, ...episodes]);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      // Disable TV shows
      queries.setSetting(db, 'content_types', { movies: true, tv_shows: false });

      const channels = await manager.autoGenerateChannels();
      if (channels.length > 0) {
        // All items should be movies
        for (const ch of channels) {
          for (const itemId of ch.item_ids) {
            const item = mockJf.getItem(itemId);
            expect(item?.Type).toBe('Movie');
          }
        }
      }
    });
  });

  describe('previewPreset', () => {
    it('matches what generation creates for every kind of preset', async () => {
      const people = [
        { Name: 'Dee Rector', Type: 'Director' }, { Name: 'Act Or', Type: 'Actor' }, { Name: 'Com Poser', Type: 'Composer' },
      ];
      const items = [
        ...createMockMovieLibrary(12, 'Action'),
        ...['a', 'b', 'c'].flatMap(id => createMockEpisodeSeries(id, `Show ${id}`, 10, 'Comedy')),
      ].map(i => ({ ...i, ProductionYear: 1994, People: people, Studios: [{ Name: 'Studio' }] }));
      const mockJf = createMockJellyfin(items);
      mockJf.getCollections = async () => [{ id: 'c1', name: 'Set', items }];
      mockJf.getPlaylists = async () => [{ id: 'p1', name: 'List', items: items.slice(0, 3) }];
      const manager = new ChannelManager(db, mockJf, new ScheduleEngine(db, mockJf));

      const dynamic = CHANNEL_PRESETS.filter(p => p.isDynamic);
      expect(dynamic.length).toBeGreaterThan(5);
      for (const preset of dynamic) {
        const preview = await manager.previewPreset(preset.id);
        const channels = await manager.generateChannelsFromPresets([preset.id]);
        expect(channels.length, preset.id).toBeGreaterThan(0);
        expect(preview.dynamicChannels, preset.id).toEqual(channels.map(c => ({ name: c.name, count: c.item_ids.length })));
      }
    });
  });

  describe('createCustomChannel', () => {
    it('should create a custom channel with valid item IDs', () => {
      const movies = createMockMovieLibrary(3, 'Action');
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const channel = manager.createCustomChannel('My Channel', movies.map(m => m.Id));
      expect(channel.name).toBe('My Channel');
      expect(channel.type).toBe('custom');
      expect(channel.item_ids).toHaveLength(3);
    });

    it('should filter out invalid item IDs', () => {
      const movies = createMockMovieLibrary(2, 'Action');
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const channel = manager.createCustomChannel('Mixed', [
        movies[0].Id,
        'nonexistent-id',
        movies[1].Id,
      ]);
      expect(channel.item_ids).toHaveLength(2);
    });

    it('should throw if no valid items are found', () => {
      const mockJf = createMockJellyfin([]);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      expect(() => manager.createCustomChannel('Bad', ['fake-id'])).toThrow('No valid items');
    });

    it('should store AI prompt if provided', () => {
      const movies = createMockMovieLibrary(3, 'Action');
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const channel = manager.createCustomChannel('AI Channel', movies.map(m => m.Id), 'Make a scary channel');
      expect(channel.ai_prompt).toBe('Make a scary channel');
    });
  });

  describe('searchLibrary', () => {
    it('should search by title', () => {
      const movies = createMockMovieLibrary(5, 'Action');
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const results = manager.searchLibrary('Movie 3');
      expect(results.some(r => r.Name === 'Action Movie 3')).toBe(true);
    });

    it('should search by genre', () => {
      const movies = createMockMovieLibrary(3, 'SciFi');
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const results = manager.searchLibrary('scifi');
      expect(results.length).toBe(3);
    });

    it('should search by series name', () => {
      const episodes = createMockEpisodeSeries('s1', 'Breaking Bad', 10, 'Drama');
      const mockJf = createMockJellyfin(episodes);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const results = manager.searchLibrary('breaking');
      expect(results.length).toBe(10);
    });

    it('should limit results to 100', () => {
      const movies = Array.from({ length: 200 }, (_, i) =>
        createMockMovieLibrary(1, 'Action')[0]
      );
      // Give them all the same genre so they all match
      const mockJf = createMockJellyfin(movies);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const results = manager.searchLibrary('action');
      expect(results.length).toBeLessThanOrEqual(100);
    });
  });

  describe('getAvailableGenres', () => {
    it('should list genres sorted by count', () => {
      const action = createMockMovieLibrary(5, 'Action');
      const comedy = createMockMovieLibrary(3, 'Comedy');
      const mockJf = createMockJellyfin([...action, ...comedy]);
      const engine = new ScheduleEngine(db, mockJf);
      const manager = new ChannelManager(db, mockJf, engine);

      const genres = manager.getAvailableGenres();
      expect(genres[0].genre).toBe('Action'); // 5 items
      expect(genres[0].count).toBe(5);
      expect(genres[1].genre).toBe('Comedy'); // 3 items
      expect(genres[1].count).toBe(3);
    });
  });
});
