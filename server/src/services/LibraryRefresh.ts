import type Database from 'better-sqlite3';
import type { MediaItem } from '../types/index.js';
import type { ChannelManager } from './ChannelManager.js';
import type { MediaProvider } from './MediaProvider.js';
import type { ScheduleEngine } from './ScheduleEngine.js';
import * as queries from '../db/queries.js';

interface RefreshServices {
  db: Database.Database;
  provider: MediaProvider;
  channelManager: ChannelManager;
  scheduleEngine: ScheduleEngine;
}

/** What an item is, independent of its server ID. Undefined when metadata is too thin to be sure. */
function identity(item: MediaItem): string | undefined {
  if (item.Type === 'Movie') {
    return item.Name && item.ProductionYear ? JSON.stringify([item.Name, item.ProductionYear]) : undefined;
  }
  if (!item.SeriesName || item.ParentIndexNumber == null || item.IndexNumber == null) return undefined;
  return JSON.stringify([item.SeriesName, item.ParentIndexNumber, item.IndexNumber]);
}

/** Map IDs that vanished to the IDs that replaced them, only where the match is one-to-one. */
export function buildIdRemap(before: MediaItem[], after: MediaItem[]): Map<string, string> {
  const uniqueByIdentity = (items: MediaItem[], known: MediaItem[]) => {
    const knownIds = new Set(known.map(i => i.Id));
    const found = new Map<string, MediaItem | null>();
    for (const item of items) {
      const key = knownIds.has(item.Id) ? undefined : identity(item);
      if (key) found.set(key, found.has(key) ? null : item);
    }
    return found;
  };
  const appeared = uniqueByIdentity(after, before);
  const remap = new Map<string, string>();
  for (const [key, old] of uniqueByIdentity(before, after)) {
    const replacement = appeared.get(key);
    if (!old || !replacement) continue;
    remap.set(old.Id, replacement.Id);
    // Schedules point at the series for episode artwork
    if (old.SeriesId && replacement.SeriesId && old.SeriesId !== replacement.SeriesId) {
      remap.set(old.SeriesId, replacement.SeriesId);
    }
  }
  return remap;
}

// Items that left without a replacement. Removing and re-adding a library can span two syncs.
// shortcut: kept in memory only, store it if restarts in between turn out to matter
const vanished = new WeakMap<Database.Database, Map<string, MediaItem>>();

/** Sync the library and carry channels and schedules over to any reissued IDs. */
export async function syncAndRemap(
  { db, provider }: Pick<RefreshServices, 'db' | 'provider'>, onProgress?: (message: string) => void,
): Promise<void> {
  const before = new Map(vanished.get(db));
  for (const item of provider.getLibraryItems()) before.set(item.Id, item);

  const after = await provider.syncLibrary(onProgress);
  if (after.length === 0) throw new Error('Library sync returned no items, so channels were left alone');
  queries.setSetting(db, 'last_library_sync', new Date().toISOString());

  const remap = buildIdRemap([...before.values()], after);
  if (remap.size > 0) {
    queries.remapItemIds(db, remap);
    console.log(`[LibraryRefresh] Carried ${remap.size} reissued IDs over`);
  }
  for (const { Id } of after) before.delete(Id);
  for (const id of remap.keys()) before.delete(id);
  vanished.set(db, before);
}

let queue: Promise<unknown> = Promise.resolve();

/** Run jobs that rewrite the generated channels one at a time, so none works from a stale view. */
export function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const result = queue.then(job);
  queue = result.catch(() => undefined);
  return result;
}

/** Sync, then update what is inside existing channels and repair schedules. */
export function syncAndRefresh(
  services: RefreshServices, onProgress?: (message: string) => void,
): Promise<{ changed: boolean }> {
  return exclusive(async () => {
    await syncAndRemap(services, onProgress);
    const updated = await services.channelManager.refreshContents();
    const repaired = await services.scheduleEngine.repairSchedules();
    if (updated + repaired > 0) {
      console.log(`[LibraryRefresh] Updated ${updated} channels, repaired ${repaired} schedules`);
    }
    return { changed: updated + repaired > 0 };
  });
}
