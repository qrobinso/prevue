import { useMemo, useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { X, CaretLeft, MagnifyingGlass, User, Sparkle } from '@phosphor-icons/react';
import type { ScheduleProgram } from '../../types';
import type { ChannelWithProgram } from '../../services/api';
import {
  applyGuideFilter,
  findCurrentProgram,
  getAvailableFilters,
  countFilterMatches,
  type GuideFilterId,
} from './guideFilterUtils';
import { useNavLayer, moveFocus } from '../../navigation';
import { usePref } from '../../hooks/usePref';
import { useUiStyle } from '../../hooks/useApplyTheme';
import './Guide.css';

interface GuideFilterProps {
  channels: ChannelWithProgram[];
  scheduleByChannel: Map<number, ScheduleProgram[]>;
  activeFilters: GuideFilterId[];
  onToggleFilter: (filterId: GuideFilterId) => void;
  onClearFilters: () => void;
  onClose: () => void;
  /** Channels the guide lists right now; the soft layout shows them as posters */
  visibleChannels: ChannelWithProgram[];
  onSelectChannel: (channelId: number) => void;
  onSearch: () => void;
  /** Undefined when AI is not set up */
  onAskAI?: () => void;
}

export default function GuideFilter({
  channels,
  scheduleByChannel,
  activeFilters,
  onToggleFilter,
  onClearFilters,
  onClose,
  visibleChannels,
  onSelectChannel,
  onSearch,
  onAskAI,
}: GuideFilterProps) {
  const navigate = useNavigate();
  const soft = useUiStyle()[0] === 'soft';
  const [iconicScenesEnabled] = usePref('iconic_scenes_enabled', false);
  const [hiddenGemsEnabled] = usePref('hidden_gems_enabled', false);

  // Refresh counts periodically so numbers update in real time while the dropdown is open
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick(t => t + 1), 15000);
    return () => clearInterval(timer);
  }, []);

  const counts = useMemo(
    () => countFilterMatches(channels, scheduleByChannel, iconicScenesEnabled, hiddenGemsEnabled),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [channels, scheduleByChannel, tick, iconicScenesEnabled, hiddenGemsEnabled],
  );

  const activeSet = useMemo(() => new Set(activeFilters), [activeFilters]);

  const modalRef = useRef<HTMLDivElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);

  // Navigation layer — Escape closes, arrow keys navigate filter options
  useNavLayer('guide-filter', modalRef, onClose, {
    onArrow: (dir) => {
      if (soft) {
        return !!modalRef.current && moveFocus(modalRef.current, dir === 'down' || dir === 'right' ? 'next' : 'prev');
      }
      if ((dir === 'up' || dir === 'down') && optionsRef.current) {
        return moveFocus(optionsRef.current, dir === 'down' ? 'next' : 'prev', { wrap: true });
      }
      return false;
    },
    onEnter: () => {
      const el = document.activeElement;
      if (el instanceof HTMLElement) {
        el.click();
        return true;
      }
      return false;
    },
  });

  if (soft) {
    const now = Date.now();
    // Filter again: the guide's own list keeps the selected channel even when it does not match
    const matches = applyGuideFilter(visibleChannels, scheduleByChannel, activeFilters);
    return (
      <div
        className="channel-search-backdrop"
        onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
        role="dialog"
        aria-modal="true"
        aria-label="Filter channels"
      >
        <div className="guide-filter-modal soft-filter" ref={modalRef}>
          <div className="soft-filter-top">
            <button type="button" className="soft-round-btn" onClick={onClose} aria-label="Back to the guide">
              <CaretLeft size={22} weight="bold" />
            </button>
            <button type="button" className="soft-round-btn" onClick={onSearch} aria-label="Search channels">
              <MagnifyingGlass size={20} weight="bold" />
            </button>
            <button type="button" className="soft-round-btn" onClick={() => navigate('/profile')} aria-label="Profile">
              <User size={20} weight="bold" />
            </button>
          </div>
          <h2>What are you in the mood for?</h2>
          <div className="soft-filter-pills" ref={optionsRef}>
            {activeFilters.length > 0 && (
              <button type="button" onClick={onClearFilters}><X size={16} weight="bold" />Clear</button>
            )}
            {getAvailableFilters(iconicScenesEnabled, hiddenGemsEnabled).map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={activeSet.has(preset.id) ? 'active' : ''}
                aria-pressed={activeSet.has(preset.id)}
                onClick={() => onToggleFilter(preset.id)}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <div className="soft-filter-tiles">
            {matches.map((ch) => {
              const program = findCurrentProgram(scheduleByChannel.get(ch.id) ?? [], now) ?? ch.current_program;
              return (
                <button key={ch.id} type="button" className="soft-filter-tile" onClick={() => onSelectChannel(ch.id)}>
                  {program?.media_item_id && (
                    <img
                      key={program.media_item_id}
                      src={`/api/images/${program.media_item_id}/Primary?maxWidth=400`}
                      alt=""
                      loading="lazy"
                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                  )}
                  <span className="soft-filter-tile-num">{ch.number}</span>
                  <span className="soft-filter-tile-text">
                    <span>{ch.name}</span>
                    <b>{program?.title ?? 'Up next soon'}</b>
                  </span>
                </button>
              );
            })}
            {matches.length === 0 && <p>Nothing on right now matches. Try another filter.</p>}
          </div>
          {onAskAI && (
            <div className="soft-filter-footer">
              <button type="button" className="soft-cta" onClick={onAskAI}>
                <Sparkle size={22} weight="bold" />Ask for something
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className="channel-search-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      role="dialog"
      aria-modal="true"
      aria-label="Filter channels"
    >
      <div className="guide-filter-modal" ref={modalRef} onClick={(e) => e.stopPropagation()}>
        <div className="guide-filter-header">
          <span className="guide-filter-title">Filter Channels</span>
          <button
            type="button"
            className="channel-search-close"
            onClick={onClose}
            title="Close"
            aria-label="Close"
          >
            <X size={18} weight="bold" />
          </button>
        </div>
        <div className="guide-filter-options" ref={optionsRef}>
          {activeFilters.length > 0 && (
            <button
              type="button"
              className="guide-filter-option guide-filter-option-clear"
              onClick={onClearFilters}
            >
              Clear All Filters
            </button>
          )}
          {getAvailableFilters(iconicScenesEnabled, hiddenGemsEnabled).map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={`guide-filter-option ${activeSet.has(preset.id) ? 'guide-filter-option-active' : ''}`}
              onClick={() => onToggleFilter(preset.id)}
            >
              <span className="guide-filter-option-label">{preset.label}</span>
              <span className="guide-filter-option-count">{counts[preset.id]}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
