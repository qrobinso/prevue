import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb, createMockMovie, createMockEpisodeSeries } from '../helpers/setup.js';
import { ChannelManager } from '../../src/services/ChannelManager.js';
import { ScheduleEngine } from '../../src/services/ScheduleEngine.js';
import { buildIdRemap, syncAndRefresh } from '../../src/services/LibraryRefresh.js';
import * as queries from '../../src/db/queries.js';
import type { MediaItem } from '../../src/types/index.js';

const NOW = new Date('2026-02-11T18:00:00.000Z');

const movies = (count: number, prefix = 'old', genre = 'Action'): MediaItem[] =>
  Array.from({ length: count }, (_, i) => createMockMovie({
    Id: `${prefix}-${genre}-${i}`, Name: `${genre} ${i}`, ProductionYear: 1990 + i, Genres: [genre], RunTimeTicks: 72000000000,
  }));

describe('LibraryRefresh', () => {
  let db: Database.Database;
  let library: MediaItem[];
  let incoming: MediaItem[];
  let collections: { id: string; name: string; items: MediaItem[] }[];
  let services: any;
  let manager: ChannelManager;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    db = createTestDb();
    collections = [];
    const provider: any = {
      getLibraryItems: () => library,
      getItem: (id: string) => library.find(i => i.Id === id),
      getItemDurationMs: (i: MediaItem) => (i.RunTimeTicks ?? 0) / 10000,
      getCollections: async () => collections,
      getPlaylists: async () => [],
      syncLibrary: async () => (library = incoming),
    };
    const scheduleEngine = new ScheduleEngine(db, provider);
    manager = new ChannelManager(db, provider, scheduleEngine);
    services = { db, provider, channelManager: manager, scheduleEngine };
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const start = async (items: MediaItem[], presets: string[]) => {
    library = items;
    await manager.generateChannelsFromPresets(presets);
    await services.scheduleEngine.generateAllSchedules();
    return queries.getAllChannels(db);
  };
  const programs = (channelId: number) =>
    queries.getUnfinishedBlocks(db, channelId, NOW.toISOString()).flatMap(b => b.programs);
  const onAir = (channelId: number) =>
    programs(channelId).find(p => p.start_time <= NOW.toISOString() && p.end_time > NOW.toISOString())!;

  it('updates contents in place, keeping IDs, names, order and profile lineups', async () => {
    const [action, comedy] = await start([...movies(10), ...movies(10, 'old', 'Comedy')], ['auto-genres']);
    queries.updateChannel(db, action.id, { name: 'Boom' });
    db.prepare("INSERT INTO profiles (id, name) VALUES (1, 'Kid')").run();
    db.prepare('INSERT INTO profile_channels (profile_id, channel_id, hidden) VALUES (1, ?, 1)').run(comedy.id);

    incoming = [...library, ...movies(12).slice(10), ...movies(20, 'old', 'Horror')];
    expect(await syncAndRefresh(services)).toEqual({ changed: true });

    const after = queries.getAllChannels(db);
    expect(after.map(c => [c.id, c.name, c.sort_order])).toEqual([[action.id, 'Boom', 1], [comedy.id, 'Comedy Movies', 2]]);
    expect(after[0].item_ids).toHaveLength(12);
    expect(db.prepare('SELECT COUNT(*) AS n FROM profile_channels').get()).toEqual({ n: 1 });
  });

  it('does not bring back a deleted channel', async () => {
    const [action] = await start([...movies(10), ...movies(10, 'old', 'Comedy')], ['auto-genres']);
    queries.deleteChannel(db, action.id);
    incoming = [...library, ...movies(11).slice(10)];
    await syncAndRefresh(services);
    expect(queries.getAllChannels(db).map(c => c.name)).toEqual(['Comedy Movies']);
  });

  it('carries every channel and schedule over when the server reissues all IDs', async () => {
    collections = [{ id: 'c-old', name: 'Saga', items: movies(5) }];
    const before = await start(movies(10), ['auto-genres', 'auto-collections']);
    const custom = manager.createCustomChannel('Mine', ['old-Action-3', 'old-Action-4']);
    const titles = programs(before[0].id).map(p => p.title);

    incoming = movies(10, 'new');
    collections = [{ id: 'c-new', name: 'Saga', items: movies(5, 'new') }];
    await syncAndRefresh(services);

    const after = queries.getAllChannels(db);
    expect(after.map(c => c.id)).toEqual([...before.map(c => c.id), custom.id]);
    expect(after.flatMap(c => c.item_ids).every(id => id.startsWith('new-'))).toBe(true);
    expect(after[1].preset_id).toBe('auto-collections:c-new-movies');
    expect(after[2].item_ids).toEqual(['new-Action-3', 'new-Action-4']);
    expect(programs(before[0].id).map(p => p.title)).toEqual(titles);
    expect(onAir(before[0].id).thumbnail_url).toMatch(/^\/api\/images\/new-/);
  });

  it.each([
    ['is empty', () => []],
    ['shrank by more than half', () => movies(4)],
  ])('changes nothing when the synced library %s', async (_, next) => {
    const before = await start(movies(10), ['auto-genres']);
    incoming = next();
    expect(await syncAndRefresh(services)).toEqual({ changed: false });
    expect(queries.getAllChannels(db)).toEqual(before);
  });

  it('replaces missing upcoming programs without touching what is on air', async () => {
    const [channel] = await start(movies(12), ['auto-genres']);
    const current = onAir(channel.id);
    const gone = programs(channel.id).find(p => p.start_time > NOW.toISOString() && p.type === 'program' && p.media_item_id !== current.media_item_id)!;

    incoming = library.filter(i => i.Id !== gone.media_item_id);
    await syncAndRefresh(services);

    const after = programs(channel.id);
    expect(onAir(channel.id)).toEqual(current);
    expect(after.filter(p => p.start_time > NOW.toISOString()).some(p => p.media_item_id === gone.media_item_id)).toBe(false);
    after.slice(1).forEach((p, i) => expect(p.start_time).toBe(after[i].end_time));
  });

  it('keeps a program on air after it was watched', async () => {
    queries.setSetting(db, 'unwatched_only', true);
    const [channel] = await start(movies(12), ['auto-genres']);
    const current = onAir(channel.id);
    incoming = library.map(i => (i.Id === current.media_item_id ? { ...i, UserData: { Played: true } } : i));
    await syncAndRefresh(services);
    expect(onAir(channel.id)).toEqual(current);
    expect(queries.getChannelById(db, channel.id)!.item_ids).not.toContain(current.media_item_id);
  });

  it('refreshes a genre whose own name ends in TV from the right group', async () => {
    const reality = ['a', 'b', 'c'].flatMap(id => createMockEpisodeSeries(id, id, 10, 'Reality-TV'));
    const [channel] = await start(reality, ['auto-genres']);
    expect(channel.preset_id).toBe('auto-genres:reality-tv-tv');
    incoming = [...library, ...createMockEpisodeSeries('d', 'd', 10, 'Reality-TV')];
    await syncAndRefresh(services);
    expect(queries.getChannelById(db, channel.id)!.item_ids).toHaveLength(40);
  });

  it('regenerating keeps channels that still qualify and drops the rest', async () => {
    const [action] = await start([...movies(10), ...movies(10, 'old', 'Comedy')], ['auto-genres']);
    queries.updateChannel(db, action.id, { name: 'Boom' });
    library = [...movies(11), ...movies(10, 'old', 'Horror')];
    await manager.generateChannelsFromPresets(['auto-genres']);
    const after = queries.getAllChannels(db);
    expect(after.map(c => c.name)).toEqual(['Boom', 'Horror Movies']);
    expect(after[0].id).toBe(action.id);
    expect(after[0].item_ids).toHaveLength(11);
  });

  describe('buildIdRemap', () => {
    it('never guesses between two copies of the same movie', () => {
      const copy = (Id: string) => createMockMovie({ Id, Name: 'Heat', ProductionYear: 1995 });
      expect(buildIdRemap([copy('hd')], [copy('new-hd'), copy('new-4k')]).size).toBe(0);
      expect(buildIdRemap([copy('hd'), copy('4k')], [copy('new')]).size).toBe(0);
      expect(buildIdRemap([copy('hd')], [copy('new')])).toEqual(new Map([['hd', 'new']]));
    });

    it('matches episodes by series, season and number, and their series too', () => {
      const [before] = createMockEpisodeSeries('s-old', 'Show', 1);
      const after = { ...before, Id: 'ep-new', SeriesId: 's-new', Name: 'Renamed' };
      expect(buildIdRemap([before], [after])).toEqual(new Map([[before.Id, 'ep-new'], ['s-old', 's-new']]));
    });
  });
});
