# Channel selection revamp: design

Status: approved 2026-12-28.

## Why

Prevue should put a varied, relevant mix of the library on air. Measured on the owner's library
(824 movies, 105 series) on 2026-12-28, it does not:

- Channels freeze item IDs at creation. 53 of 97 channels had nothing playable after the media server
  reissued IDs; "90s Movies" could find 5 of 107 films.
- Genre channels are filled first come, first served with a cap of two per title, so Fantasy got 10 of 44
  eligible movies and Crime 41 of 115.
- One-show and three-film channels are allowed, because the minimum is hours of content, not titles.
- Ties go to the longer film: over 7 simulated days 95% of 140+ minute movies aired, against 53% of 90-105 minute ones.
- History is 8-24 hours, and every series restarts at a random episode each day.
- 2,228 of 6,783 episodes have no usable rating (hidden by a rating filter) and 1,658 have no genre.

The owner agreed to four steps, in order: refresh, better channels, a picker with memory, then relevance.

## Goals

1. Channels follow the library after every successful sync.
2. No channel is dominated by one title when the library offers more.
3. Channel generation is one short path instead of four copies.
4. A title comes back only after most of its channel's pool has aired. Series continue where they left off.
5. Ratings, favorites and viewing history nudge the choice without taking it over.

## Non-goals

Time-of-day programming, per-profile schedules, new settings or UI, new dependencies, AI in the picker,
programs that cross the 4am block boundary, Christmas/Halloween keyword matching.

## Anti-goals

- Losing channel IDs, channel order, renames, custom channels or profile lineups during a refresh.
- Bringing back channels the user deleted.
- Changing the program that is on air because a sync ran.
- Weakening kids/adult separation, rating filters or profile rating ceilings.
- More filler. Never leave dead air to avoid a repeat.

## Constraints

- Same seed, same library, same history gives the same schedule.
- Works for Jellyfin and Plex through `MediaProvider`.
- Development and simulation never open `data/prevue.db`. Work happens in a git worktree, because a
  dev server watching the main checkout would run half-finished code against live data.
  `initDatabase()` gains an optional path argument so a script can use `:memory:`.

## Approaches

1. **Evolve the current engine (chosen).** Keep channels, 24-hour blocks and the scheduling loop; replace
   how pools are built and how the next title is picked. Smallest change, keeps every caller.
2. **Slot scheduler, as in Tunarr or ErsatzTV.** Explicit slots, weights and cooldowns per show. More control,
   but it asks the user to configure what Prevue does automatically, and it needs new UI and tables.
3. **Recommender or AI-ranked lineup.** Best possible relevance, but opaque, hard to keep deterministic, and
   there is little to learn from (232 watch sessions).

The owner agreed to the four steps, which describe approach 1. Approaches 2 and 3 are recorded here for review.

## Design

### 1. Refresh

**One entry point.** A single function runs: snapshot library, sync, remap IDs, refresh channel contents, repair
schedules, and broadcast `channels:regenerated` if anything changed. Boot, the 6-hourly sync and
`/servers/:id/resync` use it. Routes that already rebuild channels after syncing are unchanged. Runs do not overlap.

**Contents only.** Automatic refresh updates what is inside existing channels. It never adds, removes, merges,
renames or reorders them. Only an explicit "Regenerate" changes the set of channels. So a deleted channel stays
deleted until then, and a new genre appears only then. A channel that loses all its content stays in place and
recovers if the content returns.

**Failed syncs.** If any Jellyfin page still fails after its retry, the whole sync fails and the old cache stays.
Today a failed page is treated as empty. Refresh also stops, with a log line, if the sync was cancelled, returned
nothing, or the library shrank by more than half.

**Remapping reissued IDs.** Compare the snapshot with the new library. Match a vanished ID by title and year for
movies, or by series name, season and episode number for episodes, and only when there is exactly one match on
each side. Apply the map to every channel's `item_ids` and to every saved schedule block, so history, series
position and upcoming programs survive. Unmatched IDs stay in custom channels.

**Recomputing contents.** Generated channels are recomputed from their own `preset_id` and filter, using the same
code as generation, even if they no longer meet a minimum. Collection and playlist channels whose server ID
vanished move to the collection or playlist sharing the most items, if that is at least half of the channel.
Custom channels are only remapped. Legacy `auto` channels are treated as `auto-genres` channels.

**Repairing schedules.** If upcoming programs still reference missing items, rebuild that channel from the end of
the program on air now. If nothing playable is on air, rebuild from now. New titles alone trigger no rebuild.

**Regenerate** matches channels by `preset_id` plus copy number, or by genre for legacy `auto` channels. Matches
keep their ID, name and profile lineup. Channels that no longer qualify are removed and new ones are added.
Order follows today's rules.

**Metadata.** The Jellyfin sync also fetches series, and fills an episode's missing rating, genres, studios and
community rating from its series, as the Plex client already does. "Not Rated" on an episode counts as missing.
An episode's own values always win.

### 2. Channel building

**Minimum titles**, counted after filters, in addition to today's minimum hours. A series counts as one title.

| Channel kind | Movies | TV |
|---|---|---|
| Genre, era, studio, network | 8 | 3 |
| Director, actor, composer, collection | 4 | 3 |

**When a channel falls short**, in this order:

1. If movies and TV are split and **both** halves are short, build one combined channel when together they have
   8 titles. If only one half is short, the other keeps its own channel and the short half goes to step 2.
   (Changed while planning: combining 240 action movies with one show would let that show dominate.)
2. Merge short channels of the same kind: decades into "Classics", collections into "Movie Collections",
   people into "Directors' Showcase", "Actors' Showcase" or "Composers' Showcase".
3. Drop short genres, studios and networks. Their titles still reach their other channels.

Merged channels must meet the minimum themselves. Playlists and custom channels are exempt: the user chose them.
People channels still come from today's ranked top 10; a showcase holds only those in that list who fall short.

**Fair genres.** Allocate genres from scarcest to most common, with each title on at most three. Channels keep
today's display order. A genre counts wherever it is listed on a title; today, less common genres are only found
when they come first.

**One pipeline.** `ChannelManager.ts` is 2,165 lines, mostly copies: the same rules exist separately for creating,
previewing and auto-generating channels, plus an unused fourth copy. Replace them with one path:

1. **Eligible library.** Apply the global filters (content type, rating, genre, unwatched) once, up front.
2. **Group.** Each channel kind only says how titles group: by genre, decade, person, studio, network,
   collection or playlist. One generic counter replaces the five near-identical people, studio and network functions.
3. **Shape.** One function applies minimums, the movie/TV split, merging, naming and copies, for every kind.
4. **Use.** Generate saves the result, refresh takes only the contents, preview returns counts. Previews
   therefore match what is created, including the split and the filters, which they do not always do today.

Deleted: `generateDynamicChannels`, `previewDynamicPreset`, the body of `autoGenerateChannels` (it becomes the
`auto-genres` preset), and the unused `createFilteredChannel` and `getItemsWithLeadGenre`. The curated people lists
stay. Routes and response shapes do not change. `ChannelManager.ts` should end well under half its current size.

**Presets.** Remove "Award Winners", which has no filter and matches the whole library. Existing selections of it
are ignored.

### 3. Picker with memory

**History.** Keep past `schedule_blocks` for 30 days instead of 24 hours and read it from there; no new table.
Rebuilding a channel deletes only programs that have not aired yet. Interstitials and trailers are not airings.

**Choosing a title.** Movies and series go through one function:

1. Keep titles that fit the remaining time, match the current kids/adult bucket, and are not on another channel
   at that moment.
2. Sort by last airing on this channel, never-aired first. Keep the stalest third (at least one).
3. Make a seeded weighted pick from those, using genre freshness, the existing penalty for a series that is also
   on another channel, and the relevance weight from section 4.

So a title normally waits until about two thirds of its pool has aired. A strict "play everything once" order
was rejected because it makes the end of each cycle predictable and can force poor fits.

The duration tie-break goes away. Mixed channels keep the 60% chance of an episode run and no back-to-back movies.

**Series.** A run starts at the episode after the last one aired on that channel, wrapping at the end. A series
with no history starts at a seeded random episode. Runs stay at 2-5 episodes.

**Fallbacks**, in order: relax staleness, then the bucket as today, then the cross-channel conflict. Filler is last.
This one ladder replaces the separate relaxed and gap-filling passes.

**Modes.** `anthologyMode` means runs of one episode. `shuffleMode` means runs of one and no relevance weight.
`marathonMode` is removed, since those presets already play back to back.

### 4. Relevance

A multiplier limited to 0.5-2.0, so it can never override staleness:

- **Quality:** community rating relative to the library median. Missing means neutral.
- **Favorites:** a moderate boost.
- **Taste:** genres watched in the last 90 days, by watch time, recent weeks counting more. Household-wide,
  because schedules are shared. Neutral when metrics are off or there is little history.
- **Just watched:** a reduction for movies watched in the last 30 days.

One pick in five ignores relevance, for discovery. Exact weights are the builder's choice within the limits.

## Testing

Unit tests use the existing in-memory helper and cover: refresh keeps IDs, order, names and lineups and
adds or removes no channels; refresh skips on empty, partly failed and shrunken syncs; remapping of channels and
saved blocks, including ambiguous matches; repair from mid-block; on-air program unchanged; series
metadata inheritance; thin-channel merging; fair allocation; staleness; series continuing across blocks;
determinism; preview matching generation for every channel kind; rating separation; relevance limits.

A 7-day simulation on a copy of the real library, in memory, must show:

- No channel without playable items, and no more filler than the 11.5% measured before.
- No movie repeated within 24 hours on any channel with 20 or more movies.
- Share of movies aired differing by less than 20 points between the runtime bands under 140 minutes and over it.
- At least 40 of the 44 eligible fantasy movies on the Fantasy channel.

## Changes after review

- A block starts on the kids or adult side in proportion to its titles and changes sides at most once, when only
  repeats are left. Never mixing them would have kept small sides off the air for good.
- A movie repeats within 24 hours only when nothing else is left; a short gap before the block ends gets filler.
- A sync that loses more than half the library is refused until a second sync finds the same.
- "Not Rated" Plex episodes inherit the show's rating, as on Jellyfin.

## Rollout

Four reviewable changes: the one pipeline, with today's rules, proven to produce the same channels; refresh and
metadata; new channel rules; picker and relevance. Tidying first makes the later changes small. The first start
of the new version refreshes channel contents, so back up `data/` first and start it only when the owner agrees.
Channels are merged, added or removed only when the owner presses Regenerate.

## Left to the builder

File layout, function names, exact relevance weights, log wording.
