import type { ChannelFilter, ChannelPreset, MediaItem } from '../types/index.js';
import type { MediaProvider } from './MediaProvider.js';

const MIN_CHANNEL_DURATION_MS = 4 * 60 * 60 * 1000;
const MIN_PEOPLE_CHANNEL_DURATION_MS = 2 * 60 * 60 * 1000;
const MAX_GENRE_CHANNELS_PER_ITEM = 2;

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

function groupGenres(preset: ChannelPreset, library: MediaItem[], filters: GlobalFilters): ChannelGroup[] {
  const groups = groupBy(library, i => (i.Genres ?? []).map(canonicalGenre));
  const leads = new Set(library.map(i => i.Genres?.[0]));
  const leadCount = groupBy(library, i => (i.Genres ?? []).slice(0, 1));
  return rankNames(groups, PRIORITY_GENRES)
    .filter(([genre]) => (PRIORITY_GENRES.includes(genre) || leads.has(genre)) && isGenreAllowed(genre, filters.genreFilter))
    .sort(([a], [b]) => PRIORITY_GENRES.includes(a) || PRIORITY_GENRES.includes(b)
      ? 0 : (leadCount.get(b)?.length ?? 0) - (leadCount.get(a)?.length ?? 0))
    .map(([genre, items]) => ({
      key: `${preset.id}:${slug(genre)}`, name: genre, filter: { ...preset.filter, genres: [genre] }, items, genre,
    }));
}

function groupDecades(preset: ChannelPreset, library: MediaItem[]): ChannelGroup[] {
  const decades = groupBy(library, i => (i.ProductionYear ? [Math.floor(i.ProductionYear / 10) * 10] : []));
  return [...decades]
    .filter(([, items]) => items.length >= 10)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([start, items]) => ({
      key: `${preset.id}:${start}s`,
      name: DECADE_NAMES[start] ?? `${start}s Channel`,
      filter: { ...preset.filter, minYear: start, maxYear: start + 9 },
      items,
    }));
}

/** Split the library into the candidate channels of a dynamic preset, in display order. */
export async function groupLibrary(
  preset: ChannelPreset, library: MediaItem[], filters: GlobalFilters, provider: MediaProvider,
): Promise<ChannelGroup[]> {
  switch (preset.dynamicType) {
    case 'genres': return groupGenres(preset, library, filters);
    case 'eras': return groupDecades(preset, library);
    case 'collections':
      return (await provider.getCollections()).map(c => ({
        key: `${preset.id}:${c.id}`, name: c.name, filter: { ...preset.filter, collectionId: c.id }, items: c.items,
      }));
    case 'playlists':
      return (await provider.getPlaylists()).map(p => ({
        key: `${preset.id}:${p.id}`, name: p.name, filter: { ...preset.filter, playlistId: p.id }, items: p.items,
      }));
  }
  const grouping = NAME_GROUPINGS[preset.dynamicType ?? ''];
  if (!grouping) return [];
  return rankNames(groupBy(library, grouping.namesOf), grouping.priority)
    .filter(([, items]) => items.length >= grouping.minItems)
    .slice(0, grouping.limit)
    .map(([name, items]) => ({
      key: `${preset.id}:${slug(name)}`, name, filter: { ...preset.filter, [grouping.filterKey]: [name] }, items,
    }));
}

// ─── Shaping ──────────────────────────────────────────────

const HALVES = [
  { type: 'Movie', suffix: 'Movies', filter: { includeMovies: true, includeEpisodes: false } },
  { type: 'Episode', suffix: 'TV', filter: { includeMovies: false, includeEpisodes: true } },
];

/** Apply filters, minimums and the movie/TV split to a preset's groups. */
export function shapeGroups(
  preset: ChannelPreset, groups: ChannelGroup[], filters: GlobalFilters, durationMs: (item: MediaItem) => number,
): ChannelGroup[] {
  const isPeople = ['directors', 'actors', 'composers'].includes(preset.dynamicType ?? '');
  const minDurationMs = isPeople ? MIN_PEOPLE_CHANNEL_DURATION_MS : MIN_CHANNEL_DURATION_MS;
  const longEnough = (items: MediaItem[]) => items.reduce((sum, i) => sum + durationMs(i), 0) >= minDurationMs;
  const split = filters.separateContentTypes && filters.contentTypes.movies && filters.contentTypes.tv_shows
    && preset.filter.includeMovies !== false && preset.filter.includeEpisodes !== false;

  const genreUses = new Map<string, number>();
  return groups.flatMap(group => {
    let items = group.items.filter(i => isEligible(i, filters));
    if (preset.dynamicType === 'playlists') return items.length > 0 ? [{ ...group, items }] : [];
    if (preset.dynamicType === 'genres') {
      items = items.filter(i => (genreUses.get(i.Id) ?? 0) < MAX_GENRE_CHANNELS_PER_ITEM);
    }
    if (!longEnough(items)) return [];
    if (preset.dynamicType === 'genres') {
      for (const i of items) genreUses.set(i.Id, (genreUses.get(i.Id) ?? 0) + 1);
    }
    if (!split) return [{ ...group, items }];
    return HALVES.map(half => ({
      ...group,
      key: `${group.key}-${half.suffix.toLowerCase()}`,
      name: `${group.name} ${half.suffix}`,
      filter: { ...group.filter, ...half.filter },
      items: items.filter(i => i.Type === half.type),
    })).filter(part => longEnough(part.items));
  });
}
