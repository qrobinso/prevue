import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb, createMockMovie, createMockEpisodeSeries } from '../helpers/setup.js';
import { ChannelManager } from '../../src/services/ChannelManager.js';
import { ScheduleEngine } from '../../src/services/ScheduleEngine.js';
import { buildIdRemap, exclusive, syncAndRefresh } from '../../src/services/LibraryRefresh.js';
import { CHANNEL_PRESETS } from '../../src/data/channelPresets.js';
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

  it('applies a changed schedule alignment to custom channels when regenerating', async () => {
    queries.setSetting(db, 'schedule_alignment', '15min');
    const items = movies(10).map(m => ({ ...m, RunTimeTicks: 6.6e10 })); // 110 min: leaves a gap on a 15-min grid
    const [preset] = await start(items, ['auto-genres']);
    const custom = queries.createChannel(db, {
      name: 'Mine', type: 'custom', item_ids: items.map(m => m.Id), ai_prompt: 'my prompt',
    });
    await services.scheduleEngine.generateAllSchedules();
    // Filler between upcoming programs; what is left at the end of a block is normal
    const gaps = (id: number) => queries.getUnfinishedBlocks(db, id, NOW.toISOString()).flatMap(b =>
      b.programs.filter(p => p.type === 'interstitial' && p.start_time > NOW.toISOString() && p.end_time < b.block_end)
    ).length;
    const playing = onAir(custom.id);
    expect(gaps(custom.id)).toBeGreaterThan(0);

    queries.setSetting(db, 'schedule_alignment', 'seamless');
    await start(items, ['auto-genres']);

    expect(gaps(preset.id)).toBe(0);
    expect(gaps(custom.id)).toBe(0);
    expect(onAir(custom.id)).toEqual(playing);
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

  it('fails and changes nothing when the synced library is empty', async () => {
    const before = await start(movies(10), ['auto-genres']);
    incoming = [];
    await expect(syncAndRefresh(services)).rejects.toThrow('no items');
    expect(queries.getAllChannels(db)).toEqual(before);
  });

  it('changes nothing when refreshed right after generating, for every preset', async () => {
    const show = (id: string, year: number, extra = {}) =>
      createMockEpisodeSeries(id, id, 10, 'Comedy').map(e => ({ ...e, ProductionYear: year, ...extra }));
    const by = (Name: string) => ({ People: ['Director', 'Actor', 'Composer'].map(Type => ({ Name, Type })), Studios: [{ Name }] });
    const people = [
      ...movies(30).map((m, i) => ({ ...m, ProductionYear: 1994, Genres: ['Action', ['Drama', 'Crime', 'War'][i % 3], 'Heist', 'Epic'], ...by('Big') })),
      ...show('a', 1995, by('Big')), ...show('b', 1955, by('Small')), ...show('c', 1965, by('Tiny')), ...show('d', 1975, by('Mini')),
      ...movies(5, 'fifties').map(m => ({ ...m, ProductionYear: 1955, ...by('Small') })),
      ...movies(5, 'sixties').map(m => ({ ...m, ProductionYear: 1965, ...by('Tiny') })),
    ];
    collections = [
      { id: 'c1', name: 'Big', items: people.slice(0, 40) },
      { id: 'c2', name: 'S1', items: [...people.slice(0, 2), ...show('b', 1955)] },
      { id: 'c3', name: 'S2', items: [...people.slice(2, 4), ...show('c', 1965)] },
    ];
    let merged = 0;
    for (const separate of [true, false]) {
      queries.setSetting(db, 'separate_content_types', separate);
      for (const preset of CHANNEL_PRESETS) {
        const channels = await start(people, [preset.id]);
        merged += channels.filter(c => c.filter?.mergedFrom).length;
        expect(await manager.refreshContents(), `${preset.id} ${separate}`).toBe(0);
      }
    }
    expect(merged).toBeGreaterThan(2);
  });

  it('matches IDs even when old items vanish one sync before their replacements appear', async () => {
    await start(movies(10), ['auto-genres']);
    const custom = manager.createCustomChannel('Mine', ['old-Action-8', 'old-Action-9']);
    incoming = movies(8);
    await syncAndRefresh(services);
    incoming = [...movies(8), ...movies(10, 'new').slice(8)];
    await syncAndRefresh(services);
    expect(queries.getChannelById(db, custom.id)!.item_ids).toEqual(['new-Action-8', 'new-Action-9']);
  });

  it('does not repoint a channel at an overlapping collection when its own is missing', async () => {
    const items = movies(20);
    collections = [{ id: 'mcu', name: 'MCU', items: items.slice(0, 8) }, { id: 'marvel', name: 'Marvel', items }];
    const [mcu] = await start(items, ['auto-collections']);
    collections = collections.slice(1);
    incoming = items;
    await syncAndRefresh(services);
    expect(queries.getChannelById(db, mcu.id)).toEqual(mcu);
  });

  it('regenerating carries a legacy genre channel over', async () => {
    library = movies(10);
    const legacy = queries.createChannel(db, { name: 'My Action', type: 'auto', genre: 'Action', item_ids: ['old-Action-1'] });
    await manager.generateChannelsFromPresets(['auto-genres']);
    expect(queries.getAllChannels(db)).toMatchObject([
      { id: legacy.id, name: 'My Action', type: 'preset', preset_id: 'auto-genres:action-movies' },
    ]);
  });

  it('regenerates from saved presets, falling back to genres when none still exist', async () => {
    library = movies(10);
    queries.setSetting(db, 'selected_presets', ['award-winners']);
    expect((await manager.regenerate()).map(c => c.name)).toEqual(['Action Movies']);
    queries.setSetting(db, 'selected_presets', ['auto-eras']);
    expect((await manager.regenerate()).every(c => c.preset_id!.startsWith('auto-eras'))).toBe(true);
  });

  it('runs one job at a time, even after a failure', async () => {
    const order: string[] = [];
    const failing = exclusive(async () => { await Promise.resolve(); order.push('a'); throw new Error('x'); });
    const next = exclusive(async () => { order.push('b'); });
    await expect(failing).rejects.toThrow('x');
    await next;
    expect(order).toEqual(['a', 'b']);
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
