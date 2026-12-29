import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Hls from 'hls.js';
import { destroySharedStream, getVideoElement, isPlayingStream, setSharedHls } from './sharedVideo';

const URL_A = '/api/stream/item1?playSessionId=aaa';
const URL_B = '/api/stream/item1?playSessionId=bbb';
const absolute = (url: string) => new URL(url, window.location.href).href;

describe('isPlayingStream', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    destroySharedStream();
  });

  it('matches the exact session hls.js is playing, not another for the same item', () => {
    setSharedHls({ url: absolute(URL_A), destroy: () => {} } as unknown as Hls);
    expect(isPlayingStream(URL_A)).toBe(true);
    expect(isPlayingStream(URL_B)).toBe(false);
  });

  it('matches native HLS playback (Safari), which has no hls.js instance', () => {
    getVideoElement().src = URL_A;
    expect(isPlayingStream(URL_A)).toBe(true);
    expect(isPlayingStream(URL_B)).toBe(false);
  });

  it('is false once the stream is torn down', () => {
    setSharedHls({ url: absolute(URL_A), destroy: () => {} } as unknown as Hls);
    destroySharedStream();
    expect(isPlayingStream(URL_A)).toBe(false);
  });
});
