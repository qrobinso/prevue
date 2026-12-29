import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb, createMockMovie } from '../helpers/setup.js';
import { buildRelevance } from '../../src/services/relevance.js';
import * as queries from '../../src/db/queries.js';

const NOW = new Date('2026-02-11T18:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86400000).toISOString().replace('T', ' ').slice(0, 19);

describe('buildRelevance', () => {
  let db: Database.Database;
  const movie = (Id: string, genre: string, extra = {}) => createMockMovie({ Id, Genres: [genre], CommunityRating: 7, ...extra });
  const action = movie('action', 'Action');
  const drama = movie('drama', 'Drama');
  const seen = movie('seen', 'Action');
  const liked = movie('liked', 'Drama', { UserData: { IsFavorite: true } });
  const great = movie('great', 'Drama', { CommunityRating: 9 });
  const awful = movie('awful', 'Drama', { CommunityRating: 1 });
  const unrated = movie('unrated', 'Drama', { CommunityRating: undefined });
  const items = [action, drama, seen, liked, great, awful, unrated];
  const provider = { getLibraryItems: () => items, getItem: (id: string) => items.find(i => i.Id === id) } as any;
  const relevance = () => buildRelevance(db, provider, NOW);
  const watch = (itemId: string, startedAt: string, hours: number) => db.prepare(
    "INSERT INTO watch_sessions (client_id, item_id, started_at, duration_seconds) VALUES ('c', ?, ?, ?)"
  ).run(itemId, startedAt, hours * 3600);

  beforeEach(() => { db = createTestDb(); });

  it('is neutral without history, and prefers higher rated and favorite items', () => {
    const score = relevance();
    expect([score(action), score(drama), score(unrated)]).toEqual([1, 1, 1]);
    expect(score(great)).toBeGreaterThan(1);
    expect(score(awful)).toBeLessThan(1);
    expect(score(liked)).toBeGreaterThan(1);
  });

  it('prefers watched genres but not the movie just watched', () => {
    watch('seen', daysAgo(2), 10);
    const score = relevance();
    expect(score(action)).toBeGreaterThan(score(drama));
    expect(score(seen)).toBeLessThan(score(action));
  });

  it('weighs recent watching more than old, and ignores what is older than 90 days', () => {
    watch('seen', daysAgo(5), 6);
    watch('drama', daysAgo(80), 6);
    watch('drama', daysAgo(100), 500);
    expect(relevance()(action)).toBeGreaterThan(relevance()(unrated));
  });

  it('ignores history when there is little of it or metrics are off', () => {
    watch('seen', daysAgo(2), 1);
    expect(relevance()(action)).toBe(1);
    watch('seen', daysAgo(2), 50);
    queries.setSetting(db, 'metrics_enabled', false);
    expect(relevance()(action)).toBe(1);
  });

  it('stays between 0.5 and 2', () => {
    watch('awful', daysAgo(1), 1);
    watch('seen', daysAgo(1), 50);
    const score = relevance();
    for (const item of items) {
      expect(score(item)).toBeGreaterThanOrEqual(0.5);
      expect(score(item)).toBeLessThanOrEqual(2);
    }
  });
});
