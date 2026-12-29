import type { ChannelFilter, ChannelPreset, MediaItem } from '../types/index.js';
import type { MediaProvider } from './MediaProvider.js';

const HOUR_MS = 60 * 60 * 1000;
const MAX_GENRE_CHANNELS_PER_ITEM = 3;

/** What a channel needs to avoid being the same few titles all day. A series counts as one title. */
interface Minimum {
  durationMs: number;
  movies: number;
  series: number;
  /** For channels mixing movies and series where neither is enough alone. */
  combined: number;
}
const BROAD_MINIMUM: Minimum = { durationMs: 4 * HOUR_MS, movies: 8, series: 3, combined: 8 };
const NARROW_MINIMUM: Minimum = { durationMs: 2 * HOUR_MS, movies: 4, series: 3, combined: 8 };
const FIXED_PRESET_MINIMUM: Minimum = { durationMs: 4 * HOUR_MS, movies: 1, series: 1, combined: 1 };
const MINIMUMS: Record<string, Minimum> = {
  genres: BROAD_MINIMUM, eras: BROAD_MINIMUM, studios: BROAD_MINIMUM, networks: BROAD_MINIMUM,
  directors: NARROW_MINIMUM, actors: NARROW_MINIMUM, composers: NARROW_MINIMUM, collections: NARROW_MINIMUM,
};

/** Kinds whose too-small groups are pooled into one channel instead of dropped. */
const MERGED_NAMES: Record<string, (half?: string) => string> = {
  eras: half => (half ? `Classics ${half}` : 'Classics'),
  collections: half => (half ? `${half === 'TV' ? 'TV' : 'Movie'} Collections` : 'Collections'),
  directors: half => (half === 'TV' ? "Directors' Showcase TV" : "Directors' Showcase"),
  actors: half => (half === 'TV' ? "Actors' Showcase TV" : "Actors' Showcase"),
  composers: half => (half === 'TV' ? "Composers' Showcase TV" : "Composers' Showcase"),
};

// People in these lists rank first (in list order) when they appear in the library;
// everyone else follows by number of library items.

const PRIORITY_DIRECTORS: string[] = [
  'Steven Spielberg', 'Christopher Nolan', 'Martin Scorsese',
  'Quentin Tarantino', 'David Fincher', 'Ridley Scott',
  'Denis Villeneuve', 'James Cameron', 'Stanley Kubrick',
  'Alfred Hitchcock', 'Francis Ford Coppola', 'Clint Eastwood',
  'Coen Brothers', 'Joel Coen', 'Ethan Coen',
  'Tim Burton', 'Wes Anderson', 'Peter Jackson',
  'Guillermo del Toro', 'Michael Mann', 'David Lynch',
  'Spike Lee', 'Ron Howard', 'Robert Zemeckis',
  'Sam Raimi', 'Danny Boyle', 'Guy Ritchie',
  'Jordan Peele', 'Greta Gerwig', 'Damien Chazelle',
  'Bong Joon-ho', 'Park Chan-wook', 'Hayao Miyazaki',
  'Akira Kurosawa', 'Wong Kar-wai', 'Alfonso Cuarón',
  'Alejandro González Iñárritu', 'Kathryn Bigelow', 'Sofia Coppola',
  'Paul Thomas Anderson', 'Darren Aronofsky', 'Edgar Wright',
  'Rian Johnson', 'Taika Waititi', 'Barry Jenkins',
  'Chloé Zhao', 'Ryan Coogler',
];

const PRIORITY_ACTORS: string[] = [
  'Tom Hanks', 'Leonardo DiCaprio', 'Robert De Niro',
  'Meryl Streep', 'Denzel Washington', 'Brad Pitt',
  'Morgan Freeman', 'Al Pacino', 'Cate Blanchett',
  'Matt Damon', 'Christian Bale', 'Joaquin Phoenix',
  'Tom Cruise', 'Samuel L. Jackson', 'Anthony Hopkins',
  'Scarlett Johansson', 'Will Smith', 'Jake Gyllenhaal',
  'Amy Adams', 'Natalie Portman', 'Ryan Gosling',
  'Margot Robbie', 'Viola Davis', 'Florence Pugh',
  'Timothée Chalamet', 'Robert Downey Jr.', 'Keanu Reeves',
  'Harrison Ford', 'Frances McDormand', 'Tilda Swinton',
  'Willem Dafoe', 'Gary Oldman', 'Kate Winslet',
  'Sandra Bullock', 'Nicole Kidman', 'Charlize Theron',
  'Michael B. Jordan', 'Oscar Isaac', 'Adam Driver',
  'Emma Stone', 'Jennifer Lawrence', 'Saoirse Ronan',
  'Daniel Craig', 'Benedict Cumberbatch', 'Idris Elba',
];

const PRIORITY_COMPOSERS: string[] = [
  'John Williams', 'Hans Zimmer', 'Ennio Morricone',
  'Howard Shore', 'Danny Elfman', 'Alexandre Desplat',
  'Thomas Newman', 'James Horner', 'Alan Silvestri',
  'Ludwig Göransson', 'Michael Giacchino', 'James Newton Howard',
  'Randy Newman', 'Trent Reznor', 'Atticus Ross',
  'Bernard Herrmann', 'Jerry Goldsmith', 'Jonny Greenwood',
  'Hildur Guðnadóttir', 'Justin Hurwitz', 'Carter Burwell',
  'Joe Hisaishi', 'Ramin Djawadi', 'Bear McCreary',
  'Clint Mansell', 'Max Richter', 'Nicholas Britell',
];

// Shown first in the guide, in this order.
const PRIORITY_GENRES = [
  'Action', 'Comedy', 'Drama', 'Horror', 'Science Fiction', 'Thriller',
  'Romance', 'Adventure', 'Fantasy', 'Animation',
];
const GENRE_ALIASES: Record<string, string> = {
  'sci-fi': 'Science Fiction',
  'anime': 'Animation',
  'stand-up': 'Comedy',
};

const DECADE_NAMES: Record<number, string> = {
  1950: '50s Channel', 1960: '60s Channel', 1970: '70s Channel', 1980: '80s Channel', 1990: '90s Channel',
};

export interface GlobalFilters {
  genreFilter: { mode: string; genres: string[] };
  contentTypes: { movies: boolean; tv_shows: boolean };
  ratingFilter: { mode: string; ratings: string[] };
  separateContentTypes: boolean;
  unwatchedOnly: boolean;
}

/** Library items that could become channels; `key` becomes the channel's preset_id. */
export interface ChannelGroup {
  key: string;
  name: string;
  filter: ChannelFilter;
  items: MediaItem[];
  genre?: string;
}

export interface ChannelDraft {
  name: string;
  preset_id: string;
  filter: ChannelFilter;
  item_ids: string[];
  genre?: string;
}

// ─── Eligibility ──────────────────────────────────────────

/** In 'allow' mode the list holds BLOCKED values; legacy 'deny' mode blocks everything else. */
function isValueAllowed(value: string, mode: string, list: string[]): boolean {
  const listed = list.some(v => v.toLowerCase() === value.toLowerCase());
  return mode === 'allow' ? !listed : listed;
}

function isRatingAllowed(rating: string | undefined, filter: GlobalFilters['ratingFilter']): boolean {
  if (filter.ratings.length === 0) return true;
  // With a rating filter on, unrated content is never let through.
  const value = (rating ?? '').trim();
  if (!value || value.toLowerCase() === 'not rated') return false;
  return isValueAllowed(value, filter.mode, filter.ratings);
}

function isGenreAllowed(genre: string, filter: GlobalFilters['genreFilter']): boolean {
  return filter.genres.length === 0 || isValueAllowed(genre, filter.mode, filter.genres);
}

/** Whether an item passes the user's global content filters. */
export function isEligible(item: MediaItem, filters: GlobalFilters): boolean {
  if (item.Type === 'Movie' && !filters.contentTypes.movies) return false;
  if (item.Type === 'Episode' && !filters.contentTypes.tv_shows) return false;
  if (filters.unwatchedOnly && item.UserData?.Played) return false;
  return isRatingAllowed(item.OfficialRating, filters.ratingFilter)
    && (item.Genres ?? []).every(g => isGenreAllowed(g, filters.genreFilter));
}

/** The unit viewers notice repeating: a movie, or a whole series. */
export function titleKey(item: MediaItem): string {
  return item.Type === 'Episode' ? item.SeriesId ?? item.SeriesName ?? item.Id : item.Id;
}

const countTitles = (items: MediaItem[]) => new Set(items.map(titleKey)).size;

// ─── Grouping ─────────────────────────────────────────────

const slug = (name: string) => name.toLowerCase().replace(/\s+/g, '-');

function groupBy<K>(items: MediaItem[], keysOf: (item: MediaItem) => K[]): Map<K, MediaItem[]> {
  const groups = new Map<K, MediaItem[]>();
  for (const item of items) {
    for (const key of new Set(keysOf(item))) {
      const existing = groups.get(key);
      if (existing) existing.push(item);
      else groups.set(key, [item]);
    }
  }
  return groups;
}

const people = (item: MediaItem, type: string) =>
  (item.People ?? []).filter(p => p.Type === type && p.Name).map(p => p.Name);
const studios = (item: MediaItem) => (item.Studios ?? []).map(s => s.Name).filter(Boolean);

interface NameGrouping {
  namesOf: (item: MediaItem) => string[];
  filterKey: 'directors' | 'actors' | 'composers' | 'studios';
  minItems: number;
  limit: number;
  priority?: string[];
}

const NAME_GROUPINGS: Record<string, NameGrouping> = {
  directors: { namesOf: i => people(i, 'Director'), filterKey: 'directors', minItems: 2, limit: 10, priority: PRIORITY_DIRECTORS },
  // Top-billed only
  actors: { namesOf: i => people(i, 'Actor').slice(0, 3), filterKey: 'actors', minItems: 5, limit: 10, priority: PRIORITY_ACTORS },
  composers: { namesOf: i => people(i, 'Composer'), filterKey: 'composers', minItems: 3, limit: 10, priority: PRIORITY_COMPOSERS },
  studios: { namesOf: studios, filterKey: 'studios', minItems: 5, limit: 10 },
  networks: { namesOf: i => (i.Type === 'Episode' ? studios(i) : []), filterKey: 'studios', minItems: 3, limit: 15 },
};

/** Sort names by position in `priority`, then by how many items they have. */
function rankNames(groups: Map<string, MediaItem[]>, priority: string[] = []): [string, MediaItem[]][] {
  const position = new Map(priority.map((name, i) => [name.toLowerCase(), i]));
  const rank = (name: string) => position.get(name.toLowerCase()) ?? Infinity;
  return [...groups].sort(([a, aItems], [b, bItems]) =>
    rank(a) === rank(b) ? bItems.length - aItems.length : rank(a) - rank(b)
  );
}

const canonicalGenre = (genre: string) =>
  GENRE_ALIASES[genre.toLowerCase()]
  ?? PRIORITY_GENRES.find(g => g.toLowerCase() === genre.toLowerCase())
  ?? genre;

function groupGenres(preset: ChannelPreset, items: MediaItem[]): ChannelGroup[] {
  return rankNames(groupBy(items, i => (i.Genres ?? []).map(canonicalGenre)), PRIORITY_GENRES)
    .map(([genre, genreItems]) => ({
      key: `${preset.id}:${slug(genre)}`, name: genre, filter: { ...preset.filter, genres: [genre] }, items: genreItems, genre,
    }));
}

function groupDecades(preset: ChannelPreset, items: MediaItem[]): ChannelGroup[] {
  const decades = groupBy(items, i => (i.ProductionYear ? [Math.floor(i.ProductionYear / 10) * 10] : []));
  return [...decades]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([start, decadeItems]) => ({
      key: `${preset.id}:${start}s`,
      name: DECADE_NAMES[start] ?? `${start}s Channel`,
      filter: { ...preset.filter, minYear: start, maxYear: start + 9 },
      items: decadeItems,
    }));
}

/**
 * Split eligible items into the candidate channels of a dynamic preset, in display order.
 * `everyName` skips the popularity cut, so an existing channel can always find its group.
 */
export async function groupLibrary(
  preset: ChannelPreset, eligible: MediaItem[], provider: MediaProvider, everyName = false,
): Promise<ChannelGroup[]> {
  const eligibleIds = new Set(eligible.map(i => i.Id));
  const onlyEligible = (items: MediaItem[]) => items.filter(i => eligibleIds.has(i.Id));
  switch (preset.dynamicType) {
    case 'genres': return groupGenres(preset, eligible);
    case 'eras': return groupDecades(preset, eligible);
    case 'collections':
      return (await provider.getCollections()).map(c => ({
        key: `${preset.id}:${c.id}`, name: c.name, filter: { ...preset.filter, collectionId: c.id }, items: onlyEligible(c.items),
      }));
    case 'playlists':
      return (await provider.getPlaylists()).map(p => ({
        key: `${preset.id}:${p.id}`, name: p.name, filter: { ...preset.filter, playlistId: p.id }, items: onlyEligible(p.items),
      }));
  }
  const grouping = NAME_GROUPINGS[preset.dynamicType ?? ''];
  if (!grouping) return [];
  const ranked = rankNames(groupBy(eligible, grouping.namesOf), grouping.priority);
  return (everyName ? ranked : ranked.filter(([, items]) => items.length >= grouping.minItems).slice(0, grouping.limit))
    .map(([name, items]) => ({
      key: `${preset.id}:${slug(name)}`, name, filter: { ...preset.filter, [grouping.filterKey]: [name] }, items,
    }));
}

// ─── Shaping ──────────────────────────────────────────────

const HALVES = [
  { type: 'Movie', suffix: 'Movies', filter: { includeMovies: true, includeEpisodes: false } },
  { type: 'Episode', suffix: 'TV', filter: { includeMovies: false, includeEpisodes: true } },
];

/** Put each item on at most three genre channels, filling the scarcest first so they are not starved. */
export function limitGenreOverlap<T extends { items: MediaItem[] }>(channels: T[]): T[] {
  const uses = new Map<string, number>();
  const limited = new Map<T, MediaItem[]>();
  for (const channel of [...channels].sort((a, b) => countTitles(a.items) - countTitles(b.items))) {
    const items = channel.items.filter(i => (uses.get(i.Id) ?? 0) < MAX_GENRE_CHANNELS_PER_ITEM);
    for (const i of items) uses.set(i.Id, (uses.get(i.Id) ?? 0) + 1);
    limited.set(channel, items);
  }
  return channels.map(channel => ({ ...channel, items: limited.get(channel)! }));
}

/** Every key a channel can be built from: whole groups, plus their movie and TV halves. */
export function itemsByKey(groups: ChannelGroup[]): Map<string, MediaItem[]> {
  return new Map([
    ...groups.flatMap(g => HALVES.map(half =>
      [halfKey(g.key, half.suffix), g.items.filter(i => i.Type === half.type)] as const)),
    // Whole groups last: a genre really named "Reality TV" beats the TV half of "Reality"
    ...groups.map(g => [g.key, g.items] as const),
  ]);
}

const halfKey = (key: string, suffix: string) => `${key}-${suffix.toLowerCase()}`;

/** Turn a preset's groups into channels: split movies from TV, enforce minimums, pool what is too small. */
export function shapeGroups(
  preset: ChannelPreset, groups: ChannelGroup[], filters: GlobalFilters, durationMs: (item: MediaItem) => number,
): ChannelGroup[] {
  const kind = preset.dynamicType ?? '';
  // The user picked these titles, so they are never split or judged too small.
  if (kind === 'playlists') return groups.filter(g => g.items.length > 0);

  const minimum = MINIMUMS[kind] ?? FIXED_PRESET_MINIMUM;
  const split = filters.separateContentTypes && filters.contentTypes.movies && filters.contentTypes.tv_shows
    && preset.filter.includeMovies !== false && preset.filter.includeEpisodes !== false;

  const isEnough = ({ items }: ChannelGroup) => {
    if (items.reduce((sum, i) => sum + durationMs(i), 0) < minimum.durationMs) return false;
    const movies = countTitles(items.filter(i => i.Type === 'Movie'));
    const series = countTitles(items) - movies;
    return movies >= minimum.movies || series >= minimum.series || movies + series >= minimum.combined;
  };

  const shape = (group: ChannelGroup, nameOf: (half?: string) => string) => {
    const parts = !split ? [{ ...group, name: nameOf() }] : HALVES.map(half => ({
      ...group,
      key: halfKey(group.key, half.suffix),
      name: nameOf(half.suffix),
      filter: { ...group.filter, ...half.filter },
      items: group.items.filter(i => i.Type === half.type),
    }));
    const enough = parts.filter(isEnough);
    if (enough.length === 0 && isEnough(group)) return { enough: [{ ...group, name: nameOf() }], tooSmall: [] };
    return { enough, tooSmall: parts.filter(p => !enough.includes(p) && p.items.length > 0) };
  };

  const shaped = groups.map(group => shape(group, half => (half ? `${group.name} ${half}` : group.name)));
  let channels = shaped.flatMap(s => s.enough);
  if (kind === 'genres') {
    // Dropping a channel frees its titles for others, so share them out again
    for (;;) {
      const limited = limitGenreOverlap(channels);
      if (limited.every(isEnough)) return limited;
      channels = channels.filter((_, i) => isEnough(limited[i]));
    }
  }

  const mergedName = MERGED_NAMES[kind];
  const small = shaped.flatMap(s => s.tooSmall);
  if (!mergedName || small.length === 0) return channels;
  const pool: ChannelGroup = {
    key: `${preset.id}:merged`,
    name: mergedName(),
    filter: { ...preset.filter, mergedFrom: small.map(part => part.key) },
    items: [...new Map(small.flatMap(part => part.items).map(i => [i.Id, i])).values()],
  };
  return [...channels, ...shape(pool, mergedName).enough];
}
