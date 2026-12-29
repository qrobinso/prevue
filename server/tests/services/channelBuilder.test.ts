import { describe, it, expect } from 'vitest';
import { groupLibrary, shapeGroups } from '../../src/services/channelBuilder.js';
import type { GlobalFilters } from '../../src/services/channelBuilder.js';
import { getPresetById } from '../../src/data/channelPresets.js';
import { createMockMovie, createMockEpisodeSeries } from '../helpers/setup.js';
import type { MediaItem } from '../../src/types/index.js';

const filters: GlobalFilters = {
  genreFilter: { mode: 'allow', genres: [] },
  contentTypes: { movies: true, tv_shows: true },
  ratingFilter: { mode: 'allow', ratings: [] },
  separateContentTypes: true,
  unwatchedOnly: false,
};

let nextId = 0;
const movies = (count: number, overrides: Partial<MediaItem>) =>
  Array.from({ length: count }, () => createMockMovie({ Id: `m${nextId++}`, ...overrides }));
const shows = (count: number, overrides: Partial<MediaItem>) =>
  Array.from({ length: count }, () => `s${nextId++}`)
    .flatMap(id => createMockEpisodeSeries(id, id, 10).map(ep => ({ ...ep, ...overrides })));

async function build(presetId: string, items: MediaItem[], provider: object = {}) {
  const preset = getPresetById(presetId)!;
  const groups = await groupLibrary(preset, items, provider as any);
  return shapeGroups(preset, groups, filters, i => (i.RunTimeTicks ?? 0) / 10000);
}
const names = (channels: { name: string }[]) => channels.map(c => c.name);

describe('channel minimums', () => {
  it('needs 8 movies or 3 series, however long they run', async () => {
    const channels = await build('auto-genres', [
      ...movies(8, { Genres: ['Action'] }), ...movies(7, { Genres: ['Western'] }),
      ...shows(3, { Genres: ['Comedy'] }), ...shows(2, { Genres: ['Reality-TV'] }),
    ]);
    expect(names(channels)).toEqual(['Action Movies', 'Comedy TV']);
  });

  it('combines movies and TV only when both are too small alone', async () => {
    const channels = await build('auto-genres', [
      ...movies(6, { Genres: ['Western'] }), ...shows(2, { Genres: ['Western'] }),
      ...movies(20, { Genres: ['Action'] }), ...shows(2, { Genres: ['Action'] }),
    ]);
    expect(names(channels).sort()).toEqual(['Action Movies', 'Western']);
  });

  it('keeps playlists whatever their size', async () => {
    const [item] = movies(1, {});
    const channels = await build('auto-playlists', [item], { getPlaylists: async () => [{ id: 'p', name: 'Mine', items: [item] }] });
    expect(names(channels)).toEqual(['Mine']);
  });
});

describe('merging', () => {
  it('pools small decades into Classics without repeating a title', async () => {
    const channels = await build('auto-eras', [
      ...movies(10, { ProductionYear: 1999 }), ...movies(5, { ProductionYear: 1955 }), ...movies(4, { ProductionYear: 1968 }),
    ]);
    expect(names(channels)).toEqual(['90s Channel Movies', 'Classics Movies']);
    expect(channels[1].items).toHaveLength(9);
    expect(channels[1].filter.mergedFrom).toEqual(['auto-eras:1950s-movies', 'auto-eras:1960s-movies']);
  });

  it('pools small collections and directors', async () => {
    const pairs = [movies(2, {}), movies(2, {}), movies(5, {})];
    const collections = await build('auto-collections', pairs.flat(), {
      getCollections: async () => pairs.map((items, i) => ({ id: `c${i}`, name: `Set ${i}`, items })),
    });
    expect(names(collections)).toEqual(['Set 2 Movies', 'Movie Collections']);

    const by = (Name: string) => ({ People: [{ Name, Type: 'Director' }] });
    const directors = await build('auto-directors', [...movies(5, by('A')), ...movies(2, by('B')), ...movies(2, by('C'))]);
    expect(names(directors)).toEqual(['A Movies', "Directors' Showcase"]);
  });

  it('drops the pool when it is still too small', async () => {
    expect(await build('auto-eras', movies(3, { ProductionYear: 1955 }))).toEqual([]);
  });
});

describe('genre overlap', () => {
  it('fills the scarcest genres first and uses a title at most three times', async () => {
    const everything = movies(10, { Genres: ['Action', 'Comedy', 'Drama', 'Fantasy'] });
    const channels = await build('auto-genres', [
      ...movies(30, { Genres: ['Action'] }), ...movies(20, { Genres: ['Comedy'] }), ...movies(15, { Genres: ['Drama'] }), ...everything,
    ]);
    const count = (name: string) => channels.find(c => c.name === name)!.items.length;
    expect(names(channels)).toEqual(['Action Movies', 'Comedy Movies', 'Drama Movies', 'Fantasy Movies']);
    expect([count('Fantasy Movies'), count('Drama Movies'), count('Comedy Movies'), count('Action Movies')]).toEqual([10, 25, 30, 30]);
  });

  it('finds genres that are never listed first', async () => {
    const channels = await build('auto-genres', movies(8, { Genres: ['Action', 'Heist'] }));
    expect(names(channels)).toContain('Heist Movies');
  });
});
