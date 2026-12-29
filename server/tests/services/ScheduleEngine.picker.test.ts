import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb, createMockMovie, createMockEpisodeSeries } from '../helpers/setup.js';
import { ScheduleEngine } from '../../src/services/ScheduleEngine.js';
import * as queries from '../../src/db/queries.js';
import { getBlockStart, getNextBlockStart } from '../../src/utils/time.js';
import type { MediaItem, ScheduleProgram, ChannelFilter } from '../../src/types/index.js';

const minutes = (n: number) => n * 60 * 10_000_000;
const movies = (count: number, length = 100, extra: Partial<MediaItem> = {}) => Array.from({ length: count }, (_, i) =>
  createMockMovie({ Id: `m${extra.OfficialRating ?? ''}${i}`, RunTimeTicks: minutes(length + i), ...extra }));

const switches = (items: MediaItem[]) =>
  items.slice(1).filter((item, i) => item.OfficialRating !== items[i].OfficialRating).length;

describe('picker', () => {
  let db: Database.Database;
  beforeEach(() => { db = createTestDb(); });

  async function air(items: MediaItem[], days: number, filter?: ChannelFilter) {
    const provider = {
      getLibraryItems: () => items,
      getItem: (id: string) => items.find(i => i.Id === id),
      getItemDurationMs: (i: MediaItem) => (i.RunTimeTicks ?? 0) / 10000,
    } as any;
    const engine = new ScheduleEngine(db, provider);
    const channel = queries.createChannel(db, { name: 'C', type: 'preset', item_ids: items.map(i => i.Id), filter });
    const blocks: ScheduleProgram[][] = [];
    let start = getBlockStart(new Date('2026-02-11T18:00:00.000Z'));
    for (let d = 0; d < days; d++) {
      blocks.push((await engine.generateBlock(channel, start)).programs);
      start = getNextBlockStart(start);
    }
    const byId = new Map(items.map(i => [i.Id, i]));
    const aired = blocks.map(b => b.filter(p => p.type === 'program').map(p => byId.get(p.media_item_id)!));
    return { engine, channel, blocks, aired, all: aired.flat() };
  }

  it('airs nearly everything before long and never repeats a movie within a day', async () => {
    const { blocks, all } = await air(movies(30), 5);
    expect(new Set(all.map(i => i.Id)).size).toBeGreaterThanOrEqual(27);
    const lastEnd = new Map<string, number>();
    for (const p of blocks.flat().filter(p => p.type === 'program')) {
      const start = Date.parse(p.start_time);
      expect(start - (lastEnd.get(p.media_item_id) ?? 0)).toBeGreaterThanOrEqual(24 * 3600_000);
      lastEnd.set(p.media_item_id, Date.parse(p.end_time));
    }
  });

  it('does not favor long movies', async () => {
    const short = movies(20, 90).map(m => ({ ...m, Id: `short-${m.Id}` }));
    const long = movies(20, 170).map(m => ({ ...m, Id: `long-${m.Id}` }));
    const ids = new Set((await air([...short, ...long], 5)).all.map(i => i.Id));
    const share = (set: MediaItem[]) => set.filter(i => ids.has(i.Id)).length / set.length;
    expect(Math.abs(share(short) - share(long))).toBeLessThan(0.2);
  });

  it('continues each series across blocks', async () => {
    const shows = ['a', 'b', 'c'].flatMap(id => createMockEpisodeSeries(id, id, 200).map(e => ({ ...e, RunTimeTicks: minutes(45) })));
    const { all } = await air(shows, 3);
    for (const id of ['a', 'b', 'c']) {
      const positions = all.filter(i => i.SeriesId === id).map(i => shows.indexOf(i) % 200);
      expect(positions.length).toBeGreaterThan(5);
      positions.slice(1).forEach((p, i) => expect(p).toBe((positions[i] + 1) % 200));
    }
  });

  it('runs single episodes on anthology and shuffle channels', async () => {
    const shows = ['a', 'b', 'c', 'd'].flatMap(id => createMockEpisodeSeries(id, id, 50));
    for (const filter of [{ anthologyMode: true }, { shuffleMode: true }]) {
      const { all } = await air(shows, 1, filter);
      const sameAsPrevious = all.slice(1).filter((e, i) => e.SeriesId === all[i].SeriesId).length;
      expect(sameAsPrevious).toBeLessThan(all.length / 2);
    }
  });

  it('never airs movies back to back when a series is available', async () => {
    const show = createMockEpisodeSeries('a', 'a', 300).map(e => ({ ...e, OfficialRating: 'R', RunTimeTicks: minutes(30) }));
    const { all } = await air([...movies(20, 100, { OfficialRating: 'R' }), ...show], 3);
    expect(all.some(i => i.Type === 'Movie')).toBe(true);
    // The last slot of a block may only fit one kind
    const pairs = all.slice(1).filter((e, i) => e.Type === 'Movie' && all[i].Type === 'Movie').length;
    expect(pairs).toBeLessThanOrEqual(1);
  });

  it('airs a small kids side too, in one stretch per block', async () => {
    const { aired, all } = await air([...movies(10, 100, { OfficialRating: 'G' }), ...movies(34, 100, { OfficialRating: 'R' })], 28);
    for (const block of aired) expect(switches(block)).toBeLessThanOrEqual(1);
    expect(new Set(all.filter(i => i.OfficialRating === 'G').map(i => i.Id)).size).toBe(10);
  });

  it('continues a trimmed block on the same side and on the quarter hour', async () => {
    queries.setSetting(db, 'schedule_alignment', '15min');
    const items = [...movies(20, 100, { OfficialRating: 'G' }), ...movies(20, 100, { OfficialRating: 'R' })];
    for (let hour = 1; hour < 20; hour++) {
      db = createTestDb();
      queries.setSetting(db, 'schedule_alignment', '15min');
      const { engine, channel, blocks } = await air(items, 1);
      const now = new Date(Date.parse(blocks[0][0].start_time) + hour * 3600_000);
      engine.trimUpcoming(channel, now, () => true);
      const { programs } = await engine.generateBlock(channel, new Date(blocks[0][0].start_time));
      const played = programs.filter(p => p.type === 'program');
      expect(switches(played.map(p => items.find(i => i.Id === p.media_item_id)!))).toBeLessThanOrEqual(1);
      for (const p of played) expect(Date.parse(p.start_time) % (15 * 60_000)).toBe(0);
      programs.slice(1).forEach((p, i) => expect(p.start_time).toBe(programs[i].end_time));
    }
  });

  it('works with a single movie and with one short series', async () => {
    expect((await air(movies(1), 2)).all.length).toBeGreaterThan(10);
    expect((await air(createMockEpisodeSeries('a', 'a', 3), 2)).all.length).toBeGreaterThan(10);
  });

  it('leaves the block to filler when nothing has a runtime', async () => {
    const { blocks, all } = await air(movies(3).map(m => ({ ...m, RunTimeTicks: 0 })), 1);
    expect(all).toEqual([]);
    expect(blocks[0]).toEqual([]);
  });

  it('gives the same schedule for the same history', async () => {
    const first = await air(movies(20), 3);
    db = createTestDb();
    expect((await air(movies(20), 3)).blocks).toEqual(first.blocks);
  });
});
