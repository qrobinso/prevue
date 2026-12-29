import type Database from 'better-sqlite3';
import type { ServerConfig, Channel, ChannelParsed, ChannelFilter, ScheduleBlock, ScheduleBlockParsed, ScheduleProgram, IconicScene, HiddenGem, Profile, ProfileParsed } from '../types/index.js';

// ─── Servers ──────────────────────────────────────────────

export function getAllServers(db: Database.Database): ServerConfig[] {
  return db.prepare('SELECT * FROM servers ORDER BY id').all() as ServerConfig[];
}

export function getActiveServer(db: Database.Database): ServerConfig | undefined {
  return db.prepare('SELECT * FROM servers WHERE is_active = 1 LIMIT 1').get() as ServerConfig | undefined;
}

export function getServerById(db: Database.Database, id: number): ServerConfig | undefined {
  return db.prepare('SELECT * FROM servers WHERE id = ?').get(id) as ServerConfig | undefined;
}

export function createServer(
  db: Database.Database,
  name: string,
  url: string,
  username: string,
  accessToken: string,
  userId: string,
  serverType: 'jellyfin' | 'plex' = 'jellyfin',
  plexClientId?: string
): ServerConfig {
  // If this is the first server, make it active
  const count = (db.prepare('SELECT COUNT(*) as cnt FROM servers').get() as { cnt: number }).cnt;
  const isActive = count === 0 ? 1 : 0;

  const result = db.prepare(
    'INSERT INTO servers (name, url, username, access_token, user_id, is_active, server_type, plex_client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(name, url, username, accessToken, userId, isActive, serverType, plexClientId ?? null);

  return getServerById(db, result.lastInsertRowid as number)!;
}

export function updateServer(
  db: Database.Database,
  id: number,
  data: Partial<Pick<ServerConfig, 'name' | 'url' | 'username' | 'access_token' | 'user_id' | 'server_type' | 'plex_client_id'>>
): ServerConfig | undefined {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (data.name !== undefined) { fields.push('name = ?'); values.push(data.name); }
  if (data.url !== undefined) { fields.push('url = ?'); values.push(data.url); }
  if (data.username !== undefined) { fields.push('username = ?'); values.push(data.username); }
  if (data.access_token !== undefined) { fields.push('access_token = ?'); values.push(data.access_token); }
  if (data.user_id !== undefined) { fields.push('user_id = ?'); values.push(data.user_id); }
  if (data.server_type !== undefined) { fields.push('server_type = ?'); values.push(data.server_type); }
  if (data.plex_client_id !== undefined) { fields.push('plex_client_id = ?'); values.push(data.plex_client_id); }

  if (fields.length === 0) return getServerById(db, id);

  values.push(id);
  db.prepare(`UPDATE servers SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getServerById(db, id);
}

export function deleteServer(db: Database.Database, id: number): boolean {
  const server = getServerById(db, id);
  if (!server) return false;

  const wasActive = !!server.is_active;

  const txn = db.transaction(() => {
    // When deleting the active server, remove all channels and schedules (they were built from that server's library)
    if (wasActive) {
      db.prepare('DELETE FROM schedule_blocks').run();
      db.prepare('DELETE FROM channels').run();
    }
    db.prepare('DELETE FROM library_cache WHERE server_id = ?').run(id);
    const result = db.prepare('DELETE FROM servers WHERE id = ?').run(id);
    return result.changes > 0;
  });
  return txn();
}

export function setActiveServer(db: Database.Database, id: number): void {
  const txn = db.transaction(() => {
    db.prepare('UPDATE servers SET is_active = 0').run();
    db.prepare('UPDATE servers SET is_active = 1 WHERE id = ?').run(id);
  });
  txn();
}

// ─── Channels ─────────────────────────────────────────────

function parseChannel(ch: Channel): ChannelParsed {
  return { 
    ...ch, 
    item_ids: JSON.parse(ch.item_ids),
    filter: ch.filter ? JSON.parse(ch.filter) : null,
  };
}

export function getAllChannels(db: Database.Database): ChannelParsed[] {
  const rows = db.prepare('SELECT * FROM channels ORDER BY sort_order, number').all() as Channel[];
  return rows.map(parseChannel);
}

export function getChannelById(db: Database.Database, id: number): ChannelParsed | undefined {
  const row = db.prepare('SELECT * FROM channels WHERE id = ?').get(id) as Channel | undefined;
  return row ? parseChannel(row) : undefined;
}

export function getChannelByNumber(db: Database.Database, number: number): ChannelParsed | undefined {
  const row = db.prepare('SELECT * FROM channels WHERE number = ?').get(number) as Channel | undefined;
  return row ? parseChannel(row) : undefined;
}

export function getChannelNames(db: Database.Database): string[] {
  const rows = db.prepare('SELECT name FROM channels').all() as { name: string }[];
  return rows.map((r) => r.name);
}

export function getNextChannelNumber(db: Database.Database): number {
  const result = db.prepare('SELECT MAX(number) as max_num FROM channels').get() as { max_num: number | null };
  return (result.max_num ?? 0) + 1;
}

export function createChannel(
  db: Database.Database,
  data: { 
    name: string; 
    type: 'auto' | 'custom' | 'preset'; 
    genre?: string; 
    preset_id?: string;
    filter?: ChannelFilter;
    item_ids: string[]; 
    ai_prompt?: string 
  }
): ChannelParsed {
  const number = getNextChannelNumber(db);
  const result = db.prepare(
    `INSERT INTO channels (number, name, type, genre, preset_id, filter, item_ids, ai_prompt, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    number, 
    data.name, 
    data.type, 
    data.genre ?? null, 
    data.preset_id ?? null,
    data.filter ? JSON.stringify(data.filter) : null,
    JSON.stringify(data.item_ids), 
    data.ai_prompt ?? null, 
    number
  );

  return getChannelById(db, result.lastInsertRowid as number)!;
}

export function updateChannel(
  db: Database.Database,
  id: number,
  data: Partial<Pick<ChannelParsed, 'name' | 'item_ids' | 'sort_order' | 'number' | 'preset_id' | 'filter' | 'type'>>
): ChannelParsed | undefined {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (data.name !== undefined) { fields.push('name = ?'); values.push(data.name); }
  if (data.item_ids !== undefined) { fields.push('item_ids = ?'); values.push(JSON.stringify(data.item_ids)); }
  if (data.preset_id !== undefined) { fields.push('preset_id = ?'); values.push(data.preset_id); }
  if (data.type !== undefined) { fields.push('type = ?'); values.push(data.type); }
  if (data.filter !== undefined) { fields.push('filter = ?'); values.push(data.filter && JSON.stringify(data.filter)); }
  if (data.sort_order !== undefined) { fields.push('sort_order = ?'); values.push(data.sort_order); }
  if (data.number !== undefined) { fields.push('number = ?'); values.push(data.number); }

  if (fields.length === 0) return getChannelById(db, id);

  values.push(id);
  db.prepare(`UPDATE channels SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return getChannelById(db, id);
}

export function deleteChannel(db: Database.Database, id: number): boolean {
  const result = db.prepare('DELETE FROM channels WHERE id = ?').run(id);
  return result.changes > 0;
}

export function deletePresetChannels(db: Database.Database): void {
  db.prepare("DELETE FROM channels WHERE type = 'preset'").run();
}

// ─── Channel Schedule Metadata ────────────────────────────

export interface ChannelScheduleMeta {
  channel_id: number;
  schedule_generated_at: string | null;
  schedule_updated_at: string | null;
  block_count: number;
}

/**
 * Get schedule metadata for all channels: earliest and latest created_at
 * from schedule_blocks. "generated_at" = earliest block created_at (first generation),
 * "updated_at" = latest block created_at (most recent regeneration).
 */
export function getScheduleMetaForAllChannels(db: Database.Database): Map<number, ChannelScheduleMeta> {
  const rows = db.prepare(
    `SELECT
       channel_id,
       MIN(created_at) as schedule_generated_at,
       MAX(created_at) as schedule_updated_at,
       COUNT(*) as block_count
     FROM schedule_blocks
     GROUP BY channel_id`
  ).all() as ChannelScheduleMeta[];

  const map = new Map<number, ChannelScheduleMeta>();
  for (const row of rows) {
    map.set(row.channel_id, row);
  }
  return map;
}

// ─── Schedule Blocks ──────────────────────────────────────

function parseScheduleBlock(block: ScheduleBlock): ScheduleBlockParsed {
  return { ...block, programs: JSON.parse(block.programs) };
}

export function getScheduleBlock(
  db: Database.Database,
  channelId: number,
  blockStart: string
): ScheduleBlockParsed | undefined {
  const row = db.prepare(
    'SELECT * FROM schedule_blocks WHERE channel_id = ? AND block_start = ?'
  ).get(channelId, blockStart) as ScheduleBlock | undefined;
  return row ? parseScheduleBlock(row) : undefined;
}

export function getCurrentAndNextBlocks(
  db: Database.Database,
  channelId: number,
  now: string
): ScheduleBlockParsed[] {
  const rows = db.prepare(
    `SELECT * FROM schedule_blocks
     WHERE channel_id = ? AND block_end > ?
     ORDER BY block_start
     LIMIT 2`
  ).all(channelId, now) as ScheduleBlock[];
  return rows.map(parseScheduleBlock);
}

/** Every block of a channel that has not finished airing. */
export function getUnfinishedBlocks(db: Database.Database, channelId: number, now: string): ScheduleBlockParsed[] {
  const rows = db.prepare(
    'SELECT * FROM schedule_blocks WHERE channel_id = ? AND block_end > ? ORDER BY block_start'
  ).all(channelId, now) as ScheduleBlock[];
  return rows.map(parseScheduleBlock);
}

export function getAllCurrentBlocks(db: Database.Database, now: string): ScheduleBlockParsed[] {
  const rows = db.prepare(
    `SELECT * FROM schedule_blocks
     WHERE block_start <= ? AND block_end > ?
     ORDER BY channel_id`
  ).all(now, now) as ScheduleBlock[];
  return rows.map(parseScheduleBlock);
}

export function upsertScheduleBlock(
  db: Database.Database,
  channelId: number,
  blockStart: string,
  blockEnd: string,
  programs: unknown[],
  seed: string
): ScheduleBlockParsed {
  db.prepare(
    `INSERT INTO schedule_blocks (channel_id, block_start, block_end, programs, seed)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(channel_id, block_start) DO UPDATE SET
       block_end = excluded.block_end,
       programs = excluded.programs,
       seed = excluded.seed,
       created_at = datetime('now')`
  ).run(channelId, blockStart, blockEnd, JSON.stringify(programs), seed);

  return getScheduleBlock(db, channelId, blockStart)!;
}

export function deleteScheduleBlock(db: Database.Database, id: number): void {
  db.prepare('DELETE FROM schedule_blocks WHERE id = ?').run(id);
}

/** Point channels and saved schedules at new item IDs after the media server reissued them. */
export function remapItemIds(db: Database.Database, remap: Map<string, string>): void {
  const renamed = (id: string) => remap.get(id) ?? id;
  const renamedUrl = (url: string | null | undefined) =>
    url && url.replace(/^(\/api\/images\/)([^/]+)/, (_, prefix: string, id: string) => prefix + renamed(id));

  db.transaction(() => {
    for (const channel of getAllChannels(db)) {
      if (channel.item_ids.some(id => remap.has(id))) {
        updateChannel(db, channel.id, { item_ids: channel.item_ids.map(renamed) });
      }
    }
    const save = db.prepare('UPDATE schedule_blocks SET programs = ? WHERE id = ?');
    // One block at a time: a month of schedules is too much to hold in memory at once
    const blockIds = db.prepare('SELECT id FROM schedule_blocks').pluck().all() as number[];
    const load = db.prepare('SELECT programs FROM schedule_blocks WHERE id = ?').pluck();
    for (const id of blockIds) {
      const programs = JSON.parse(load.get(id) as string) as ScheduleProgram[];
      if (!programs.some(p => remap.has(p.media_item_id))) continue;
      save.run(JSON.stringify(programs.map(p => ({
        ...p,
        media_item_id: renamed(p.media_item_id),
        backdrop_url: renamedUrl(p.backdrop_url),
        guide_url: renamedUrl(p.guide_url),
        thumbnail_url: renamedUrl(p.thumbnail_url),
        banner_url: renamedUrl(p.banner_url),
      }))), id);
    }
  })();
}

export function deleteScheduleBlocksForChannel(db: Database.Database, channelId: number): void {
  db.prepare('DELETE FROM schedule_blocks WHERE channel_id = ?').run(channelId);
}

export function cleanOldScheduleBlocks(db: Database.Database, before: string): void {
  db.prepare('DELETE FROM schedule_blocks WHERE block_end < ?').run(before);
}

/**
 * Get all schedule blocks that overlap with a time range (for conflict detection)
 */
export function getAllScheduleBlocksInRange(
  db: Database.Database,
  rangeStart: string,
  rangeEnd: string
): ScheduleBlockParsed[] {
  const rows = db.prepare(
    `SELECT * FROM schedule_blocks 
     WHERE block_start < ? AND block_end > ?
     ORDER BY channel_id, block_start`
  ).all(rangeEnd, rangeStart) as ScheduleBlock[];
  return rows.map(parseScheduleBlock);
}

/** What was watched since a time, on any profile. */
export function getWatchedItems(
  db: Database.Database, since: string
): Pick<WatchSession, 'item_id' | 'started_at' | 'duration_seconds'>[] {
  return db.prepare(
    `SELECT item_id, started_at, duration_seconds FROM watch_sessions
     WHERE item_id IS NOT NULL AND datetime(started_at) >= datetime(?)`
  ).all(since) as Pick<WatchSession, 'item_id' | 'started_at' | 'duration_seconds'>[];
}

/** Programs a channel aired between two times, oldest first. */
export function getAiredPrograms(db: Database.Database, channelId: number, from: string, to: string): ScheduleProgram[] {
  const blocks = db.prepare(
    'SELECT programs FROM schedule_blocks WHERE channel_id = ? AND block_start < ? AND block_end > ? ORDER BY block_start'
  ).pluck().all(channelId, to, from) as string[];
  // Trailers and interstitials point at items without airing them
  return blocks.flatMap(b => JSON.parse(b) as ScheduleProgram[])
    .filter(p => p.type === 'program' && p.start_time < to && p.end_time > from);
}

// ─── Settings ─────────────────────────────────────────────

export function getSetting(db: Database.Database, key: string): unknown {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? JSON.parse(row.value) : undefined;
}

export function setSetting(db: Database.Database, key: string, value: unknown): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
}

export function getAllSettings(db: Database.Database): Record<string, unknown> {
  const rows = db.prepare('SELECT * FROM settings').all() as { key: string; value: string }[];
  const result: Record<string, unknown> = {};
  for (const row of rows) {
    result[row.key] = JSON.parse(row.value);
  }
  return result;
}

// ─── Library Cache ────────────────────────────────────────

export function getCachedLibrary(db: Database.Database, serverId: number): unknown[] {
  const rows = db.prepare('SELECT data FROM library_cache WHERE server_id = ?').all(serverId) as { data: string }[];
  return rows.map(r => JSON.parse(r.data));
}

export function countCachedLibrary(db: Database.Database, serverId: number): number {
  return db.prepare('SELECT COUNT(*) FROM library_cache WHERE server_id = ?').pluck().get(serverId) as number;
}

export function upsertLibraryItem(db: Database.Database, id: string, serverId: number, data: unknown): void {
  db.prepare(
    `INSERT INTO library_cache (id, server_id, data, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       data = excluded.data,
       updated_at = excluded.updated_at`
  ).run(id, serverId, JSON.stringify(data));
}

export function clearLibraryCache(db: Database.Database, serverId: number): void {
  db.prepare('DELETE FROM library_cache WHERE server_id = ?').run(serverId);
}

// ─── Metrics: Watch Sessions ──────────────────────────────

export interface WatchSession {
  id: number;
  client_id: string;
  profile_id: number | null;
  channel_id: number | null;
  channel_name: string | null;
  item_id: string | null;
  title: string | null;
  series_name: string | null;
  content_type: string | null;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number;
  user_agent: string | null;
}

export function createWatchSession(
  db: Database.Database,
  data: {
    client_id: string;
    profile_id?: number;
    channel_id?: number;
    channel_name?: string;
    item_id?: string;
    title?: string;
    series_name?: string;
    content_type?: string;
    user_agent?: string;
  }
): WatchSession {
  const result = db.prepare(
    `INSERT INTO watch_sessions (client_id, profile_id, channel_id, channel_name, item_id, title, series_name, content_type, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    data.client_id,
    data.profile_id ?? null,
    data.channel_id ?? null,
    data.channel_name ?? null,
    data.item_id ?? null,
    data.title ?? null,
    data.series_name ?? null,
    data.content_type ?? null,
    data.user_agent ?? null
  );
  return db.prepare('SELECT * FROM watch_sessions WHERE id = ?').get(result.lastInsertRowid) as WatchSession;
}

export function endWatchSession(db: Database.Database, sessionId: number): void {
  db.prepare(
    `UPDATE watch_sessions
     SET ended_at = datetime('now'),
         duration_seconds = ROUND((julianday(datetime('now')) - julianday(started_at)) * 86400, 1)
     WHERE id = ? AND ended_at IS NULL`
  ).run(sessionId);
}

export function getActiveSessionForClient(
  db: Database.Database,
  clientId: string
): WatchSession | undefined {
  return db.prepare(
    'SELECT * FROM watch_sessions WHERE client_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1'
  ).get(clientId) as WatchSession | undefined;
}

export interface WatchEvent {
  id: number;
  client_id: string;
  event_type: string;
  channel_id: number | null;
  channel_name: string | null;
  item_id: string | null;
  title: string | null;
  metadata: string | null;
  created_at: string;
}

export function insertWatchEvent(
  db: Database.Database,
  data: {
    client_id: string;
    event_type: string;
    channel_id?: number;
    channel_name?: string;
    item_id?: string;
    title?: string;
    metadata?: Record<string, unknown>;
  }
): void {
  db.prepare(
    `INSERT INTO watch_events (client_id, event_type, channel_id, channel_name, item_id, title, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    data.client_id,
    data.event_type,
    data.channel_id ?? null,
    data.channel_name ?? null,
    data.item_id ?? null,
    data.title ?? null,
    data.metadata ? JSON.stringify(data.metadata) : null
  );
}

export function upsertClient(
  db: Database.Database,
  clientId: string,
  options?: {
    userAgent?: string;
    displayName?: string;
    platform?: string;
  }
): void {
  const userAgent = options?.userAgent ?? null;
  const displayName = options?.displayName ?? null;
  const platform = options?.platform ?? null;
  db.prepare(
    `INSERT INTO client_registry (client_id, display_name, platform, user_agent, first_seen, last_seen)
     VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
     ON CONFLICT(client_id) DO UPDATE SET
       last_seen = datetime('now'),
       user_agent = COALESCE(excluded.user_agent, client_registry.user_agent),
       display_name = COALESCE(excluded.display_name, client_registry.display_name),
       platform = COALESCE(excluded.platform, client_registry.platform)`
  ).run(clientId, displayName, platform, userAgent);
}

// ─── Metrics: Aggregated Reads ────────────────────────────

export interface MetricsSummary {
  total_watch_seconds: number;
  total_sessions: number;
  active_clients: number;
}

export function getMetricsSummary(db: Database.Database, since: string): MetricsSummary {
  const watch = db.prepare(`
    SELECT
      COALESCE(SUM(duration_seconds), 0) as total_watch_seconds,
      COUNT(*) as total_sessions
    FROM watch_sessions
    WHERE started_at >= ?
  `).get(since) as { total_watch_seconds: number; total_sessions: number };

  const clients = db.prepare(`
    SELECT COUNT(*) as active_clients
    FROM client_registry
    WHERE last_seen >= ?
  `).get(since) as { active_clients: number };

  return {
    total_watch_seconds: watch.total_watch_seconds,
    total_sessions: watch.total_sessions,
    active_clients: clients.active_clients,
  };
}

export interface TopChannel {
  channel_id: number;
  channel_name: string;
  total_seconds: number;
  session_count: number;
}

export function getTopChannels(db: Database.Database, since: string, limit: number = 10): TopChannel[] {
  return db.prepare(`
    SELECT
      channel_id,
      channel_name,
      COALESCE(SUM(duration_seconds), 0) as total_seconds,
      COUNT(*) as session_count
    FROM watch_sessions
    WHERE started_at >= ? AND channel_id IS NOT NULL
    GROUP BY channel_id
    ORDER BY total_seconds DESC
    LIMIT ?
  `).all(since, limit) as TopChannel[];
}

export interface TopShow {
  item_id: string;
  title: string;
  content_type: string | null;
  total_seconds: number;
  session_count: number;
}

export function getTopShows(db: Database.Database, since: string, limit: number = 10): TopShow[] {
  return db.prepare(`
    SELECT
      item_id,
      title,
      content_type,
      COALESCE(SUM(duration_seconds), 0) as total_seconds,
      COUNT(*) as session_count
    FROM watch_sessions
    WHERE started_at >= ? AND item_id IS NOT NULL
    GROUP BY item_id
    ORDER BY total_seconds DESC
    LIMIT ?
  `).all(since, limit) as TopShow[];
}

export interface TopSeries {
  series_name: string;
  total_seconds: number;
  session_count: number;
  episode_count: number;
}

export function getTopSeries(db: Database.Database, since: string, limit: number = 10): TopSeries[] {
  return db.prepare(`
    SELECT
      series_name,
      COALESCE(SUM(duration_seconds), 0) as total_seconds,
      COUNT(*) as session_count,
      COUNT(DISTINCT item_id) as episode_count
    FROM watch_sessions
    WHERE started_at >= ? AND series_name IS NOT NULL AND series_name != ''
    GROUP BY series_name
    ORDER BY total_seconds DESC
    LIMIT ?
  `).all(since, limit) as TopSeries[];
}

export interface TopClient {
  client_id: string;
  display_name: string | null;
  platform: string | null;
  user_agent: string | null;
  first_seen: string | null;
  last_seen: string | null;
  total_seconds: number;
  session_count: number;
  switch_count: number;
}

export function getTopClients(db: Database.Database, since: string, limit: number = 50): TopClient[] {
  return db.prepare(`
    SELECT
      cr.client_id,
      cr.display_name,
      cr.platform,
      cr.user_agent,
      cr.first_seen,
      cr.last_seen,
      COALESCE(usage.total_seconds, 0) as total_seconds,
      COALESCE(usage.session_count, 0) as session_count,
      COALESCE(switches.switch_count, 0) as switch_count
    FROM client_registry cr
    LEFT JOIN (
      SELECT
        client_id,
        COALESCE(SUM(duration_seconds), 0) as total_seconds,
        COUNT(*) as session_count
      FROM watch_sessions
      WHERE started_at >= ?
      GROUP BY client_id
    ) usage ON cr.client_id = usage.client_id
    LEFT JOIN (
      SELECT client_id, COUNT(*) as switch_count
      FROM watch_events
      WHERE event_type = 'channel_switch' AND created_at >= ?
      GROUP BY client_id
    ) switches ON cr.client_id = switches.client_id
    WHERE cr.last_seen >= ?
    ORDER BY total_seconds DESC, cr.last_seen DESC
    LIMIT ?
  `).all(since, since, since, limit) as TopClient[];
}

export interface HourlyActivity {
  hour: number;
  total_seconds: number;
  session_count: number;
}

export function getHourlyActivity(db: Database.Database, since: string): HourlyActivity[] {
  return db.prepare(`
    SELECT
      CAST(strftime('%H', started_at) AS INTEGER) as hour,
      COALESCE(SUM(duration_seconds), 0) as total_seconds,
      COUNT(*) as session_count
    FROM watch_sessions
    WHERE started_at >= ?
    GROUP BY hour
    ORDER BY hour
  `).all(since) as HourlyActivity[];
}

export interface RecentWatchSession extends WatchSession {
  client_display_name: string | null;
  client_platform: string | null;
}

export function getRecentSessions(db: Database.Database, limit: number = 20): RecentWatchSession[] {
  return db.prepare(`
    SELECT
      ws.*,
      cr.display_name as client_display_name,
      cr.platform as client_platform
    FROM watch_sessions ws
    LEFT JOIN client_registry cr ON ws.client_id = cr.client_id
    ORDER BY ws.started_at DESC
    LIMIT ?
  `).all(limit) as RecentWatchSession[];
}

export function clearMetricsData(db: Database.Database): void {
  const txn = db.transaction(() => {
    db.prepare('DELETE FROM watch_sessions').run();
    db.prepare('DELETE FROM watch_events').run();
    db.prepare('DELETE FROM client_registry').run();
  });
  txn();
}

// ─── Factory Reset ─────────────────────────────────────────

export function factoryReset(db: Database.Database): void {
  const txn = db.transaction(() => {
    db.prepare('DELETE FROM schedule_blocks').run();
    db.prepare('DELETE FROM channels').run();
    db.prepare('DELETE FROM library_cache').run();
    db.prepare('DELETE FROM servers').run();
    db.prepare('DELETE FROM settings').run();
    db.prepare('DELETE FROM watch_sessions').run();
    db.prepare('DELETE FROM watch_events').run();
    db.prepare('DELETE FROM client_registry').run();
    db.prepare('DELETE FROM iconic_scenes').run();
    db.prepare('DELETE FROM program_facts').run();
    db.prepare('DELETE FROM hidden_gems').run();

    // Re-insert default settings
    const insertSetting = db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?)'
    );
    insertSetting.run('genre_filter', JSON.stringify({ mode: 'allow', genres: [] }));
    insertSetting.run('content_types', JSON.stringify({ movies: true, tv_shows: true }));
    insertSetting.run('schedule_block_hours', JSON.stringify(8));
    insertSetting.run('schedule_auto_update_enabled', JSON.stringify(true));
    insertSetting.run('schedule_auto_update_hours', JSON.stringify(4));
    insertSetting.run('share_playback_progress', JSON.stringify(false));
    insertSetting.run('metrics_enabled', JSON.stringify(true));
  });
  txn();

  // Profiles deliberately survive a factory reset — they are user identities,
  // not configuration. This is a safety net for the invariant that a Default
  // profile always exists: a no-op today, but it keeps the guarantee intact if
  // profiles are ever added to the delete list above.
  ensureDefaultProfile(db);
}

// ─── Iconic Scenes ───────────────────────────────────────

export function getIconicScenes(db: Database.Database, mediaItemId: string): IconicScene[] | null {
  const row = db.prepare('SELECT scenes FROM iconic_scenes WHERE media_item_id = ?').get(mediaItemId) as { scenes: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.scenes) as IconicScene[];
  } catch {
    return null;
  }
}

export function upsertIconicScenes(db: Database.Database, mediaItemId: string, scenes: IconicScene[]): void {
  db.prepare(
    'INSERT OR REPLACE INTO iconic_scenes (media_item_id, scenes, created_at) VALUES (?, ?, datetime(\'now\'))'
  ).run(mediaItemId, JSON.stringify(scenes));
}

export function clearAllIconicScenes(db: Database.Database): void {
  db.prepare('DELETE FROM iconic_scenes').run();
}

export function getIconicScenesLastRefreshed(db: Database.Database): string | null {
  const row = db.prepare('SELECT MAX(created_at) as last_refreshed FROM iconic_scenes').get() as { last_refreshed: string | null } | undefined;
  return row?.last_refreshed ?? null;
}

export function getIconicScenesForItems(db: Database.Database, mediaItemIds: string[]): Map<string, IconicScene[]> {
  const result = new Map<string, IconicScene[]>();
  if (mediaItemIds.length === 0) return result;

  // Batch fetch in chunks to avoid SQLite variable limit
  const CHUNK_SIZE = 500;
  for (let i = 0; i < mediaItemIds.length; i += CHUNK_SIZE) {
    const chunk = mediaItemIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT media_item_id, scenes FROM iconic_scenes WHERE media_item_id IN (${placeholders})`
    ).all(...chunk) as { media_item_id: string; scenes: string }[];
    for (const row of rows) {
      try {
        result.set(row.media_item_id, JSON.parse(row.scenes) as IconicScene[]);
      } catch {
        // skip malformed
      }
    }
  }
  return result;
}

// ─── Program Facts Cache ──────────────────────────────

export function getProgramFacts(db: Database.Database, factKey: string): string[] | null {
  const row = db.prepare('SELECT facts FROM program_facts WHERE fact_key = ?').get(factKey) as { facts: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.facts) as string[];
  } catch {
    return null;
  }
}

export function upsertProgramFacts(db: Database.Database, factKey: string, facts: string[]): void {
  db.prepare(
    'INSERT OR REPLACE INTO program_facts (fact_key, facts, created_at) VALUES (?, ?, datetime(\'now\'))'
  ).run(factKey, JSON.stringify(facts));
}

export function getProgramFactsForKeys(db: Database.Database, keys: string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (keys.length === 0) return result;

  const CHUNK_SIZE = 500;
  for (let i = 0; i < keys.length; i += CHUNK_SIZE) {
    const chunk = keys.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT fact_key, facts FROM program_facts WHERE fact_key IN (${placeholders})`
    ).all(...chunk) as { fact_key: string; facts: string }[];
    for (const row of rows) {
      try {
        result.set(row.fact_key, JSON.parse(row.facts) as string[]);
      } catch {
        // skip malformed
      }
    }
  }
  return result;
}

// ─── Catch-Up Summaries Cache ────────────────────────

export function getCatchUpSummary(db: Database.Database, mediaItemId: string, timeBucket: number): string | null {
  const row = db.prepare(
    'SELECT summary FROM catch_up_summaries WHERE media_item_id = ? AND time_bucket = ?'
  ).get(mediaItemId, timeBucket) as { summary: string } | undefined;
  return row?.summary ?? null;
}

export function setCatchUpSummary(db: Database.Database, mediaItemId: string, timeBucket: number, summary: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO catch_up_summaries (media_item_id, time_bucket, summary, created_at) VALUES (?, ?, ?, datetime(\'now\'))'
  ).run(mediaItemId, timeBucket, summary);
}

// ─── Hidden Gems ────────────────────────────────────────

export function getAllHiddenGems(db: Database.Database): HiddenGem[] {
  return db.prepare(
    'SELECT media_item_id, title, content_type, reason, score FROM hidden_gems ORDER BY score DESC'
  ).all() as HiddenGem[];
}

export function getHiddenGemIds(db: Database.Database): Set<string> {
  const rows = db.prepare('SELECT media_item_id FROM hidden_gems').all() as { media_item_id: string }[];
  return new Set(rows.map(r => r.media_item_id));
}

export function upsertHiddenGem(
  db: Database.Database,
  mediaItemId: string,
  title: string,
  contentType: string | null,
  reason: string,
  score: number,
): void {
  db.prepare(
    'INSERT OR REPLACE INTO hidden_gems (media_item_id, title, content_type, reason, score, created_at) VALUES (?, ?, ?, ?, ?, datetime(\'now\'))'
  ).run(mediaItemId, title, contentType, reason, score);
}

export function clearAllHiddenGems(db: Database.Database): void {
  db.prepare('DELETE FROM hidden_gems').run();
}

export function getHiddenGemsLastRefreshed(db: Database.Database): string | null {
  const row = db.prepare('SELECT MAX(created_at) as last_refreshed FROM hidden_gems').get() as { last_refreshed: string | null } | undefined;
  return row?.last_refreshed ?? null;
}

// ─── Profiles ─────────────────────────────────────────────

const DEFAULT_AVATAR_COLOR = '#7c5cff';

function parseProfile(row: Profile): ProfileParsed {
  let prefs: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.prefs);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      prefs = parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed blob: fall back to empty preferences rather than throwing.
  }
  return { ...row, is_kids: row.is_kids === 1, prefs };
}

export function getAllProfiles(db: Database.Database): ProfileParsed[] {
  const rows = db
    .prepare('SELECT * FROM profiles ORDER BY sort_order ASC, id ASC')
    .all() as Profile[];
  return rows.map(parseProfile);
}

export function getProfile(db: Database.Database, id: number): ProfileParsed | undefined {
  const row = db.prepare('SELECT * FROM profiles WHERE id = ?').get(id) as Profile | undefined;
  return row ? parseProfile(row) : undefined;
}

export function countProfiles(db: Database.Database): number {
  const row = db.prepare('SELECT COUNT(*) as count FROM profiles').get() as { count: number };
  return row.count;
}

export function createProfile(
  db: Database.Database,
  data: {
    name: string;
    avatar_glyph?: string;
    avatar_color?: string;
    is_kids?: boolean;
    max_rating?: string | null;
  }
): ProfileParsed {
  const maxRow = db
    .prepare('SELECT COALESCE(MAX(sort_order), -1) as max_order FROM profiles')
    .get() as { max_order: number };

  const result = db
    .prepare(
      `INSERT INTO profiles (name, avatar_glyph, avatar_color, is_kids, max_rating, prefs, sort_order)
       VALUES (?, ?, ?, ?, ?, '{}', ?)`
    )
    .run(
      data.name,
      data.avatar_glyph ?? '',
      data.avatar_color ?? DEFAULT_AVATAR_COLOR,
      data.is_kids ? 1 : 0,
      data.max_rating ?? null,
      maxRow.max_order + 1
    );

  const created = getProfile(db, Number(result.lastInsertRowid));
  if (!created) throw new Error('Failed to create profile');
  return created;
}

export function updateProfile(
  db: Database.Database,
  id: number,
  data: {
    name?: string;
    avatar_glyph?: string;
    avatar_color?: string;
    is_kids?: boolean;
    max_rating?: string | null;
  }
): ProfileParsed | undefined {
  const existing = getProfile(db, id);
  if (!existing) return undefined;

  db.prepare(
    `UPDATE profiles
     SET name = ?, avatar_glyph = ?, avatar_color = ?, is_kids = ?, max_rating = ?
     WHERE id = ?`
  ).run(
    data.name ?? existing.name,
    data.avatar_glyph ?? existing.avatar_glyph,
    data.avatar_color ?? existing.avatar_color,
    (data.is_kids ?? existing.is_kids) ? 1 : 0,
    data.max_rating === undefined ? existing.max_rating : data.max_rating,
    id
  );

  return getProfile(db, id);
}

export function deleteProfile(db: Database.Database, id: number): boolean {
  const result = db.prepare('DELETE FROM profiles WHERE id = ?').run(id);
  return result.changes > 0;
}

/** Seed a single "Default" profile when none exist. Safe to call on every boot. */
export function ensureDefaultProfile(db: Database.Database): void {
  if (countProfiles(db) > 0) return;
  createProfile(db, { name: 'Default' });
}

export function getProfilePrefs(
  db: Database.Database,
  id: number
): Record<string, unknown> | undefined {
  return getProfile(db, id)?.prefs;
}

/** Merge-patch a profile's prefs blob: supplied keys overwrite, omitted keys survive. */
export function patchProfilePrefs(
  db: Database.Database,
  id: number,
  patch: Record<string, unknown>
): Record<string, unknown> | undefined {
  const existing = getProfilePrefs(db, id);
  if (existing === undefined) return undefined;

  const merged = { ...existing, ...patch };
  db.prepare('UPDATE profiles SET prefs = ? WHERE id = ?').run(JSON.stringify(merged), id);
  return merged;
}

// ─── Profile channel lineup overrides ────────────────────────

export interface LineupOverride {
  channel_id: number;
  hidden: boolean;
  sort_order: number | null;
}

interface LineupRow {
  channel_id: number;
  hidden: number;
  sort_order: number | null;
}

export function getProfileLineup(db: Database.Database, profileId: number): LineupOverride[] {
  const rows = db
    .prepare(
      `SELECT channel_id, hidden, sort_order
       FROM profile_channels
       WHERE profile_id = ?
       ORDER BY sort_order IS NULL, sort_order ASC, channel_id ASC`
    )
    .all(profileId) as LineupRow[];

  return rows.map(r => ({
    channel_id: r.channel_id,
    hidden: r.hidden === 1,
    sort_order: r.sort_order,
  }));
}

/** Replace every lineup override for a profile in a single transaction. */
export function setProfileLineup(
  db: Database.Database,
  profileId: number,
  entries: LineupOverride[]
): LineupOverride[] {
  const clear = db.prepare('DELETE FROM profile_channels WHERE profile_id = ?');
  const insert = db.prepare(
    `INSERT INTO profile_channels (profile_id, channel_id, hidden, sort_order)
     VALUES (?, ?, ?, ?)`
  );

  db.transaction(() => {
    clear.run(profileId);
    for (const entry of entries) {
      insert.run(profileId, entry.channel_id, entry.hidden ? 1 : 0, entry.sort_order);
    }
  })();

  return getProfileLineup(db, profileId);
}

/**
 * Apply a profile's overrides to the global channel list: drop hidden channels,
 * then order overridden channels first by their override sort_order, with the
 * remainder following in their global order.
 */
export function applyLineup<T extends { id: number; sort_order: number }>(
  channels: T[],
  overrides: LineupOverride[]
): T[] {
  if (overrides.length === 0) return channels;

  const byChannel = new Map(overrides.map(o => [o.channel_id, o]));
  const visible = channels.filter(c => !byChannel.get(c.id)?.hidden);

  return [...visible].sort((a, b) => {
    const aOrder = byChannel.get(a.id)?.sort_order;
    const bOrder = byChannel.get(b.id)?.sort_order;
    if (aOrder != null && bOrder != null) return aOrder - bOrder;
    if (aOrder != null) return -1;
    if (bOrder != null) return 1;
    return a.sort_order - b.sort_order;
  });
}
