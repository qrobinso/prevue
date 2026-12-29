import { useRef, useEffect, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useSwipe } from '../../hooks/useSwipe';
import Hls from 'hls.js';
import type { ScheduleProgram } from '../../types';
import type { AudioTrackInfo, SubtitleTrackInfo } from '../../types';
import type { ChannelWithProgram } from '../../services/api';
import { getPlaybackInfo, stopPlayback, reportPlaybackProgress, updateSettings, metricsStart, metricsStop } from '../../services/api';
import { getClientId, getMetricsClientFields } from '../../services/clientIdentity';
import {
  consumePlaybackHandoff,
  requestPlaybackHandoff,
  shouldPreservePlaybackOnUnmount,
  updateActivePlaybackSession,
  updatePlaybackPosition,
} from '../../services/playbackHandoff';
import { useVolume, useVideoVolume } from '../../hooks/useVolume';
import { formatAudioTrackNameFromServer, formatSubtitleTrackNameFromServer } from './audioTrackUtils';
import { formatPlaybackError } from '../../utils/playbackError';
import { isIOS, isMobile, isPhone } from '../../utils/platform';
import {
  getVideoElement, reparentVideo, getSharedHls, setSharedHls,
  setSharedItemId, setSharedOwner,
  isStreamActive, isPlayingStream, destroySharedStream, reconfigureBuffers,
} from '../../services/sharedVideo';
import InterstitialScreen from '../Player/InterstitialScreen';
import PromoOverlay from '../Player/PromoOverlay';
import IconicSceneOverlay from '../Player/IconicSceneOverlay';
import CatchUpOverlay from '../Player/CatchUpOverlay';
import { NotificationScope } from '../../notifications';
import { usePref } from '../../hooks/usePref';
import { useUiStyle } from '../../hooks/useApplyTheme';
import { formatRuntime } from '../../utils/formatRuntime';
import { ClosedCaptioningIcon, ArrowsInSimpleIcon, ArrowsOutSimpleIcon, SpeakerHighIcon, SpeakerSlashIcon, FilmSlateIcon } from '@phosphor-icons/react';
import './Guide.css';

/** Delay before starting preview stream (user may be browsing) */
const PREVIEW_STREAM_DELAY_MS = 300;
/** Reveal video after enough frames are decoded for smooth playback. */
const PREVIEW_REVEAL_DELAY_MS = 200;

const OVERLAY_VISIBLE_MS = 5000;
const DOUBLE_TAP_MS = 300;
const PREVIEW_STARTUP_MAX_BUFFER_LENGTH = 3;
const PREVIEW_STARTUP_MAX_MAX_BUFFER_LENGTH = 8;

interface PreviewPanelProps {
  channel: ChannelWithProgram | null;
  program: ScheduleProgram | null;
  currentTime: Date;
  streamingPaused?: boolean;
  onTune?: () => void;
  onSwipeUp?: () => void;
  onSwipeDown?: () => void;
  guideHours?: number;
  previewStyle?: 'modern' | 'classic-left' | 'classic-right';
  onMenuVisibilityChange?: (visible: boolean) => void;
  scheduleByChannel?: Map<number, ScheduleProgram[]>;
  channels?: import('../../services/api').ChannelWithProgram[];
  /** Called when a "Starting Soon" promo is clicked — selects that channel in the guide */
  onSelectChannel?: (channelId: number) => void;
}

// On the shared type scale; the title is the hero, metadata sits at caption.
const PREVIEW_BASE_SIZES = {
  channelNum: 16,
  channelName: 13,
  title: 32,
  subtitle: 18,
  year: 13,
  rating: 13,
  time: 13,
} as const;

export default function PreviewPanel({ channel, program, currentTime, streamingPaused = false, onTune, onSwipeUp, onSwipeDown, guideHours = 4, previewStyle = 'modern', onMenuVisibilityChange, scheduleByChannel, channels: allChannels, onSelectChannel }: PreviewPanelProps) {
  const isIOSDevice = isIOS();
  const canRestoreAudioPrefs = () => {
    if (!isIOSDevice) return true;
    const nav = navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } };
    return nav.userActivation?.hasBeenActive === true;
  };
  const soft = useUiStyle()[0] === 'soft';
  const isClassic = previewStyle === 'classic-left' || previewStyle === 'classic-right';
  const zoomFontScale = Math.min(1.4, 4 / guideHours);
  const mobile = isPhone();
  const useBottomSheet = isMobile(); // Portal bottom sheet on all mobile (phones + tablets)
  // Classic is a narrow side panel, so its secondary text shrinks; the title
  // keeps its full size (this mirrors the old 85% / 100% CSS rules).
  const classicScale = isClassic ? 0.85 : 1;
  const previewFontSizes = {
    channelNum: Math.round(PREVIEW_BASE_SIZES.channelNum * zoomFontScale * (isClassic ? 0.95 : 1)),
    channelName: Math.min(Math.round(PREVIEW_BASE_SIZES.channelName * zoomFontScale * classicScale), 16),
    title: Math.min(Math.round(PREVIEW_BASE_SIZES.title * zoomFontScale * (mobile ? 0.75 : 1)), 36),
    subtitle: Math.min(Math.round(PREVIEW_BASE_SIZES.subtitle * zoomFontScale * classicScale), 20),
    year: Math.min(Math.round(PREVIEW_BASE_SIZES.year * zoomFontScale * classicScale), 14),
    rating: Math.min(Math.round(PREVIEW_BASE_SIZES.rating * zoomFontScale * classicScale), 14),
    time: Math.min(Math.round(PREVIEW_BASE_SIZES.time * zoomFontScale * classicScale * (mobile ? 0.75 : 1)), 14),
  };

  const [subtitleIndexPref, setSubtitleIndexPref] = usePref<number | null>('subtitle_index', null);
  const [videoFit, setVideoFitPref] = usePref<'contain' | 'cover'>('video_fit', 'contain');
  // Mirrored into refs so imperative HLS callbacks always see the current pref
  // value instead of a value captured when the callback closure was created.
  const subtitleIndexPrefRef = useRef<number | null>(subtitleIndexPref);
  const videoFitRef = useRef<'contain' | 'cover'>(videoFit);
  useEffect(() => { subtitleIndexPrefRef.current = subtitleIndexPref; }, [subtitleIndexPref]);
  useEffect(() => { videoFitRef.current = videoFit; }, [videoFit]);

  const videoRef = useRef<HTMLVideoElement>(getVideoElement());
  const videoContainerRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const currentItemIdRef = useRef<string | null>(null);
  const currentChannelIdRef = useRef<number | null>(null);
  const selectedSubtitleIndexRef = useRef<number | null>(subtitleIndexPref);
  const overlayHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTapTimeRef = useRef<number>(0);
  const removePlayingListenersRef = useRef<(() => void) | null>(null);
  const subtitleTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Tracks item we're loading so we don't start a duplicate load (e.g. React Strict Mode or rapid re-runs) */
  const loadingItemIdRef = useRef<string | null>(null);
  // ─── Playback progress tracking ──────────────────────
  const watchStartRef = useRef<number>(0);
  const progressIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const progressActivatedRef = useRef(false);

  const [videoReady, setVideoReady] = useState(false);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [isBuffering, setIsBuffering] = useState(false);
  const [catchUpTrigger, setCatchUpTrigger] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [overlayVisible, setOverlayVisible] = useState(true);
  // Unlike the info overlay, the guide menu never appears on its own: only a tap shows it.
  const [menuVisible, setMenuVisible] = useState(false);

  const [promoOverlayEnabled] = usePref('promo_overlay', true);
  const [startingSoonEnabled] = usePref('starting_soon', true);
  const [featureEnabled] = usePref('feature_promo', true);

  // Compute upcoming programs for promo overlay
  const upcomingPrograms = (() => {
    if (!scheduleByChannel || !channel) return [];
    const programs = scheduleByChannel.get(channel.id);
    if (!programs) return [];
    const now = Date.now();
    return programs
      .filter((p) => p.type === 'program' && (p.start_ms ?? new Date(p.start_time).getTime()) > now)
      .slice(0, 3);
  })();

  // With nothing on air there is no video to tap, so keep the menu reachable.
  const menuShown = !channel || !program || menuVisible;
  useEffect(() => {
    onMenuVisibilityChange?.(menuShown);
  }, [menuShown, onMenuVisibilityChange]);

  const { volume, muted, setVolume, toggleMute } = useVolume();
  const mutedRef = useRef(muted);
  const volumeRef = useRef(volume);
  mutedRef.current = muted;
  volumeRef.current = volume;
  const [showAudioMoreMenu, setShowAudioMoreMenu] = useState(false);
  const [serverAudioTracks, setServerAudioTracks] = useState<AudioTrackInfo[]>([]);
  const [selectedAudioStreamIndex, setSelectedAudioStreamIndex] = useState<number | null>(null);
  const [serverSubtitleTracks, setServerSubtitleTracks] = useState<SubtitleTrackInfo[]>([]);
  const [selectedSubtitleIndex, setSelectedSubtitleIndex] = useState<number | null>(subtitleIndexPref);
  const [activeCueText, setActiveCueText] = useState('');
  const activeCueRef = useRef('');
  currentChannelIdRef.current = channel?.id ?? null;

  const toggleVideoFit = useCallback(() => {
    setVideoFitPref(videoFitRef.current === 'contain' ? 'cover' : 'contain');
  }, [setVideoFitPref]);

  // Apply volume to video (using global volume state)
  useVideoVolume(videoRef, volume, muted);

  const cleanup = useCallback(() => {
    if (removePlayingListenersRef.current) {
      removePlayingListenersRef.current();
      removePlayingListenersRef.current = null;
    }

    const itemId = currentItemIdRef.current;
    const channelId = currentChannelIdRef.current;
    const preserveForHandoff = itemId != null && channelId != null &&
      shouldPreservePlaybackOnUnmount('guide', channelId, itemId);

    if (preserveForHandoff) {
      // Handoff pending: keep shared stream alive for Player to take over.
      // Release our local ref but don't destroy the HLS instance.
      const positionMs = videoRef.current ? Math.round(videoRef.current.currentTime * 1000) : undefined;
      updatePlaybackPosition('guide', itemId, (positionMs ?? 0) / 1000);
      hlsRef.current = null;
    } else {
      hlsRef.current = null;
      destroySharedStream();
      if (itemId) {
        const positionMs = videoRef.current ? Math.round(videoRef.current.currentTime * 1000) : undefined;
        stopPlayback(itemId, undefined, positionMs).catch(() => {});
        metricsStop(getClientId()).catch(() => {});
      }
    }

    if (progressIntervalRef.current) {
      clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = null;
    }
    currentItemIdRef.current = null;
    loadingItemIdRef.current = null;
    progressActivatedRef.current = false;
    setVideoReady(false);
    setVideoError(null);
    setIsBuffering(false);

  }, []);

  const handleRetry = useCallback(() => {
    cleanup();
    setRetryCount(c => c + 1);
  }, [cleanup]);

  // Load HLS from playback info (shared by initial load and audio track switch).
  // We set videoReady only when the video fires 'playing', so the static placeholder stays until a real frame is shown.
  const loadStreamWithInfo = useCallback((
    info: Awaited<ReturnType<typeof getPlaybackInfo>>,
    cancelled: { current: boolean },
    startPositionOverrideSec?: number
  ) => {
    const video = videoRef.current;
    if (!video || !info.stream_url || info.is_interstitial) return;

    currentItemIdRef.current = info.program.media_item_id;
    const startPosition = startPositionOverrideSec ?? (info.seek_position_seconds || 0);
    updateActivePlaybackSession('guide', currentChannelIdRef.current ?? info.channel.id, info, startPosition);

    // Report metrics for this preview playback
    const isEpisode = info.program.content_type === 'episode';
    metricsStart({
      ...getMetricsClientFields(),
      channel_id: currentChannelIdRef.current ?? info.channel.id,
      channel_name: info.channel.name,
      item_id: info.program.media_item_id,
      title: isEpisode ? (info.program.subtitle || info.program.title) : info.program.title,
      series_name: isEpisode ? info.program.title : undefined,
      content_type: info.program.content_type ?? undefined,
    }).catch(() => {});

    // Reset playback progress tracking for the new item
    watchStartRef.current = Date.now();
    progressActivatedRef.current = false;

    let canplayHandler: (() => void) | null = null;
    const removePlayingListeners = () => {
      video.removeEventListener('playing', onFirstPlaying);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('stalled', onWaiting);
      video.removeEventListener('canplay', onCanPlayBuffering);
      if (canplayHandler) {
        video.removeEventListener('canplay', canplayHandler);
        canplayHandler = null;
      }
      if (removePlayingListenersRef.current === removePlayingListeners) {
        removePlayingListenersRef.current = null;
      }
    };

    const onFirstPlaying = () => {
      if (cancelled.current) return;
      removePlayingListeners();
      setIsBuffering(false);
      // iOS can pause if we auto-unmute without a fresh user gesture.
      // Keep muted on autoplay paths; user controls can unmute explicitly.
      if (canRestoreAudioPrefs()) {
        video.muted = mutedRef.current;
        video.volume = isMobile() ? 1.0 : volumeRef.current;
      }
      // Wait briefly so the first frame is painted before we reveal it.
      setTimeout(() => {
        if (!cancelled.current) {
          setVideoReady(true);
        }
      }, PREVIEW_REVEAL_DELAY_MS);
    };

    if (removePlayingListenersRef.current) {
      removePlayingListenersRef.current();
      removePlayingListenersRef.current = null;
    }
    removePlayingListenersRef.current = removePlayingListeners;
    const onWaiting = () => {
      setIsBuffering(true);
    };
    const onCanPlayBuffering = () => {
      setIsBuffering(false);
    };

    if (Hls.isSupported()) {
      const hls = new Hls({
        startPosition,
        maxBufferLength: PREVIEW_STARTUP_MAX_BUFFER_LENGTH,
        maxMaxBufferLength: PREVIEW_STARTUP_MAX_MAX_BUFFER_LENGTH,
        maxBufferSize: 4 * 1000 * 1000,
        // Plex transcode cold-start can take 10-30s; default 10s timeout
        // causes cascading retries that kill in-progress transcodes.
        manifestLoadingTimeOut: 30000,
        fragLoadingMaxRetry: 2,
        manifestLoadingMaxRetry: 2,
        levelLoadingMaxRetry: 2,
        // Faster startup: don't retain back-buffer, tolerate small gaps
        backBufferLength: 0,
        maxBufferHole: 0.5,
        // Use HLS.js-managed subtitle timing for correct sync with Jellyfin HLS
        renderTextTracksNatively: false,
        // Faster startup: prefetch next fragment while current one loads,
        // skip bandwidth test (local network), and assume high bandwidth so
        // HLS.js picks the best quality immediately instead of ramping up.
        startFragPrefetch: true,
        testBandwidth: false,
        abrEwmaDefaultEstimate: 50_000_000,
      });
      hlsRef.current = hls;
      setSharedHls(hls);
      setSharedItemId(info.program.media_item_id);
      setSharedOwner('guide');
      hls.loadSource(info.stream_url);
      hls.attachMedia(video);
      // Only use 'playing' — 'loadeddata' can fire before frames render,
      // causing the overlay to fade over a black/frozen video.
      video.addEventListener('playing', onFirstPlaying);
      video.addEventListener('waiting', onWaiting);
      video.addEventListener('stalled', onWaiting);
      video.addEventListener('canplay', onCanPlayBuffering);
      // Set text track to 'hidden' (activeCues populated but not browser-rendered)
      const setSubtitleTrackMode = (posIdx: number | null) => {
        if (!video.textTracks) return;
        let subtitleTrackCount = 0;
        for (let i = 0; i < video.textTracks.length; i++) {
          const kind = video.textTracks[i]?.kind;
          if (kind === 'subtitles' || kind === 'captions') subtitleTrackCount += 1;
        }
        const wantedOrdinal =
          posIdx !== null && posIdx >= 0
            ? Math.min(posIdx, Math.max(0, subtitleTrackCount - 1))
            : null;
        let ordinal = 0;
        for (let i = 0; i < video.textTracks.length; i++) {
          const track = video.textTracks[i];
          if (track.kind === 'subtitles' || track.kind === 'captions') {
            track.mode = wantedOrdinal !== null && ordinal === wantedOrdinal ? 'hidden' : 'disabled';
            ordinal += 1;
          }
        }
      };
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!cancelled.current) {
          video.muted = true; // iOS: autoplay requires muted
          const beginPlayback = () => {
            if (cancelled.current) return;
            video.play().catch(() => {});
            setIsBuffering(false);
          };
          // Explicitly seek — hls.js startPosition is only a hint and may
          // not be applied if segments haven't been generated yet.
          if (startPosition > 0 && Math.abs(video.currentTime - startPosition) > 1) {
            video.currentTime = startPosition;
            const onSeeked = () => {
              video.removeEventListener('seeked', onSeeked);
              beginPlayback();
            };
            video.addEventListener('seeked', onSeeked);
            // Safety timeout in case seeked never fires (e.g. edge cases)
            setTimeout(() => {
              video.removeEventListener('seeked', onSeeked);
              beginPlayback();
            }, 3000);
          } else {
            beginPlayback();
          }
          const idx = selectedSubtitleIndexRef.current;
          if (hls.subtitleTracks && hls.subtitleTracks.length > 0) {
            hls.subtitleDisplay = idx !== null && idx >= 0;
            hls.subtitleTrack = idx !== null && idx >= 0 && idx < hls.subtitleTracks.length ? idx : -1;
          }
          if (subtitleTimeoutRef.current) clearTimeout(subtitleTimeoutRef.current);
          subtitleTimeoutRef.current = setTimeout(() => setSubtitleTrackMode(idx), 150);
        }
      });
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
        if (cancelled.current) return;
        const idx = selectedSubtitleIndexRef.current;
        if (hls.subtitleTracks && hls.subtitleTracks.length > 0) {
          hls.subtitleDisplay = idx !== null && idx >= 0;
          hls.subtitleTrack = idx !== null && idx >= 0 && idx < hls.subtitleTracks.length ? idx : -1;
        }
        if (subtitleTimeoutRef.current) clearTimeout(subtitleTimeoutRef.current);
        subtitleTimeoutRef.current = setTimeout(() => setSubtitleTrackMode(idx), 150);
      });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal && !cancelled.current) {
          removePlayingListeners();
          setIsBuffering(false);
          setVideoError(formatPlaybackError(data));
          hls.destroy();
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.addEventListener('playing', onFirstPlaying);
      video.addEventListener('waiting', onWaiting);
      video.addEventListener('stalled', onWaiting);
      canplayHandler = () => {
        if (cancelled.current) return;
        if (canplayHandler) {
          video.removeEventListener('canplay', canplayHandler);
          canplayHandler = null;
        }
        video.muted = true; // iOS: autoplay requires muted
        const startPlay = () => {
          if (cancelled.current) return;
          setIsBuffering(false);
          video.play().catch(() => {});
        };
        if (startPosition > 0) {
          video.currentTime = startPosition;
          const onSeeked = () => {
            video.removeEventListener('seeked', onSeeked);
            startPlay();
          };
          video.addEventListener('seeked', onSeeked);
          setTimeout(() => { video.removeEventListener('seeked', onSeeked); startPlay(); }, 3000);
        } else {
          startPlay();
        }
      };
      video.src = info.stream_url;
      video.addEventListener('canplay', canplayHandler);
    }
  }, []);

  // Load preview when channel/program changes (with delay so quick browsing doesn't kick off streams)
  useEffect(() => {
    if (streamingPaused) return;
    if (!channel || !program || program.type === 'interstitial') {
      cleanup();
      setServerAudioTracks([]);
      setSelectedAudioStreamIndex(null);
      setServerSubtitleTracks([]);
      return;
    }

    const video = videoRef.current;
    if (!video) return;

    const itemId = program.media_item_id;
    if (currentItemIdRef.current === itemId) {
      return; // already playing this item
    }
    if (loadingItemIdRef.current === itemId) {
      return; // load already in progress, avoid duplicate request
    }

    // Check if the shared stream is already playing this item
    // (happens when returning from player with handoff — instant transition)
    if (isStreamActive(itemId)) {
      const container = videoContainerRef.current;
      if (container) {
        const video = getVideoElement();
        videoRef.current = video;
        reparentVideo(container);
        video.className = `preview-video ready ${videoFit === 'contain' ? 'preview-video-letterbox' : ''}`;
      }
      setSharedOwner('guide');
      hlsRef.current = getSharedHls();
      currentItemIdRef.current = itemId;
      reconfigureBuffers(3, 8);
      setVideoReady(true);
      setVideoError(null);
      loadingItemIdRef.current = null;
      // Consume handoff so it's not re-processed
      consumePlaybackHandoff('guide', channel.id, itemId);
      // Restore volume
      const vid = videoRef.current;
      if (vid) {
        if (canRestoreAudioPrefs()) {
          vid.muted = mutedRef.current;
          vid.volume = isMobile() ? 1.0 : volumeRef.current;
        }
        // Some browsers may pause media when it is reparented between views.
        // Ensure guide handoff resumes playback instead of showing a frozen frame.
        if (vid.paused) {
          void vid.play().catch(() => {
            vid.muted = true;
            void vid.play().then(() => {
              if (canRestoreAudioPrefs()) {
                vid.muted = mutedRef.current;
                vid.volume = isMobile() ? 1.0 : volumeRef.current;
              }
            }).catch(() => {});
          });
        }
      }
      return;
    }

    cleanup();
    const cancelled = { current: false };

    // Start fetching playback info immediately (in parallel with debounce timer)
    // so the Jellyfin transcode session begins warming up while we wait.
    const handoff = consumePlaybackHandoff('guide', channel.id, itemId);
    const prefetchPromise = handoff ? null : getPlaybackInfo(channel.id).catch(() => null);

    const loadPreview = async (retryAttempt = 0) => {
      if (cancelled.current) return;
      loadingItemIdRef.current = itemId;
      try {
        if (handoff) {
          setServerAudioTracks(handoff.info.audio_tracks ?? []);
          setSelectedAudioStreamIndex(handoff.info.audio_stream_index ?? null);
          setServerSubtitleTracks(handoff.info.subtitle_tracks ?? []);
          const subtitleTracks = handoff.info.subtitle_tracks ?? [];
          const preferredSub =
            handoff.info.subtitle_index !== undefined ? handoff.info.subtitle_index : subtitleIndexPrefRef.current;
          const initialSub =
            preferredSub !== null && preferredSub >= 0 && preferredSub < subtitleTracks.length
              ? preferredSub
              : null;
          setSelectedSubtitleIndex(initialSub);
          selectedSubtitleIndexRef.current = initialSub;
          loadStreamWithInfo(handoff.info, cancelled, handoff.positionSec);
          loadingItemIdRef.current = null;
          return;
        }

        // Use pre-fetched result on first attempt, fresh call on retries
        const info = retryAttempt === 0
          ? await prefetchPromise
          : await getPlaybackInfo(channel.id).catch(() => null);
        if (cancelled.current) return;
        if (!info || !info.stream_url || info.is_interstitial) {
          // Retry up to 3 times with increasing delay — handles cases where
          // the server is still booting (schedule not ready) on first load.
          if (retryAttempt < 3) {
            const delay = (retryAttempt + 1) * 2000;
            console.log(`[Preview] Playback info unavailable, retrying in ${delay}ms (attempt ${retryAttempt + 1}/3)`);
            loadingItemIdRef.current = null;
            retryTimerId = window.setTimeout(() => loadPreview(retryAttempt + 1), delay);
            return;
          }
          loadingItemIdRef.current = null;
          return;
        }

        setServerAudioTracks(info.audio_tracks ?? []);
        setSelectedAudioStreamIndex(info.audio_stream_index ?? null);
        setServerSubtitleTracks(info.subtitle_tracks ?? []);
        const subtitleTracks = info.subtitle_tracks ?? [];
        const preferredSub =
          info.subtitle_index !== undefined ? info.subtitle_index : subtitleIndexPrefRef.current;
        const initialSub =
          preferredSub !== null && preferredSub >= 0 && preferredSub < subtitleTracks.length
            ? preferredSub
            : null;
        setSelectedSubtitleIndex(initialSub);
        selectedSubtitleIndexRef.current = initialSub;
        if (info.subtitle_index !== undefined) {
          setSubtitleIndexPref(initialSub);
        }
        loadStreamWithInfo(info, cancelled);
        loadingItemIdRef.current = null;
      } catch (err) {
        if (!cancelled.current) {
          setVideoError(formatPlaybackError(err instanceof Error ? err : String(err)));
          loadingItemIdRef.current = null;
        }
      }
    };

    let retryTimerId: number | undefined;
    const timer = setTimeout(loadPreview, PREVIEW_STREAM_DELAY_MS);
    return () => {
      cancelled.current = true;
      loadingItemIdRef.current = null;
      clearTimeout(timer);
      if (retryTimerId != null) clearTimeout(retryTimerId);
      // If the prefetch resolved but was never used (user navigated away before
      // debounce fired), stop the orphaned session so the server can free FFmpeg.
      if (prefetchPromise) {
        prefetchPromise.then((info) => {
          if (info && info.stream_url && info.program?.media_item_id) {
            // Still on screen: the player took it over, or only the video fit changed.
            // Stopping it here makes the media server restart mid-stream and freezes playback.
            if (isPlayingStream(info.stream_url)) return;
            // Extract playSessionId from stream URL so we only stop THIS specific
            // session, not a newer one created by the Player for the same item.
            const psMatch = info.stream_url.match(/[?&]playSessionId=([^&]+)/);
            const psId = psMatch ? psMatch[1] : undefined;
            stopPlayback(info.program.media_item_id, psId).catch(() => {});
          }
        });
      }
    };
  }, [channel?.id, program?.media_item_id, cleanup, streamingPaused, loadStreamWithInfo, videoFit, isIOSDevice, retryCount]);

  // Playback progress reporting to Jellyfin (after 5 min watch threshold)
  useEffect(() => {
    const WATCH_THRESHOLD_MS = 5 * 60 * 1000;  // 5 minutes
    const REPORT_INTERVAL_MS = 30 * 1000;       // every 30 seconds

    progressIntervalRef.current = setInterval(() => {
      const video = videoRef.current;
      const itemId = currentItemIdRef.current;
      if (!video || !itemId || video.paused) return;

      const watchedMs = Date.now() - watchStartRef.current;
      if (watchedMs >= WATCH_THRESHOLD_MS) {
        if (!progressActivatedRef.current) {
          progressActivatedRef.current = true;
          console.log(`[Preview] 5-min watch threshold reached for ${itemId}, starting progress reports`);
        }
        const positionMs = Math.round(video.currentTime * 1000);
        updatePlaybackPosition('guide', itemId, positionMs / 1000);
        reportPlaybackProgress(itemId, positionMs).catch(() => {});
      }
    }, REPORT_INTERVAL_MS);

    return () => {
      if (progressIntervalRef.current) {
        clearInterval(progressIntervalRef.current);
        progressIntervalRef.current = null;
      }
    };
  }, []);

  // Switch audio track: save as preferred language, refetch with audioStreamIndex, reload stream
  const handleSelectServerAudioTrack = useCallback(async (index: number) => {
    if (!channel) return;
    const track = serverAudioTracks.find((t) => t.index === index);
    if (track) {
      updateSettings({ preferred_audio_language: track.language }).catch(() => {});
    }
    setSelectedAudioStreamIndex(index);
    setShowAudioMoreMenu(false);
    cleanup();
    try {
      const info = await getPlaybackInfo(channel.id, { audioStreamIndex: index });
      if (!info.stream_url || info.is_interstitial) return;
      const video = videoRef.current;
      if (!video) return;
      loadStreamWithInfo(info, { current: false });
    } catch (err) {
      setVideoError(formatPlaybackError(err instanceof Error ? err : 'Audio track switch failed'));
    }
  }, [channel, serverAudioTracks, cleanup, loadStreamWithInfo]);

  // Helper to apply subtitle to hls.js and native text tracks
  const applySubtitleTrack = useCallback((positionIndex: number | null) => {
    const hls = hlsRef.current;
    const video = videoRef.current;
    if (hls && hls.subtitleTracks && hls.subtitleTracks.length > 0) {
      hls.subtitleDisplay = positionIndex !== null && positionIndex >= 0;
      hls.subtitleTrack = positionIndex !== null && positionIndex >= 0 && positionIndex < hls.subtitleTracks.length ? positionIndex : -1;
    }
    // Also set native text track mode for browser rendering
    if (video && video.textTracks) {
      let subtitleTrackCount = 0;
      for (let i = 0; i < video.textTracks.length; i++) {
        const kind = video.textTracks[i]?.kind;
        if (kind === 'subtitles' || kind === 'captions') subtitleTrackCount += 1;
      }
      const wantedSubtitleOrdinal =
        positionIndex !== null && positionIndex >= 0 && subtitleTrackCount > 0
          ? Math.min(positionIndex, subtitleTrackCount - 1)
          : null;
      let subtitleOrdinal = 0;
      for (let i = 0; i < video.textTracks.length; i++) {
        const track = video.textTracks[i];
        if (track.kind === 'subtitles' || track.kind === 'captions') {
          track.mode = wantedSubtitleOrdinal !== null && subtitleOrdinal === wantedSubtitleOrdinal ? 'showing' : 'hidden';
          subtitleOrdinal += 1;
        }
      }
    }
  }, []);

  // Poll active subtitle cues from hidden text tracks and render in our overlay
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const pollCues = () => {
      if (selectedSubtitleIndexRef.current === null || selectedSubtitleIndexRef.current < 0) {
        if (activeCueRef.current !== '') {
          activeCueRef.current = '';
          setActiveCueText('');
        }
        return;
      }
      const cueTexts: string[] = [];
      for (let i = 0; i < video.textTracks.length; i++) {
        const track = video.textTracks[i];
        if ((track.kind === 'subtitles' || track.kind === 'captions') && track.mode === 'hidden' && track.activeCues) {
          for (let j = 0; j < track.activeCues.length; j++) {
            const cue = track.activeCues[j] as VTTCue;
            if (cue.text) cueTexts.push(cue.text);
          }
        }
      }
      const joined = cueTexts.join('\n');
      if (joined !== activeCueRef.current) {
        activeCueRef.current = joined;
        setActiveCueText(joined);
      }
    };
    const id = setInterval(pollCues, 250);
    return () => clearInterval(id);
  }, []);

  const handleSelectSubtitleTrack = useCallback(async (positionIndex: number | null) => {
    if (!channel) return;
    setSelectedSubtitleIndex(positionIndex);
    selectedSubtitleIndexRef.current = positionIndex;
    // Clear cues when turning off
    if (positionIndex === null || positionIndex < 0) {
      activeCueRef.current = '';
      setActiveCueText('');
    }
    setSubtitleIndexPref(positionIndex);
    setShowAudioMoreMenu(false);
    cleanup();
    try {
      await updateSettings({ preferred_subtitle_index: positionIndex });
      const info = await getPlaybackInfo(channel.id);
      if (!info.stream_url || info.is_interstitial) return;
      setServerSubtitleTracks(info.subtitle_tracks ?? []);
      loadStreamWithInfo(info, { current: false });
    } catch (err) {
      setVideoError(formatPlaybackError(err instanceof Error ? err : 'Subtitle switch failed'));
    }
  }, [channel, cleanup, loadStreamWithInfo]);

  // When channel/program changes: show overlay
  useEffect(() => {
    if (!channel || !program) return;
    setOverlayVisible(true);
    lastTapTimeRef.current = 0; // Reset so first tap after channel change isn't mistaken for double-tap
  }, [channel?.id, program?.media_item_id, program?.type]);

  // Auto-hide metadata overlay whenever it is visible.
  // Always schedule the timer even in classic mode: on small screens the CSS
  // reverts classic to a modern-style overlay, but isClassic remains true in JS
  // which previously prevented the timer from being set, leaving the overlay
  // permanently visible on mobile.  On desktop classic, the CSS forces
  // `opacity: 1 !important` so hiding has no visual effect — safe either way.
  useEffect(() => {
    if (!overlayVisible) return;
    if (overlayHideTimerRef.current) {
      clearTimeout(overlayHideTimerRef.current);
      overlayHideTimerRef.current = null;
    }
    overlayHideTimerRef.current = setTimeout(() => {
      overlayHideTimerRef.current = null;
      setOverlayVisible(false);
      setMenuVisible(false);
    }, OVERLAY_VISIBLE_MS);
    return () => {
      if (overlayHideTimerRef.current) {
        clearTimeout(overlayHideTimerRef.current);
        overlayHideTimerRef.current = null;
      }
    };
  }, [overlayVisible]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (overlayHideTimerRef.current) clearTimeout(overlayHideTimerRef.current);
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      cleanup();
    };
  }, [cleanup]);

  // Reparent shared video into this panel's container and update classes
  useEffect(() => {
    const container = videoContainerRef.current;
    if (!container || streamingPaused) return;
    const video = getVideoElement();
    videoRef.current = video;
    reparentVideo(container);
    video.className = `preview-video ${videoReady ? 'ready' : ''} ${videoFit === 'contain' ? 'preview-video-letterbox' : ''}`;
  }, [streamingPaused, videoReady, videoFit]);

  // When streaming is paused (player opens or settings opens), release local refs
  // but keep the shared stream alive so Player can take it over instantly.
  useEffect(() => {
    if (streamingPaused) {
      if (removePlayingListenersRef.current) {
        removePlayingListenersRef.current();
        removePlayingListenersRef.current = null;
      }
      hlsRef.current = null;
      if (progressIntervalRef.current) {
        clearInterval(progressIntervalRef.current);
        progressIntervalRef.current = null;
      }
      currentItemIdRef.current = null;
      loadingItemIdRef.current = null;
      progressActivatedRef.current = false;
      setVideoReady(false);
      setVideoError(null);
      setIsBuffering(false);
  
    }
  }, [streamingPaused]);

  const swipe = useSwipe({ onSwipeUp, onSwipeDown, enabled: !showAudioMoreMenu });

  const scheduleOverlayHide = useCallback(() => {
    if (overlayHideTimerRef.current) {
      clearTimeout(overlayHideTimerRef.current);
      overlayHideTimerRef.current = null;
    }
    overlayHideTimerRef.current = setTimeout(() => {
      overlayHideTimerRef.current = null;
      setOverlayVisible(false);
      setMenuVisible(false);
    }, OVERLAY_VISIBLE_MS);
  }, []);

  const openPlayer = useCallback(() => {
    const itemId = currentItemIdRef.current;
    if (channel && itemId) {
      requestPlaybackHandoff('guide', 'player', channel.id, itemId, videoRef.current?.currentTime ?? 0);
    }
    onTune?.();
  }, [channel, onTune]);

  const handlePreviewTap = useCallback(
    (e: React.MouseEvent | React.KeyboardEvent) => {
      if (!channel || !program) return;
      if ('key' in e && e.key !== 'Enter' && e.key !== ' ') return;
      if ('target' in e && e.target instanceof Node) {
        const target = e.target as HTMLElement;
        if (target.closest('button') || target.closest('input') || target.closest('.preview-audio-more-menu')) return;
      }

      const now = Date.now();

      // Double-tap: open the player
      if (now - lastTapTimeRef.current <= DOUBLE_TAP_MS) {
        // Cancel pending single-tap action
        if (singleTapTimerRef.current) {
          clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        lastTapTimeRef.current = 0;
        openPlayer();
        return;
      }

      // First tap: defer the single-tap action to distinguish from double-tap
      lastTapTimeRef.current = now;
      if (singleTapTimerRef.current) {
        clearTimeout(singleTapTimerRef.current);
      }
      singleTapTimerRef.current = setTimeout(() => {
        singleTapTimerRef.current = null;
        // Single tap: toggle the menu, and the info overlay with it
        if (menuVisible) {
          if (overlayHideTimerRef.current) {
            clearTimeout(overlayHideTimerRef.current);
            overlayHideTimerRef.current = null;
          }
          setOverlayVisible(false);
          setMenuVisible(false);
        } else {
          setOverlayVisible(true);
          setMenuVisible(true);
          scheduleOverlayHide();
        }
      }, DOUBLE_TAP_MS);
    },
    [channel, program, menuVisible, openPlayer, scheduleOverlayHide]
  );

  if (!channel) {
    return (
      <div className="preview-panel">
        <div className="preview-logo">
          <div className="preview-logo-text">PREVUE</div>
          <div className="preview-logo-sub">CHANNEL GUIDE</div>
        </div>
      </div>
    );
  }

  // 'M' key triggers "What Did I Miss" in guide preview
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if ((e.key === 'm' || e.key === 'M') && videoReady) {
        e.preventDefault();
        setCatchUpTrigger(true);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [videoReady]);

  const showVideo = program && program.type !== 'interstitial';
  const artworkSources = program ? getPreviewArtworkSources(program) : [];

  const audioMenuSections = (
    <>
      {!mobile && (
        <div className="preview-audio-more-section">
          <div className="preview-audio-more-section-title">VOLUME</div>
          <div className="preview-audio-more-volume-row">
            <button
              className={`preview-audio-more-mute ${muted ? 'muted' : ''}`}
              onClick={(e) => { e.stopPropagation(); toggleMute(); }}
              title={muted ? 'Unmute' : 'Mute'}
            >
              {muted || volume === 0 ? '⊘' : '♫'}
            </button>
            <input
              type="range"
              className="preview-audio-more-slider"
              min="0"
              max="1"
              step="0.05"
              value={muted ? 0 : volume}
              onChange={(e) => {
                e.stopPropagation();
                setVolume(parseFloat(e.target.value));
              }}
              onClick={(e) => e.stopPropagation()}
              style={{ '--volume-fill': `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}
            />
          </div>
        </div>
      )}
      {serverAudioTracks.length >= 1 && (
        <div className="preview-audio-more-section">
          <div className="preview-audio-more-section-title">AUDIO TRACK</div>
          {serverAudioTracks.map((track) => (
            <button
              key={track.index}
              className={`preview-audio-more-option ${selectedAudioStreamIndex === track.index || (selectedAudioStreamIndex === null && track.index === serverAudioTracks[0]?.index) ? 'active' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                handleSelectServerAudioTrack(track.index);
              }}
            >
              <span className="preview-audio-more-option-label">{formatAudioTrackNameFromServer(track)}</span>
              <span className="preview-audio-more-option-lang">{(track.language || 'und').toUpperCase()}</span>
            </button>
          ))}
        </div>
      )}
      <div className="preview-audio-more-section">
        <div className="preview-audio-more-section-title">SUBTITLES</div>
        <button
          className={`preview-audio-more-option ${selectedSubtitleIndex === null ? 'active' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            handleSelectSubtitleTrack(null);
          }}
        >
          <span className="preview-audio-more-option-label">Off</span>
        </button>
        {serverSubtitleTracks.length === 0 ? (
          <div className="preview-audio-more-option preview-audio-more-option-empty">No subtitles available</div>
        ) : (
          serverSubtitleTracks.map((track, positionIndex) => (
            <button
              key={track.index}
              className={`preview-audio-more-option ${selectedSubtitleIndex === positionIndex ? 'active' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                handleSelectSubtitleTrack(positionIndex);
              }}
            >
              <span className="preview-audio-more-option-label">{formatSubtitleTrackNameFromServer(track)}</span>
              <span className="preview-audio-more-option-lang">{(track.language || 'und').toUpperCase()}</span>
            </button>
          ))
        )}
      </div>
    </>
  );

  return (
    <div
      className={`preview-panel ${onTune ? 'preview-panel-clickable' : ''} ${isClassic ? 'preview-panel-classic' : ''} ${previewStyle === 'classic-left' ? 'preview-panel-classic-left' : ''}`}
      onClick={handlePreviewTap}
      role={onTune ? 'button' : undefined}
      tabIndex={onTune ? 0 : undefined}
      onKeyDown={onTune ? handlePreviewTap : undefined}
      onTouchStart={swipe.onTouchStart}
      onTouchEnd={swipe.onTouchEnd}
    >
      <NotificationScope>
      {/* Video fills entire panel — shared video element is reparented here */}
      <div className="preview-video-container">
        {showVideo && (
          <div ref={videoContainerRef} className="preview-video-host" />
        )}
        {/* Custom subtitle overlay */}
        {showVideo && activeCueText && (
          <div className="preview-subtitle-overlay">
            {activeCueText.split('\n').map((line, i) => (
              <span key={i}>{line}{i < activeCueText.split('\n').length - 1 && <br />}</span>
            ))}
          </div>
        )}
        {/* Interstitial screen when in a gap between programs */}
        {program && program.type === 'interstitial' && channel && (
          <InterstitialScreen
            key={channel.id}
            channel={channel}
            program={program}
            nextProgram={channel.next_program ?? null}
          />
        )}
        {/* Loading overlay (same as full-screen player): banner in background + TUNING text */}
        {!videoReady && !videoError && program && program.type !== 'interstitial' && (
          <div className="preview-loading" key={program.media_item_id}>
            {artworkSources.length > 0 ? (
              <img
                className="preview-loading-banner"
                src={artworkSources[0] ?? ''}
                data-fallback-index="0"
                alt=""
                onError={(e) => {
                  applyArtworkFallback(e.currentTarget, artworkSources);
                }}
              />
            ) : (
              <div className="preview-loading-banner preview-loading-banner-fallback" />
            )}
            <div className="tuning-indicator">
              <div className="tuning-loader" />
              <div className="preview-loading-text">TUNING</div>
            </div>
          </div>
        )}
        {/* Buffering overlay — semi-transparent so frozen video is still visible */}
        {videoReady && isBuffering && !videoError && program && (
          <div className="preview-buffering-overlay">
            <div className="preview-buffering-badge">
              <div className="preview-buffering-spinner" />
              <span className="preview-buffering-badge-text">BUFFERING</span>
            </div>
          </div>
        )}
      </div>
      {/* Notification overlays — rendered outside video container so they layer above preview-overlay */}
      {program && program.type !== 'interstitial' && videoReady && (
        <PromoOverlay
          currentProgram={program}
          upcomingPrograms={upcomingPrograms}
          isInterstitial={false}
          enabled={promoOverlayEnabled}
          startingSoonEnabled={startingSoonEnabled}
          featureEnabled={featureEnabled}
          creditsVisible={false}
          scheduleByChannel={scheduleByChannel}
          channels={allChannels}
          currentChannelId={channel.id}
          onTuneChannel={onSelectChannel}
        />
      )}
      {program && program.type !== 'interstitial' && (
        <IconicSceneOverlay
          program={program}
          hidden={false}
        />
      )}
      {program && program.type !== 'interstitial' && channel && videoReady && (
        <CatchUpOverlay
          program={program}
          channelId={channel.id}
          manualTrigger={catchUpTrigger}
          onManualTriggerConsumed={() => setCatchUpTrigger(false)}
        />
      )}
      </NotificationScope>
      {/* Info overlay on top of video — fades out after 5s; tap to show, tap again within 5s to tune */}
      <div
        className={`preview-overlay ${overlayVisible ? 'preview-overlay-visible' : 'preview-overlay-hidden'}`}
        aria-hidden={!overlayVisible}
        style={videoError ? { pointerEvents: 'none' } : undefined}
      >
        <div className="preview-info">
          {!mobile && (
            <div className="preview-channel-badge">
              <span className="preview-channel-num" style={{ fontSize: previewFontSizes.channelNum }}>CH {channel.number}</span>
              <span className="preview-channel-name" style={{ fontSize: previewFontSizes.channelName }}>{channel.name}</span>
            </div>
          )}
          {program && (
            <>
              <div className={`preview-title ${program.title.length > 20 ? 'preview-title-long' : ''}`} style={{ fontSize: previewFontSizes.title }}>{program.title}</div>
              {!mobile && program.community_rating != null && program.community_rating > 0 && program.rating_image?.includes('rottentomatoes') && (
                <div className="preview-tomato-row" style={{ fontSize: previewFontSizes.year }}>
                  <span className={`preview-tomato-badge ${program.rating_image.includes('.ripe') || program.rating_image.includes('.certified_fresh') ? 'preview-tomato-fresh' : 'preview-tomato-rotten'}`}>
                    {program.rating_image.includes('.ripe') || program.rating_image.includes('.certified_fresh') ? '🍅' : '🪣'} {Math.round(program.community_rating * 10)}%
                  </span>
                  {program.audience_rating != null && program.audience_rating > 0 && program.audience_rating_image?.includes('rottentomatoes') && (
                    <span className="preview-tomato-audience">
                      🍿 {Math.round(program.audience_rating * 10)}%
                    </span>
                  )}
                </div>
              )}
              {!mobile && program.subtitle && (
                <div className="preview-subtitle" style={{ fontSize: previewFontSizes.subtitle }}>{program.subtitle}</div>
              )}
              {!mobile && (
                <div className="preview-meta">
                  {program.year && <span className="preview-year" style={{ fontSize: previewFontSizes.year }}>{program.year}</span>}
                  {program.rating && <span className="preview-rating" style={{ fontSize: previewFontSizes.rating }}>{program.rating}</span>}
                  {program.resolution && <span className="preview-resolution" style={{ fontSize: previewFontSizes.rating }}>{program.resolution}</span>}
                  {program.duration_ms > 0 && <span className="preview-runtime" style={{ fontSize: previewFontSizes.year }}>{formatRuntime(program.duration_ms)}</span>}
                </div>
              )}
              {!mobile && program.genres && program.genres.length > 0 && (
                <div className="preview-genres" style={{ fontSize: previewFontSizes.year }}>{program.genres.join(' · ')}</div>
              )}
              {soft && !mobile && program.type === 'program' && (
                <div className="preview-route">
                  <div><b>{formatTime(program.start_time, 'numeric')}</b>Started</div>
                  <div className="preview-route-line" style={{ '--progress': `${getProgress(program, currentTime)}%` } as React.CSSProperties}>
                    <span><FilmSlateIcon size={19} weight="bold" /></span>
                  </div>
                  <div><b>{formatTime(program.end_time, 'numeric')}</b>Ends</div>
                </div>
              )}
              <div className="preview-time" style={{ fontSize: previewFontSizes.time }}>
                {formatTime(program.start_time)} - {formatTime(program.end_time)}
              </div>
              {!mobile && program.description && (
                <div className="preview-description" style={{ fontSize: previewFontSizes.year }}>{program.description}</div>
              )}
              {program.type === 'program' && (
                <div className="preview-progress">
                  <div
                    className="preview-progress-bar"
                    style={{ width: `${getProgress(program, currentTime)}%` }}
                  />
                </div>
              )}
            </>
          )}
        </div>
        <div className="preview-right">
          {/* Mute / Unmute toggle */}
          <button
            type="button"
            className={`preview-mute-btn ${muted ? 'preview-mute-btn-muted' : ''}`}
            onClick={(e) => { e.stopPropagation(); toggleMute(); }}
            title={muted ? 'Unmute' : 'Mute'}
            aria-label={muted ? 'Unmute' : 'Mute'}
          >
            {muted ? <SpeakerSlashIcon size={22} weight="bold" /> : <SpeakerHighIcon size={22} weight="bold" />}
          </button>
          {/* Audio & subtitle settings menu */}
          <div
            className={`preview-audio-more-wrap ${showAudioMoreMenu && !useBottomSheet ? 'preview-audio-more-wrap-open' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              if (showAudioMoreMenu && e.target === e.currentTarget) setShowAudioMoreMenu(false);
            }}
          >
            <button
              className={`preview-audio-more-btn ${showAudioMoreMenu ? 'open' : ''}`}
              onClick={(e) => { e.stopPropagation(); setShowAudioMoreMenu(prev => !prev); }}
              title="Audio"
            >
              <ClosedCaptioningIcon size={32} />
            </button>
            {showAudioMoreMenu && !useBottomSheet && (
              <div className="preview-audio-more-menu">
                {audioMenuSections}
              </div>
            )}
          </div>
          {showAudioMoreMenu && useBottomSheet && createPortal(
            <div
              className="preview-audio-more-wrap preview-audio-more-wrap-open"
              onClick={(e) => { if (e.target === e.currentTarget) setShowAudioMoreMenu(false); }}
            >
              <div className="preview-audio-more-menu">
                <div className="preview-audio-sheet-handle" />
                {audioMenuSections}
              </div>
            </div>,
            document.body
          )}
          {/* Letterbox / Fill toggle — hidden on mobile to reduce clutter */}
          {!mobile && (
            <button
              type="button"
              className="preview-fit-btn"
              onClick={(e) => { e.stopPropagation(); toggleVideoFit(); }}
              title={videoFit === 'contain' ? 'Fill (crop to fill)' : 'Letterbox (fit entire video)'}
              aria-label={videoFit === 'contain' ? 'Switch to fill' : 'Switch to letterbox'}
            >
              {videoFit === 'contain' ? <ArrowsOutSimpleIcon size={20} weight="bold" /> : <ArrowsInSimpleIcon size={20} weight="bold" />}
            </button>
          )}
          {soft && !mobile && onTune && program && (
            <button
              type="button"
              className="preview-watch-btn"
              onClick={(e) => { e.stopPropagation(); openPlayer(); }}
            >
              Watch full screen
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function formatTime(isoStr: string, hour: '2-digit' | 'numeric' = '2-digit'): string {
  return new Date(isoStr).toLocaleTimeString([], { hour, minute: '2-digit' });
}

function getProgress(program: ScheduleProgram, now: Date): number {
  const start = new Date(program.start_time).getTime();
  const end = new Date(program.end_time).getTime();
  const current = now.getTime();
  if (current <= start) return 0;
  if (current >= end) return 100;
  return ((current - start) / (end - start)) * 100;
}

function getPreviewArtworkSources(program: ScheduleProgram): string[] {
  const candidates = [
    program.backdrop_url,
    program.guide_url || (program.media_item_id ? `/api/images/${program.media_item_id}/Guide` : null),
    program.thumbnail_url,
    program.banner_url,
  ];
  // Request high-res artwork for the tuning overlay
  return candidates
    .filter((value): value is string => Boolean(value))
    .map(url => url + (url.includes('?') ? '&' : '?') + 'maxWidth=1280');
}

function applyArtworkFallback(img: HTMLImageElement, sources: string[]): void {
  const currentIndex = Number.parseInt(img.dataset.fallbackIndex ?? '0', 10);
  const nextIndex = Number.isFinite(currentIndex) ? currentIndex + 1 : 1;
  if (nextIndex < sources.length) {
    img.dataset.fallbackIndex = String(nextIndex);
    img.src = sources[nextIndex] ?? '';
    return;
  }
  img.style.display = 'none';
}
