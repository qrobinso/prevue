import { describe, it, expect } from 'vitest';
import type { ScheduleProgram } from '../../types';
import { featureWhen, isFeatureDue, pickFeature } from './promoPicks';

const at = (h: number, m: number) => new Date(2026, 0, 5, h, m).getTime();
const NOW = at(19, 15);

function prog(id: string, startMs: number, over: Partial<ScheduleProgram> = {}): ScheduleProgram {
  return {
    media_item_id: id, title: id, subtitle: null, duration_ms: 3_600_000, type: 'program',
    start_time: new Date(startMs).toISOString(), end_time: new Date(startMs + 3_600_000).toISOString(),
    content_type: 'movie', thumbnail_url: null, banner_url: null, year: null, rating: null,
    resolution: null, is_hdr: null, genres: null, description: null, ...over,
  };
}

const current = prog('now', at(19, 0), { genres: ['Drama'], rating: 'R' });

describe('pickFeature', () => {
  it('prefers shared genres over an earlier start', () => {
    const map = new Map([[1, [prog('early', at(20, 0))]], [2, [prog('drama', at(21, 0), { genres: ['Drama'] })]]]);
    expect(pickFeature(map, current, NOW, null)).toMatchObject({ channelId: 2, program: { title: 'drama' } });
  });

  it('breaks ties by the soonest start', () => {
    const map = new Map([[1, [prog('late', at(22, 0))]], [2, [prog('soon', at(20, 0))]]]);
    expect(pickFeature(map, current, NOW, null)?.program.title).toBe('soon');
  });

  it('skips the current title, the last ad, interstitials, and anything too near or far', () => {
    const map = new Map([[1, [
      prog('now', at(21, 0)), prog('last', at(21, 0)), prog('gap', at(21, 0), { type: 'interstitial' }),
      prog('near', at(19, 30)), prog('far', at(23, 30)),
    ]]]);
    expect(pickFeature(map, current, NOW, 'last')).toBeNull();
  });
});

it('airs the ad only in the quarter-past window, once an hour', () => {
  expect(isFeatureDue(NOW, 0)).toBe(true);
  expect(isFeatureDue(at(19, 14), 0)).toBe(false);
  expect(isFeatureDue(at(19, 25), 0)).toBe(false);
  expect(isFeatureDue(at(19, 20), NOW)).toBe(false);
  expect(isFeatureDue(at(20, 15), NOW)).toBe(true);
});

it('names when the feature airs', () => {
  expect(featureWhen(at(21, 30))).toBe('Tonight');
  expect(featureWhen(at(15, 0))).toBe('Later today');
  expect(featureWhen(at(24, 30))).toBe('Tonight');
});
