import { describe, it, expect } from 'vitest';
import { programsAt } from './GuideGrid';
import type { ScheduleProgram } from '../../types';

const prog = (start_ms: number, end_ms: number, type: ScheduleProgram['type'] = 'program') =>
  ({ start_ms, end_ms, type }) as ScheduleProgram;

describe('programsAt', () => {
  const programs = [prog(0, 100), prog(100, 120, 'interstitial'), prog(120, 200)];

  it('finds the program on air and skips filler when looking for the next one', () => {
    expect(programsAt(programs, 50)).toEqual({ currentIdx: 0, nextIdx: 2 });
  });

  it('switches exactly when a program ends', () => {
    expect(programsAt(programs, 100).currentIdx).toBe(1);
    expect(programsAt(programs, 120)).toEqual({ currentIdx: 2, nextIdx: -1 });
  });

  it('reports nothing for an empty or finished schedule', () => {
    expect(programsAt([], 50)).toEqual({ currentIdx: -1, nextIdx: -1 });
    expect(programsAt(programs, 200)).toEqual({ currentIdx: -1, nextIdx: -1 });
  });
});
