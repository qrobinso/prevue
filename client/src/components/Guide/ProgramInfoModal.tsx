import { useEffect, useState, useRef } from 'react';
import type { Channel, ScheduleProgram } from '../../types';
import { getProgramDetails } from '../../services/api';
import type { ProgramDetails } from '../../services/api';
import { X, CaretLeft, Clock, FilmSlate, Monitor, SpeakerHigh, SpeakerSlash } from '@phosphor-icons/react';
import { useNavLayer, moveFocus } from '../../navigation';
import { useUiStyle } from '../../hooks/useApplyTheme';
import { useVolume } from '../../hooks/useVolume';
import { formatRuntime } from '../../utils/formatRuntime';
import './Guide.css';

function formatRTRating(rating: number): string {
  return `${Math.round(rating * 10)}%`;
}

function isRottenTomatoes(imageKey?: string): boolean {
  return !!imageKey?.includes('rottentomatoes');
}

function isFresh(ratingImage?: string): boolean {
  return !!ratingImage && (ratingImage.includes('.ripe') || ratingImage.includes('.certified_fresh'));
}

function isUpright(audienceRatingImage?: string): boolean {
  return !!audienceRatingImage?.includes('.upright');
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
}

function formatDuration(ms: number): string {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function formatMinutes(m: number): string {
  const h = Math.floor(m / 60);
  const min = Math.round(m % 60);
  return h > 0 ? `${h}:${min.toString().padStart(2, '0')}` : `${min}m`;
}

interface ProgramInfoModalProps {
  channel: Channel;
  program: ScheduleProgram;
  onClose: () => void;
  /** Open the player on this program (Soft style, while it is airing) */
  onWatch?: () => void;
}

export default function ProgramInfoModal({ channel, program, onClose, onWatch }: ProgramInfoModalProps) {
  const [details, setDetails] = useState<ProgramDetails | null>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const soft = useUiStyle()[0] === 'soft';
  const { muted, toggleMute } = useVolume();

  // Keeps "Ends in" current while the soft layout is open
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (program.media_item_id) {
      getProgramDetails(program.media_item_id).then(setDetails);
    } else {
      setDetails({ overview: null });
    }
  }, [program.media_item_id]);

  // Navigation layer — handles Escape, focus save/restore
  useNavLayer('program-info', modalRef, onClose, {
    onArrow: (dir) =>
      soft && !!modalRef.current &&
      moveFocus(modalRef.current, dir === 'down' || dir === 'right' ? 'next' : 'prev'),
  });

  const start = formatTime(program.start_time);
  const end = formatTime(program.end_time);
  const duration = formatDuration(program.duration_ms);

  const iconicScenes = program.iconic_scenes && program.iconic_scenes.length > 0 && (
    <div className="program-info-iconic">
      <h4 className="program-info-iconic-title">ICONIC SCENES</h4>
      <ul className="program-info-iconic-list">
        {program.iconic_scenes.map((scene, i) => (
          <li key={i} className="program-info-iconic-item">
            <span className="program-info-iconic-time">
              {formatMinutes(scene.timestamp_minutes)}–{formatMinutes(scene.end_minutes)}
            </span>
            <span className="program-info-iconic-name">{scene.name}</span>
            <span className="program-info-iconic-why">{scene.why}</span>
          </li>
        ))}
      </ul>
    </div>
  );

  if (soft) {
    const startMs = new Date(program.start_time).getTime();
    const endMs = new Date(program.end_time).getTime();
    const airing = startMs <= nowMs && nowMs < endMs;
    const tiles = [
      ...(details?.genres ?? program.genres ?? []).slice(0, 2).map(label => ({ label, Icon: FilmSlate })),
      ...(program.resolution ? [{ label: program.resolution, Icon: Monitor }] : []),
    ];
    return (
      <div
        className="program-info-backdrop"
        onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="program-info-title"
      >
        <div className="program-info-modal soft-info" ref={modalRef}>
          <div className="soft-info-hero">
            <div className="soft-info-art">
              {program.media_item_id && (
                <img
                  src={`/api/images/${program.media_item_id}/Primary?maxWidth=800`}
                  alt=""
                  onError={(e) => { e.currentTarget.style.display = 'none'; }}
                />
              )}
            </div>
            <button type="button" className="soft-round-btn soft-glass" onClick={onClose} aria-label="Back to the guide">
              <CaretLeft size={22} weight="bold" />
            </button>
            <div className="soft-info-heading">
              <div>CH {channel.number} · {channel.name}</div>
              <h2 id="program-info-title" className={program.title.length > 20 ? 'soft-info-title-long' : ''}>{program.title}</h2>
            </div>
            {airing && (
              <button type="button" className="soft-info-mute" onClick={toggleMute} aria-label={muted ? 'Unmute' : 'Mute'}>
                {muted ? <SpeakerSlash size={32} weight="bold" /> : <SpeakerHigh size={32} weight="bold" />}
              </button>
            )}
          </div>
          <div className="soft-info-body">
            <div className="soft-chips">
              {program.year != null && <span>{program.year}</span>}
              {program.rating && <span>{program.rating}</span>}
              <span><Clock size={17} weight="bold" />{formatRuntime(program.duration_ms)}</span>
              {details?.communityRating != null && isRottenTomatoes(details.ratingImage) && (
                <span>{isFresh(details.ratingImage) ? '🍅' : '🪣'} {formatRTRating(details.communityRating)}</span>
              )}
              {details?.audienceRating != null && isRottenTomatoes(details.audienceRatingImage) && (
                <span>🍿 {formatRTRating(details.audienceRating)}</span>
              )}
            </div>
            {program.subtitle && <div className="soft-info-subtitle">{program.subtitle}</div>}
            {(details?.overview ?? program.description) && <p>{details?.overview ?? program.description}</p>}
            {tiles.length > 0 && (
              <div className="soft-info-tiles">
                {tiles.map(({ label, Icon }) => (
                  <div key={label}><Icon size={24} weight="bold" /><span>{label}</span></div>
                ))}
              </div>
            )}
            {iconicScenes}
          </div>
          <div className="soft-info-footer">
            <div>
              {airing ? 'Ends in' : nowMs < startMs ? `Starts at ${start}` : 'Ended at'}
              <b>{airing ? formatRuntime(endMs - nowMs) : nowMs < startMs ? `in ${formatRuntime(startMs - nowMs)}` : end}</b>
            </div>
            {airing && onWatch && (
              <button type="button" className="soft-cta" onClick={onWatch}>Watch now</button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="program-info-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="program-info-title"
    >
      <div className="program-info-modal" ref={modalRef} onClick={(e) => e.stopPropagation()}>
        <div className="program-info-header">
          <h2 id="program-info-title" className="program-info-title">{program.title}</h2>
          <button
            type="button"
            className="program-info-close"
            onClick={onClose}
            title="Close"
            aria-label="Close"
          >
            <X size={18} weight="bold" />
          </button>
        </div>
        <div className="program-info-body">
          <div className="program-info-channel">
            <span className="program-info-channel-num">CH {channel.number}</span>
            <span className="program-info-channel-name">{channel.name}</span>
          </div>
          {program.subtitle && (
            <div className="program-info-subtitle">{program.subtitle}</div>
          )}
          <div className="program-info-meta-row">
            {program.year != null && (
              <span className="program-info-year">{program.year}</span>
            )}
            {program.rating && (
              <span className="program-info-rating">{program.rating}</span>
            )}
            {details?.communityRating != null && isRottenTomatoes(details.ratingImage) && (
              <span className="program-info-rt-critic" title={isFresh(details.ratingImage) ? 'Fresh' : 'Rotten'}>
                {isFresh(details.ratingImage) ? '🍅' : '🪣'} {formatRTRating(details.communityRating)}
              </span>
            )}
            {details?.audienceRating != null && isRottenTomatoes(details.audienceRatingImage) && (
              <span className="program-info-rt-audience" title={isUpright(details.audienceRatingImage) ? 'Liked it' : 'Disliked it'}>
                🍿 {formatRTRating(details.audienceRating)}
              </span>
            )}
            {details?.genres && details.genres.length > 0 && (
              <span className="program-info-genres">{details.genres.join(' · ')}</span>
            )}
          </div>
          <div className="program-info-time-row">
            <span>{start} – {end}</span>
            <span className="program-info-duration">{duration}</span>
          </div>
          {details?.overview && (
            <div className="program-info-overview">{details.overview}</div>
          )}
          {iconicScenes}
        </div>
      </div>
    </div>
  );
}
