# Channel Selection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Channels follow the library, are built by one short pipeline, and are scheduled by a picker that remembers what aired.

**Architecture:** `channelBuilder.ts` holds pure grouping and shaping; `ChannelManager` saves, refreshes or previews its output.
`LibraryRefresh.ts` wraps every background sync. `ScheduleEngine` uses one picker, with history read from kept
`schedule_blocks` and a bounded multiplier from `relevance.ts`.

**Tech Stack:** TypeScript, better-sqlite3, seedrandom, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-28-channel-selection-design.md`

## Global Constraints

- Never open the main checkout's `data/prevue.db`. Tests and simulations use `createTestDb()` and assert `db.name === ':memory:'`.
- No new dependency, setting, table or UI. Routes and response shapes unchanged.
- Same seed, library and history give the same schedule.
- Minimum titles: genre/era/studio/network 8 movies or 3 series; people/collections 4 movies or 3 series; combined 8.
- Genre cap 3 per title. History 30 days. Relevance limited to 0.5-2.0. One pick in five ignores relevance.

## Review Focus

1. Two library items share title and year (4K and HD copies): remap must skip them, not guess (Task 3).
2. The refresh runs while an unrated or already-watched program is on air: it stays on air (Task 3).
3. A channel with one short series or a single movie: schedules without looping forever or going dark (Task 5).
4. Every item has zero or missing runtime: an empty block, not a hang (Task 5).
5. A genre name ending in "tv" ("Reality-TV") must refresh from the right group, not "Reality" (Task 3).

## Tasks

### Task 1: One pipeline, same output

**Files:** Create `server/src/services/channelBuilder.ts`; modify `ChannelManager.ts`, `AbstractMediaProvider.ts`, `MediaProvider.ts`; test `ChannelManager.test.ts`.

**Produces:** `ChannelGroup { key, name, filter, items, genre? }`, `ChannelDraft { name, preset_id, filter, item_ids, genre? }`,
`ChannelManager.buildDrafts(presetIds, onProgress?): Promise<ChannelDraft[]>`.

- [ ] Test: for each dynamic preset, preview names and counts equal the generated channels.
- [ ] Move grouping and shaping into the builder; generate, preview and auto-generate all use `buildDrafts`.
- [ ] Delete `generateDynamicChannels`, `previewDynamicPreset`, `createFilteredChannel`, `getItemsWithLeadGenre`.
- [ ] Verify the output equals the captured reference for five preset combinations on the real library. Commit.

### Task 2: Sync that fails loudly and inherits series metadata

**Files:** `JellyfinClient.ts`, `db/index.ts` (`initDatabase(dbPath?: string)`); test `JellyfinClient.sync.test.ts`.

- [ ] Tests: a page failing twice rejects `syncLibrary` and keeps the old cache; an episode with no rating, or "Not Rated",
  takes its series' rating; an episode's own rating wins.
- [ ] Implement. Commit.

### Task 3: Refresh

**Files:** Create `server/src/services/LibraryRefresh.ts`; modify `ChannelManager.ts`, `ScheduleEngine.ts`, `queries.ts`, `index.ts`, `routes/servers.ts`; test `LibraryRefresh.test.ts`.

**Produces:** `buildIdRemap(before, after): Map<string, string>`, `syncAndRefresh(services, onProgress?): Promise<{ changed: boolean }>`,
`ChannelManager.refreshContents(): Promise<number[]>`, `ScheduleEngine.rebuildUpcoming(channel, now, keepOnAir): Promise<void>`.

- [ ] Tests: channel IDs, order, names and `profile_channels` survive; none added or removed; skip on empty and over-half shrink;
  remap for channels and saved blocks; Review Focus 1, 2 and 5; repair starts at the end of the on-air program.
- [ ] Regenerate updates matching channels in place and rebuilds what has not aired.
- [ ] Wire boot, the 6-hour job and `/resync`. Commit.

### Task 4: New channel rules

**Files:** `channelBuilder.ts`, `channelPresets.ts`, docs; test `channelBuilder.test.ts`.

- [ ] Tests: minimums; both-short combine; "Classics" and showcase merges; scarcest-first with cap 3; short genres dropped;
  playlists exempt; "Award Winners" gone and an old selection ignored.
- [ ] Implement. Commit.

### Task 5: Picker with memory

**Files:** `ScheduleEngine.ts`, `queries.ts`; tests `ScheduleEngine*.test.ts`.

- [ ] Tests: no repeat while over a third of the pool is staler; series continue across blocks; determinism; rating separation;
  anthology runs of one; Review Focus 3 and 4.
- [ ] Replace the loop, the relaxed pass and the gap-filling pass with one picker and one fallback ladder. Keep blocks 30 days. Commit.

### Task 6: Relevance and simulation

**Files:** Create `server/src/services/relevance.ts`; modify `ScheduleEngine.ts`, `queries.ts`; test `relevance.test.ts`.

**Produces:** `buildRelevance(db, provider, now): (item: MediaItem) => number`.

- [ ] Tests: always within 0.5-2.0; neutral without history; favorites and watched genres score higher; recently watched movies lower.
- [ ] Run the 7-day simulation and compare every target in the spec. Update docs. Full test run. Commit.
