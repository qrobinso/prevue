import type Database from 'better-sqlite3';
import type { MediaItem } from '../types/index.js';
import type { MediaProvider } from './MediaProvider.js';
import * as queries from '../db/queries.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const TASTE_DAYS = 90;
const TASTE_HALF_LIFE_DAYS = 30;
const MIN_TASTE_SECONDS = 5 * 60 * 60; // Less watch time than this says little about taste
const JUST_WATCHED_DAYS = 30;
const JUST_WATCHED_SECONDS = 10 * 60; // Shorter is channel surfing

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * How much the household is likely to want each item: 0.5 to 2, where 1 is neutral.
 * It only nudges the picker's choice among titles that are due to air.
 */
export function buildRelevance(
  db: Database.Database, provider: MediaProvider, now: Date,
): (item: MediaItem) => number {
  const ratings = provider.getLibraryItems()
    .flatMap(i => (i.CommunityRating ? [i.CommunityRating] : []))
    .sort((a, b) => a - b);
  const median = ratings[Math.floor(ratings.length / 2)];

  const genreTime = new Map<string, number>();
  const recentlyWatched = new Map<string, number>();
  let totalSeconds = 0;
  const watched = queries.getSetting(db, 'metrics_enabled') === false
    ? []
    : queries.getWatchedItems(db, new Date(now.getTime() - TASTE_DAYS * DAY_MS).toISOString());
  for (const { item_id, started_at, duration_seconds } of watched) {
    const item = item_id ? provider.getItem(item_id) : undefined;
    if (!item) continue;
    // SQLite writes UTC without saying so
    const startedAt = new Date(started_at.includes('T') ? started_at : `${started_at.replace(' ', 'T')}Z`);
    const ageDays = Math.max(0, (now.getTime() - startedAt.getTime()) / DAY_MS);
    if (ageDays <= JUST_WATCHED_DAYS) {
      recentlyWatched.set(item.Id, (recentlyWatched.get(item.Id) ?? 0) + duration_seconds);
    }
    totalSeconds += duration_seconds;
    for (const genre of item.Genres ?? []) {
      genreTime.set(genre, (genreTime.get(genre) ?? 0) + duration_seconds * 0.5 ** (ageDays / TASTE_HALF_LIFE_DAYS));
    }
  }
  const topGenreTime = Math.max(0, ...genreTime.values());

  return item => {
    let score = 1;
    if (item.CommunityRating && median) score *= clamp(1 + (item.CommunityRating - median) * 0.15, 0.7, 1.3);
    if (item.UserData?.IsFavorite) score *= 1.3;
    if (totalSeconds >= MIN_TASTE_SECONDS && topGenreTime > 0 && item.Genres?.length) {
      const liked = item.Genres.reduce((sum, g) => sum + (genreTime.get(g) ?? 0) / topGenreTime, 0) / item.Genres.length;
      score *= 0.8 + 0.5 * liked;
    }
    if (item.Type === 'Movie' && (recentlyWatched.get(item.Id) ?? 0) >= JUST_WATCHED_SECONDS) score *= 0.6;
    return clamp(score, 0.5, 2);
  };
}
