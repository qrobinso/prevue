import type { Channel, ScheduleBlock, PlaybackInfo, Settings, Profile, LineupOverride } from '../types';
import { getActiveProfileId } from './activeProfile';

const API_BASE = '/api';
const REQUEST_TIMEOUT_MS = 20000; // 20s - default timeout
const LONG_REQUEST_TIMEOUT_MS = 120000; // 120s - for long operations like channel generation

// ─── Request deduplication ───────────────────────────
// Concurrent GET requests to the same URL share a single in-flight promise.
const inflightGets = new Map<string, Promise<unknown>>();

// ─── API Key auth ─────────────────────────────────────

let apiKey: string | null = sessionStorage.getItem('prevue_api_key');
let onAuthRequired: (() => void) | null = null;

export function setApiKey(key: string): void {
  apiKey = key;
  sessionStorage.setItem('prevue_api_key', key);
}

export function getStoredApiKey(): string | null {
  return apiKey;
}

export function clearApiKey(): void {
  apiKey = null;
  sessionStorage.removeItem('prevue_api_key');
}

/** Register a callback invoked when the server returns 401. */
export function onUnauthorized(handler: () => void): void {
  onAuthRequired = handler;
}

/** Check whether the server requires API key auth. */
export async function getAuthStatus(): Promise<{ required: boolean }> {
  const res = await fetch(`${API_BASE}/auth/status`);
  return res.json();
}

// ─── Generic request helper ───────────────────────────

/** Map raw server errors to safe user-facing messages. */
function safeErrorMessage(raw: string): string {
  // Let well-known messages through
  const passthrough = [
    'Request timed out',
    'Channel not found',
    'Server not found',
    'Setting not found',
    'No program currently airing',
    'Unauthorized',
  ];
  if (passthrough.some(p => raw.includes(p))) return raw;
  // Generic fallback for unexpected server details
  if (raw.length > 200 || /stack|at\s+\w|SQLITE|ECONNREFUSED/i.test(raw)) {
    return 'Something went wrong. Please try again.';
  }
  return raw;
}

/** Maximum retries for rate-limited (429) responses. */
const MAX_RETRIES = 3;

async function requestOnce<T>(url: string, options?: RequestInit, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(options?.headers as Record<string, string>),
    };
    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }
    const profileId = getActiveProfileId();
    if (profileId !== null) {
      headers['X-Profile-Id'] = String(profileId);
    }

    const response = await fetch(`${API_BASE}${url}`, {
      ...options,
      headers,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (response.status === 401) {
      onAuthRequired?.();
      throw new Error('Unauthorized');
    }

    // Surface 429 so the retry wrapper can handle it
    if (response.status === 429) {
      const retryAfter = response.headers.get('Retry-After');
      const err = new Error('Too many requests, please try again later.');
      (err as Error & { retryAfterMs?: number }).retryAfterMs =
        retryAfter ? parseInt(retryAfter, 10) * 1000 : undefined;
      (err as Error & { status?: number }).status = 429;
      throw err;
    }

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(safeErrorMessage(error.error || response.statusText));
    }

    return response.json();
  } catch (err) {
    clearTimeout(timeoutId);
    if (err instanceof Error) {
      if (err.name === 'AbortError') {
        throw new Error('Request timed out. The operation may still be processing. Try refreshing.');
      }
      throw err;
    }
    throw err;
  }
}

async function request<T>(url: string, options?: RequestInit, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<T> {
  const method = (options?.method ?? 'GET').toUpperCase();
  // Include the active profile id in the dedup key so an in-flight GET made
  // under one profile is never cross-served to a request made after switching
  // to a different profile (the request carries X-Profile-Id per-call, but the
  // shared promise would otherwise resolve with the first profile's data).
  const dedupKey = `${getActiveProfileId() ?? 'none'}::${url}`;

  // Deduplicate concurrent GET requests to the same URL (scoped per profile)
  if (method === 'GET') {
    const existing = inflightGets.get(dedupKey);
    if (existing) return existing as Promise<T>;
  }

  const execute = async (): Promise<T> => {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await requestOnce<T>(url, options, timeoutMs);
      } catch (err) {
        lastError = err as Error;
        const status = (err as Error & { status?: number }).status;
        if (status !== 429 || attempt === MAX_RETRIES) throw err;
        // Exponential backoff: 1s, 2s, 4s (or Retry-After header)
        const retryMs = (err as Error & { retryAfterMs?: number }).retryAfterMs
          ?? (1000 * Math.pow(2, attempt));
        await new Promise(r => setTimeout(r, retryMs));
      }
    }
    throw lastError!;
  };

  if (method === 'GET') {
    const promise = execute().finally(() => inflightGets.delete(dedupKey));
    inflightGets.set(dedupKey, promise);
    return promise;
  }

  return execute();
}

// ─── Channels ─────────────────────────────────────────

export type ChannelWithProgram = Channel & {
  current_program: import('../types').ScheduleProgram | null;
  next_program: import('../types').ScheduleProgram | null;
  schedule_generated_at: string | null;
  schedule_updated_at: string | null;
};

export async function getChannels(): Promise<ChannelWithProgram[]> {
  return request('/channels');
}

export async function getRecommendedChannel(clientId: string): Promise<{ channel_number: number | null }> {
  const hour = new Date().getHours();
  return request(`/channels/recommend?client_id=${encodeURIComponent(clientId)}&hour=${hour}`);
}

export async function createChannel(name: string, item_ids: string[]): Promise<Channel> {
  return request('/channels', {
    method: 'POST',
    body: JSON.stringify({ name, item_ids }),
  });
}

export async function createAIChannel(prompt: string): Promise<{ channel: Channel; ai_description: string }> {
  return request('/channels/ai', {
    method: 'POST',
    body: JSON.stringify({ prompt }),
  });
}

export async function refreshAIChannel(id: number): Promise<{ channel: Channel; ai_description: string }> {
  return request(`/channels/${id}/ai-refresh`, { method: 'PUT' });
}

export async function updateChannel(id: number, data: Partial<Channel>): Promise<Channel> {
  return request(`/channels/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function deleteChannel(id: number): Promise<void> {
  return request(`/channels/${id}`, { method: 'DELETE' });
}

export async function getAIStatus(): Promise<{ available: boolean }> {
  return request('/channels/ai/status');
}

export interface AIConfig {
  provider: 'openrouter' | 'claude';
  hasKey: boolean;
  hasUserKey: boolean;
  hasEnvKey: boolean;
  model: string;
  defaultModel: string;
  available: boolean;
}

export async function getAIConfig(): Promise<AIConfig> {
  return request('/channels/ai/config');
}

export async function updateAIConfig(config: { provider?: AIConfig['provider']; apiKey?: string; model?: string }): Promise<AIConfig> {
  return request('/channels/ai/config', {
    method: 'PUT',
    body: JSON.stringify(config),
  });
}

export async function getAISuggestions(): Promise<{ suggestions: string[] }> {
  return request('/channels/ai/suggestions');
}

export async function regenerateChannels(opts: { force_sync?: boolean } = {}): Promise<{ channels_created: number }> {
  return request('/channels/regenerate', {
    method: 'POST',
    body: JSON.stringify({ force_sync: opts.force_sync ?? false }),
  });
}

export async function getGenres(): Promise<{ genre: string; count: number; totalDurationMs: number }[]> {
  return request('/channels/genres');
}

export interface RatingsResponse {
  ratings: { rating: string; count: number }[];
  unratedCount: number;
}

export async function getRatings(): Promise<RatingsResponse> {
  return request('/channels/ratings');
}

export async function searchLibrary(query: string): Promise<unknown[]> {
  return request(`/channels/search?q=${encodeURIComponent(query)}`);
}

// ─── Channel Presets ────────────────────────────────────

export interface ChannelPreset {
  id: string;
  name: string;
  description: string;
  category: string;
  icon?: string;
  isDynamic?: boolean;
  dynamicType?: 'genres' | 'eras' | 'directors' | 'actors' | 'composers' | 'collections' | 'playlists' | 'studios';
}

export interface PresetCategory {
  id: string;
  name: string;
  description: string;
  icon: string;
}

export interface ChannelPresetData {
  categories: PresetCategory[];
  presets: ChannelPreset[];
}

export async function getChannelPresets(): Promise<ChannelPresetData> {
  return request('/channels/presets');
}

export interface PresetPreview {
  count: number;
  totalDurationMs: number;
  isDynamic?: boolean;
  dynamicChannels?: { name: string; count: number }[];
}

export async function previewPreset(presetId: string): Promise<PresetPreview> {
  return request(`/channels/presets/${presetId}/preview`);
}

export async function createPresetChannel(presetId: string): Promise<Channel> {
  return request(`/channels/presets/${presetId}`, { method: 'POST' });
}

export async function generateChannels(presetIds: string[]): Promise<{ channels_created: number; channels: Channel[] }> {
  // Use longer timeout for channel generation (syncs library + fetches collections)
  return request('/channels/generate', {
    method: 'POST',
    body: JSON.stringify({ preset_ids: presetIds }),
  }, LONG_REQUEST_TIMEOUT_MS);
}

export async function getSelectedPresets(): Promise<string[]> {
  return request('/channels/selected-presets');
}

// ─── Schedule ─────────────────────────────────────────

export async function getSchedule(): Promise<Record<number, { channel: Channel; blocks: ScheduleBlock[] }>> {
  return request('/schedule');
}

export async function getChannelSchedule(channelId: number): Promise<ScheduleBlock[]> {
  return request(`/schedule/${channelId}`);
}

export async function getIconicScenesStatus(): Promise<{ lastRefreshed: string | null }> {
  return request('/schedule/iconic-scenes/status');
}

export async function refreshIconicScenes(): Promise<{ success: boolean; count: number; lastRefreshed: string | null }> {
  return request('/schedule/iconic-scenes/refresh', { method: 'POST' });
}

export async function getCatchUpSummary(params: {
  mediaItemId: string;
  title: string;
  year: number | null;
  elapsedMinutes: number;
  durationMinutes: number;
}): Promise<{ summary: string }> {
  return request('/schedule/catch-up', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export interface AIFilterChannelInput {
  id: number;
  number: number;
  name: string;
  current?: {
    title: string;
    year: number | null;
    genres: string[];
    rating: string | null;
    durationMin: number | null;
    contentType: 'movie' | 'episode' | null;
  };
  next?: {
    title: string;
    genres: string[];
    contentType: 'movie' | 'episode' | null;
  };
}

export async function getAIChannelFilter(params: {
  query: string;
  channels: AIFilterChannelInput[];
  focusedChannelId?: number | null;
}): Promise<{ channelIds: number[]; reason: string }> {
  return request('/schedule/ai-filter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  }, LONG_REQUEST_TIMEOUT_MS);
}

export interface HiddenGem {
  media_item_id: string;
  title: string;
  content_type: string | null;
  reason: string;
  score: number;
}

export async function getHiddenGemsStatus(): Promise<{ lastRefreshed: string | null; count: number }> {
  return request('/schedule/hidden-gems/status');
}

export async function refreshHiddenGems(): Promise<{ success: boolean; count: number; lastRefreshed: string | null }> {
  return request('/schedule/hidden-gems/refresh', { method: 'POST' }, LONG_REQUEST_TIMEOUT_MS);
}

export async function getHiddenGems(): Promise<{ gems: HiddenGem[] }> {
  return request('/schedule/hidden-gems');
}

export async function regenerateSchedule(): Promise<{ success: boolean }> {
  return request('/schedule/regenerate', { method: 'POST' }, LONG_REQUEST_TIMEOUT_MS);
}

export async function getCurrentProgram(channelId: number): Promise<{
  program: import('../types').ScheduleProgram;
  next: import('../types').ScheduleProgram | null;
  seekMs: number;
}> {
  return request(`/schedule/${channelId}/now`);
}

export interface ProgramDetails {
  overview: string | null;
  genres?: string[];
  communityRating?: number;
  /** Audience rating 0–10 (Plex: multiply × 10 for RT %) */
  audienceRating?: number;
  /** Source image key for critic rating, e.g. "rottentomatoes://image.rating.ripe" */
  ratingImage?: string;
  /** Source image key for audience rating, e.g. "rottentomatoes://image.rating.upright" */
  audienceRatingImage?: string;
  studios?: string[];
  cast?: string[];
}

export async function getProgramDetails(itemId: string): Promise<ProgramDetails> {
  return request(`/schedule/item/${encodeURIComponent(itemId)}`);
}

// ─── Assets ──────────────────────────────────────────

export async function getBackgroundMusicList(): Promise<string[]> {
  return request('/assets/music-list');
}

// ─── Playback ─────────────────────────────────────────

export interface QualityParams {
  bitrate?: number;
  maxWidth?: number;
  audioStreamIndex?: number;
}

/**
 * Detect whether the browser supports HEVC (H.265) for HLS playback.
 *
 * Two detection paths:
 *  1. MSE path (HLS.js browsers): MediaSource.isTypeSupported for desktop Chrome/Edge.
 *  2. Native HLS path (iOS/macOS Safari): Safari handles HLS natively without MSE,
 *     so MediaSource is unavailable. Use video.canPlayType() as a fallback — it
 *     correctly reports HEVC support on iOS 11+ and macOS Safari.
 */
let _hevcSupported: boolean | null = null;
function supportsHevc(): boolean {
  if (_hevcSupported !== null) return _hevcSupported;
  try {
    // Path 1: MSE-based check (HLS.js path — desktop browsers).
    if (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported) {
      const msePassed =
        MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L150.B0"') ||
        MediaSource.isTypeSupported('video/mp4; codecs="hev1.1.6.L150.B0"');
      if (msePassed) {
        _hevcSupported = true;
        return _hevcSupported;
      }
    }
    // Path 2: Native HLS check (iOS Safari, macOS Safari). Works without MSE.
    const video = document.createElement('video');
    const canPlay =
      video.canPlayType('video/mp4; codecs="hvc1"') ||
      video.canPlayType('video/mp4; codecs="hvc1.1.6.L150.B0"');
    _hevcSupported = canPlay === 'probably' || canPlay === 'maybe';
  } catch {
    _hevcSupported = false;
  }
  return _hevcSupported;
}

export async function getPlaybackInfo(
  channelId: number,
  quality?: QualityParams
): Promise<PlaybackInfo & { is_interstitial: boolean; is_trailer?: boolean }> {
  const params = new URLSearchParams();
  if (quality?.bitrate) params.set('bitrate', String(quality.bitrate));
  if (quality?.maxWidth) params.set('maxWidth', String(quality.maxWidth));
  if (quality?.audioStreamIndex != null) params.set('audioStreamIndex', String(quality.audioStreamIndex));
  if (supportsHevc()) params.set('hevc', '1');
  
  const queryString = params.toString();
  return request(`/playback/${channelId}${queryString ? `?${queryString}` : ''}`);
}

export async function stopPlayback(itemId?: string, playSessionId?: string, positionMs?: number, force?: boolean): Promise<{ success: boolean }> {
  return request('/stream/stop', {
    method: 'POST',
    body: JSON.stringify({ itemId, playSessionId, positionMs, force }),
  });
}

export async function reportPlaybackProgress(itemId: string, positionMs: number): Promise<{ success: boolean; reported: boolean }> {
  return request('/stream/progress', {
    method: 'POST',
    body: JSON.stringify({ itemId, positionMs }),
  });
}

/**
 * Tell the media server an item was played to the end. Drives the "Unwatched only"
 * filter — Plex/Jellyfin's progress endpoints alone don't reliably increment
 * viewCount/Played on natural end-of-video.
 */
export async function reportPlaybackCompleted(itemId: string): Promise<{ success: boolean }> {
  return request('/stream/completed', {
    method: 'POST',
    body: JSON.stringify({ itemId }),
  });
}

// ─── Settings ─────────────────────────────────────────

export async function getSettings(): Promise<Record<string, unknown>> {
  return request('/settings');
}

export async function updateSettings(settings: Record<string, unknown>): Promise<Record<string, unknown>> {
  return request('/settings', {
    method: 'PUT',
    body: JSON.stringify(settings),
  });
}

export async function factoryReset(): Promise<{ success: boolean }> {
  return request('/settings/factory-reset', { method: 'POST' });
}

export async function restartServer(): Promise<{ success: boolean }> {
  return request('/settings/restart', { method: 'POST' });
}

// ─── Servers ──────────────────────────────────────────

export interface ServerInfo {
  id: number;
  name: string;
  url: string;
  server_type: 'jellyfin' | 'plex';
  username: string;
  is_active: boolean;
  is_authenticated: boolean;
  created_at?: string;
}

export interface DiscoveredServer {
  id: string;
  name: string;
  address: string;
}

export async function discoverServers(): Promise<DiscoveredServer[]> {
  return request('/servers/discover');
}

export async function getServers(): Promise<ServerInfo[]> {
  return request('/servers');
}

export async function addServer(name: string, url: string, username: string, password: string): Promise<ServerInfo> {
  return request('/servers', {
    method: 'POST',
    body: JSON.stringify({ name, url, username, password }),
  });
}

export async function updateServer(
  id: number,
  data: Partial<{ name: string; url: string; username: string; password: string }>
): Promise<ServerInfo> {
  return request(`/servers/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function deleteServer(id: number): Promise<void> {
  return request(`/servers/${id}`, { method: 'DELETE' });
}

export async function testServer(id: number): Promise<{ connected: boolean; authenticated: boolean }> {
  return request(`/servers/${id}/test`, { method: 'POST' });
}

export async function activateServer(id: number): Promise<void> {
  return request(`/servers/${id}/activate`, { method: 'POST' });
}

export async function resyncServer(id: number): Promise<{ success: boolean; item_count: number }> {
  return request(`/servers/${id}/resync`, { method: 'POST' }, LONG_REQUEST_TIMEOUT_MS);
}

export async function reauthenticateServer(id: number, password: string): Promise<{ success: boolean; authenticated: boolean }> {
  return request(`/servers/${id}/reauthenticate`, {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

export interface LibraryStats {
  movies: number;
  episodes: number;
  last_sync: string | null;
}

export async function getLibraryStats(): Promise<LibraryStats> {
  return request('/servers/stats');
}

// ─── Plex Authentication ──────────────────────────────

export interface PlexPinResponse {
  pin_id: number;
  pin_code: string;
  client_id: string;
  auth_url: string;
}

export interface PlexPinCheckResponse {
  authorized: boolean;
  auth_token?: string;
}

export interface PlexServerInfo {
  name: string;
  url: string;
  is_local: boolean;
  is_relay: boolean;
  connections: { uri: string; local: boolean; relay: boolean }[];
}

export async function requestPlexPin(): Promise<PlexPinResponse> {
  return request('/servers/plex/pin', { method: 'POST' });
}

export async function checkPlexPin(pinId: number, clientId: string): Promise<PlexPinCheckResponse> {
  return request(`/servers/plex/pin/${pinId}/check`, {
    method: 'POST',
    body: JSON.stringify({ client_id: clientId }),
  });
}

export async function getPlexServers(authToken: string, clientId: string): Promise<PlexServerInfo[]> {
  return request('/servers/plex/servers', {
    method: 'POST',
    body: JSON.stringify({ auth_token: authToken, client_id: clientId }),
  });
}

export async function connectPlexServer(data: {
  name: string;
  url: string;
  auth_token: string;
  client_id: string;
}): Promise<ServerInfo> {
  return request('/servers/plex/connect', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

// ─── Metrics ──────────────────────────────────────────

export async function metricsRegister(data: {
  client_id: string;
  display_name?: string;
  platform?: string;
}): Promise<{ success: boolean; enabled?: boolean }> {
  return request('/metrics/register', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function metricsStart(data: {
  client_id: string;
  display_name?: string;
  platform?: string;
  channel_id?: number;
  channel_name?: string;
  item_id?: string;
  title?: string;
  series_name?: string;
  content_type?: string;
}): Promise<{ success: boolean; session_id?: number; enabled?: boolean }> {
  return request('/metrics/start', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function metricsStop(clientId: string): Promise<{ success: boolean }> {
  return request('/metrics/stop', {
    method: 'POST',
    body: JSON.stringify({ client_id: clientId }),
  });
}

export async function metricsChannelSwitch(data: {
  client_id: string;
  display_name?: string;
  platform?: string;
  from_channel_id?: number;
  from_channel_name?: string;
  to_channel_id?: number;
  to_channel_name?: string;
}): Promise<{ success: boolean }> {
  return request('/metrics/channel-switch', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export interface MetricsDashboard {
  enabled: boolean;
  summary?: {
    total_watch_seconds: number;
    total_sessions: number;
    active_clients: number;
  };
  topChannels?: { channel_id: number; channel_name: string; total_seconds: number; session_count: number }[];
  topShows?: { item_id: string; title: string; content_type: string | null; total_seconds: number; session_count: number }[];
  topSeries?: { series_name: string; total_seconds: number; session_count: number; episode_count: number }[];
  topClients?: {
    client_id: string;
    display_name: string | null;
    platform: string | null;
    user_agent: string | null;
    first_seen: string | null;
    last_seen: string | null;
    total_seconds: number;
    session_count: number;
    switch_count: number;
    is_online?: boolean;
  }[];
  hourlyActivity?: { hour: number; total_seconds: number; session_count: number }[];
  recentSessions?: {
    id: number;
    client_id: string;
    client_display_name: string | null;
    client_platform: string | null;
    channel_name: string | null;
    title: string | null;
    content_type: string | null;
    started_at: string;
    ended_at: string | null;
    duration_seconds: number;
  }[];
}

export async function getMetricsDashboard(range: string = '7d'): Promise<MetricsDashboard> {
  return request(`/metrics/dashboard?range=${encodeURIComponent(range)}`);
}

export async function clearMetricsData(): Promise<{ success: boolean }> {
  return request('/metrics/data', { method: 'DELETE' });
}

// ─── IPTV ─────────────────────────────────────────

export interface IPTVStatus {
  enabled: boolean;
  playlistUrl: string;
  epgUrl: string;
  channelCount: number;
}

export async function getIPTVStatus(): Promise<IPTVStatus> {
  return request('/iptv/status');
}

// ─── Ticker ──────────────────────────────────────────

export interface TickerItem {
  id: string;
  text: string;
  category: 'now' | 'upcoming' | 'primetime' | 'new' | 'fact' | 'gem';
  channel_number?: number;
}

export interface TickerResponse {
  items: TickerItem[];
  generated_at: string;
}

export interface TickerBadges {
  year?: boolean;
  rating?: boolean;
  resolution?: boolean;
  hdr?: boolean;
}

export async function getTickerItems(tzOffset?: number, badges?: TickerBadges): Promise<TickerResponse> {
  const params = new URLSearchParams();
  params.set('tzOffset', String(tzOffset ?? new Date().getTimezoneOffset()));
  if (badges?.year) params.set('year', '1');
  if (badges?.rating) params.set('rating', '1');
  if (badges?.resolution) params.set('resolution', '1');
  if (badges?.hdr) params.set('hdr', '1');
  return request(`/ticker?${params.toString()}`);
}

export interface BatchFactsProgram {
  media_item_id: string;
  title: string;
  year?: number | null;
  content_type?: string | null;
  series_name?: string | null;
}

export async function getBatchProgramFacts(programs: BatchFactsProgram[]): Promise<{ facts: Record<string, string[]> }> {
  return request('/ticker/facts/batch', {
    method: 'POST',
    body: JSON.stringify({ programs }),
  });
}

// ─── Health ───────────────────────────────────────────

export async function healthCheck(): Promise<{ status: string }> {
  return request('/health');
}

// ─── Profiles ─────────────────────────────────────────

export async function getProfiles(): Promise<Profile[]> {
  return request('/profiles');
}

export async function createProfile(data: {
  name: string;
  avatar_glyph?: string;
  avatar_color?: string;
  is_kids?: boolean;
  max_rating?: string | null;
}): Promise<Profile> {
  return request('/profiles', { method: 'POST', body: JSON.stringify(data) });
}

export async function updateProfile(
  id: number,
  data: {
    name?: string;
    avatar_glyph?: string;
    avatar_color?: string;
    is_kids?: boolean;
    max_rating?: string | null;
  }
): Promise<Profile> {
  return request(`/profiles/${id}`, { method: 'PUT', body: JSON.stringify(data) });
}

export async function deleteProfile(id: number): Promise<{ success: boolean }> {
  return request(`/profiles/${id}`, { method: 'DELETE' });
}

export async function getProfilePrefs(id: number): Promise<Record<string, unknown>> {
  return request(`/profiles/${id}/prefs`);
}

export async function patchProfilePrefs(
  id: number,
  patch: Record<string, unknown>
): Promise<Record<string, unknown>> {
  return request(`/profiles/${id}/prefs`, { method: 'PUT', body: JSON.stringify(patch) });
}

export async function getProfileLineup(id: number): Promise<LineupOverride[]> {
  return request(`/profiles/${id}/lineup`);
}

export async function setProfileLineup(
  id: number,
  entries: LineupOverride[]
): Promise<LineupOverride[]> {
  return request(`/profiles/${id}/lineup`, { method: 'PUT', body: JSON.stringify(entries) });
}
