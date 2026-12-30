import { useState, useEffect, useCallback, useRef } from 'react';
import ServerSettings from './ServerSettings';
import { factoryReset, restartServer, getSettings, updateSettings, getServers, getAIConfig, updateAIConfig, getIconicScenesStatus, refreshIconicScenes, getHiddenGemsStatus, refreshHiddenGems } from '../../services/api';
import type { ServerInfo, AIConfig } from '../../services/api';
import { usePWAInstall } from '../../hooks/usePWAInstall';
import { CheckCircle, CaretDown, ArrowClockwise, Television } from '@phosphor-icons/react';
import { useNavLayer } from '../../navigation';
import { useNotifications } from '../../notifications';
import { usePref } from '../../hooks/usePref';
import './Settings.css';

/** Thin wrapper that pushes a nav layer for a sub-modal inside Settings */
function SubModal({ id, onClose, children }: { id: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useNavLayer(id, ref, onClose);
  return <div ref={ref} style={{ display: 'contents' }}>{children}</div>;
}

const APP_VERSION = '1.0.0';
const GITHUB_URL = 'https://github.com/qrobinso/prevue';

/** Claude Code model names; each always means the newest version of that model. */
const CLAUDE_MODELS = [
  { id: 'fable', label: 'Fable (most capable, uses the most of your plan)' },
  { id: 'opus', label: 'Opus (default)' },
  { id: 'sonnet', label: 'Sonnet (lighter on your plan)' },
  { id: 'haiku', label: 'Haiku (lightest)' },
];

export type GeneralPanel = 'sources' | 'playback' | 'ai' | 'about' | 'system';

interface GeneralSettingsProps {
  onServerAdded?: (server: ServerInfo) => void;
  panel?: GeneralPanel;
}

export default function GeneralSettings({ onServerAdded, panel }: GeneralSettingsProps) {
  const show = (p: GeneralPanel) => !panel || panel === p;
  const { confirm, toast } = useNotifications();
  const [resetting, setResetting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showPWAInstructions, setShowPWAInstructions] = useState(false);
  const [sharePlaybackProgress, setSharePlaybackProgress] = useState(false);
  const [mediaServiceName, setMediaServiceName] = useState<string>('your media server');
  const closeAbout = useCallback(() => setShowAbout(false), []);

  // AI configuration state
  const [aiConfig, setAiConfig] = useState<AIConfig | null>(null);
  const [aiKeyInput, setAiKeyInput] = useState('');
  const [aiModelInput, setAiModelInput] = useState('');
  const [aiConfigSaving, setAiConfigSaving] = useState(false);
  const [aiConfigExpanded, setAiConfigExpanded] = useState(false);
  const [aiError, setAiError] = useState('');
  const [iconicScenesEnabled, setIconicScenesEnabled] = usePref('iconic_scenes_enabled', false);
  const [iconicLastRefreshed, setIconicLastRefreshed] = useState<string | null>(null);
  const [iconicRefreshing, setIconicRefreshing] = useState(false);
  const [programFactsEnabled, setProgramFactsEnabled] = usePref('program_facts_enabled', false);
  const [catchUpEnabled, setCatchUpEnabled] = usePref('catch_up_enabled', false);
  const [hiddenGemsEnabled, setHiddenGemsEnabled] = usePref('hidden_gems_enabled', false);
  const [gemsLastRefreshed, setGemsLastRefreshed] = useState<string | null>(null);
  const [gemsRefreshing, setGemsRefreshing] = useState(false);
  const [gemsCount, setGemsCount] = useState(0);
  const [autoTuneOn, setAutoTuneOn] = usePref('auto_tune', false);
  const usingClaude = aiConfig?.provider === 'claude';
  const { canInstall, isInstalled, isIOS, prompt } = usePWAInstall();

  // Sub-modal Escape handling is now provided by useNavLayer via the SubModal wrapper

  const handleRestart = async () => {
    const ok = await confirm({
      title: 'Restart Server',
      message: 'Restart the Prevue server process? Requires a process manager (Docker, systemd) to bring it back up.',
      confirmLabel: 'Restart',
      destructive: true,
    });
    if (!ok) return;

    setRestarting(true);
    try {
      await restartServer();
    } catch {
      // Expected — server may drop the connection as it shuts down
    }
    // Poll until the server is back up, then reload
    const pollUntilReady = () => {
      const check = async () => {
        try {
          const res = await fetch('/api/health');
          if (res.ok) {
            window.location.reload();
            return;
          }
        } catch { /* server still down */ }
        setTimeout(check, 1000);
      };
      setTimeout(check, 2000);
    };
    pollUntilReady();
  };

  useEffect(() => {
    getSettings()
      .then((s) => {
        if (typeof s['share_playback_progress'] === 'boolean') {
          setSharePlaybackProgress(s['share_playback_progress'] as boolean);
        }
      })
      .catch(() => {});
    getServers()
      .then((servers) => {
        const active = servers.find(s => s.is_active);
        if (active) {
          setMediaServiceName(active.server_type === 'plex' ? 'Plex' : 'Jellyfin');
        }
      })
      .catch(() => {});
    getAIConfig()
      .then((config) => {
        setAiConfig(config);
        setAiModelInput(config.model);
        if (!config.hasKey) setAiConfigExpanded(true);
      })
      .catch(() => {});
    getIconicScenesStatus()
      .then(({ lastRefreshed }) => setIconicLastRefreshed(lastRefreshed))
      .catch(() => {});
    getHiddenGemsStatus()
      .then(({ lastRefreshed, count }) => { setGemsLastRefreshed(lastRefreshed); setGemsCount(count); })
      .catch(() => {});
  }, []);

  const handleSharePlaybackToggle = async () => {
    const newValue = !sharePlaybackProgress;
    setSharePlaybackProgress(newValue);
    try {
      await updateSettings({ share_playback_progress: newValue });
    } catch {
      // Keep applied locally even if save fails
    }
  };

  const handleSaveAIConfig = async () => {
    setAiConfigSaving(true);
    setAiError('');
    try {
      const update: { apiKey?: string; model?: string } = {};
      if (aiKeyInput) update.apiKey = aiKeyInput;
      if (aiModelInput !== aiConfig?.model) update.model = aiModelInput;
      const result = await updateAIConfig(update);
      setAiConfig(result);
      setAiKeyInput('');
      if (result.hasUserKey) setAiConfigExpanded(false);
    } catch (err) {
      setAiError((err as Error).message);
    } finally {
      setAiConfigSaving(false);
    }
  };

  const handleAIProviderChange = async (provider: AIConfig['provider']) => {
    setAiConfigSaving(true);
    setAiError('');
    try {
      const result = await updateAIConfig({ provider });
      setAiConfig(result);
      setAiModelInput(result.model);
      setAiKeyInput('');
    } catch (err) {
      setAiError((err as Error).message);
    } finally {
      setAiConfigSaving(false);
    }
  };

  const handleClearAIKey = async () => {
    setAiConfigSaving(true);
    setAiError('');
    try {
      const result = await updateAIConfig({ apiKey: '' });
      setAiConfig(result);
      setAiConfigExpanded(true);
    } catch (err) {
      setAiError((err as Error).message);
    } finally {
      setAiConfigSaving(false);
    }
  };

  const handleIconicScenesToggle = () => {
    setIconicScenesEnabled(!iconicScenesEnabled);
  };

  const handleIconicRefresh = async () => {
    setIconicRefreshing(true);
    try {
      const result = await refreshIconicScenes();
      setIconicLastRefreshed(result.lastRefreshed);
    } catch {
      // silently fail
    } finally {
      setIconicRefreshing(false);
    }
  };

  const handleProgramFactsToggle = () => {
    setProgramFactsEnabled(!programFactsEnabled);
  };

  const handleCatchUpToggle = () => {
    setCatchUpEnabled(!catchUpEnabled);
  };

  const handleHiddenGemsToggle = () => {
    setHiddenGemsEnabled(!hiddenGemsEnabled);
  };

  const handleGemsRefresh = async () => {
    setGemsRefreshing(true);
    try {
      const result = await refreshHiddenGems();
      setGemsLastRefreshed(result.lastRefreshed);
      setGemsCount(result.count);
    } catch {
      // silently fail
    } finally {
      setGemsRefreshing(false);
    }
  };

  const handleFactoryReset = async () => {
    const ok = await confirm({
      title: 'Factory Reset',
      message: 'Delete all servers, channels, schedules, and settings? This cannot be undone.',
      confirmLabel: 'Reset Everything',
      destructive: true,
    });
    if (!ok) return;

    setResetting(true);
    try {
      await factoryReset();
      // Clear all local storage (preferences, cached state, etc.)
      localStorage.clear();
      // Reload the page to start fresh
      window.location.reload();
    } catch (err) {
      toast({ variant: 'error', message: (err as Error).message });
      setResetting(false);
    }
  };

  return (
    <div className="settings-section">
      {show('sources') && <ServerSettings onServerAdded={onServerAdded} />}

      {show('playback') && (<>
      {!panel && <div className="settings-group-heading">PLAYBACK</div>}

      <div className="settings-subsection">
        <h4>JUST WATCH</h4>
        <label className="settings-toggle-row">
          <span className="settings-toggle">
            <input
              type="checkbox"
              aria-label="Auto-tune"
              checked={autoTuneOn}
              onChange={() => setAutoTuneOn(!autoTuneOn)}
            />
            <span className="settings-toggle-slider" />
          </span>
          <span className="settings-toggle-label">
            {autoTuneOn ? 'ON' : 'OFF'}
          </span>
        </label>
        <p className="settings-field-hint">
          Skip the guide and start watching immediately when you open the app.
          Prevue picks a channel based on time of day and your watch history.
        </p>
      </div>

      <div className="settings-subsection">
        <h4>PROGRESS TRACKING</h4>
        <label className="settings-toggle-row">
          <span className="settings-toggle">
            <input
              type="checkbox"
              checked={sharePlaybackProgress}
              onChange={handleSharePlaybackToggle}
            />
            <span className="settings-toggle-slider" />
          </span>
          <span className="settings-toggle-label">
            Share playback progress with {mediaServiceName}
          </span>
        </label>
        <p className="settings-field-hint">
          Syncs your watch progress to {mediaServiceName} so &quot;Continue Watching&quot; and watched status stay up to date.
        </p>
      </div>

      </>)}

      {show('ai') && (<>
      {!panel && <div className="settings-group-heading">AI <span className="settings-badge settings-badge-beta">BETA</span></div>}

      <div className="settings-subsection">
        <div className="settings-ai-config">
          <button
            className="settings-ai-config-header"
            onClick={() => setAiConfigExpanded(!aiConfigExpanded)}
          >
            <span className="settings-ai-config-title">{usingClaude ? 'Claude Code' : 'OpenRouter'}</span>
            <div className="settings-ai-config-status">
              {aiConfig?.hasKey ? (
                <span className="settings-badge settings-badge-ai-active">CONNECTED</span>
              ) : (
                <span className="settings-badge settings-badge-ai-inactive">NOT CONFIGURED</span>
              )}
              <span className={`settings-preset-category-arrow ${aiConfigExpanded ? 'expanded' : ''}`}>
                <CaretDown size={14} weight="bold" />
              </span>
            </div>
          </button>

          {aiConfigExpanded && (
            <div className="settings-ai-config-body">
              <div className="settings-field">
                <label htmlFor="ai-provider">Provider</label>
                <select
                  id="ai-provider"
                  value={aiConfig?.provider ?? 'openrouter'}
                  onChange={e => handleAIProviderChange(e.target.value as AIConfig['provider'])}
                  disabled={aiConfigSaving}
                >
                  <option value="openrouter">OpenRouter (API key)</option>
                  <option value="claude">Claude Code (subscription)</option>
                </select>
              </div>

              {usingClaude && (
                <p className="settings-field-hint">
                  {aiConfig?.hasKey
                    ? 'Uses the Claude Code sign-in on the computer running Prevue. AI features count toward that plan\'s usage limits.'
                    : 'Not signed in. On the computer running Prevue, install Claude Code, run "claude auth login", then reopen Settings.'}
                </p>
              )}

              {!usingClaude && aiConfig?.hasEnvKey && !aiConfig?.hasUserKey && (
                <p className="settings-field-hint">
                  Using API key from server environment. You can override it below.
                </p>
              )}

              {!usingClaude && <div className="settings-field">
                <label>API Key</label>
                {aiConfig?.hasUserKey ? (
                  <div className="settings-ai-key-configured">
                    <span className="settings-ai-key-mask">sk-or-...configured</span>
                    <button
                      className="settings-btn-sm settings-btn-danger"
                      onClick={handleClearAIKey}
                      disabled={aiConfigSaving}
                    >
                      CLEAR
                    </button>
                  </div>
                ) : (
                  <input
                    type="password"
                    value={aiKeyInput}
                    onChange={e => setAiKeyInput(e.target.value)}
                    placeholder="sk-or-..."
                    autoComplete="off"
                  />
                )}
                <span className="settings-field-hint">
                  Get your API key from openrouter.ai
                </span>
              </div>}

              <div className="settings-field">
                <label htmlFor="ai-model">Model</label>
                {usingClaude ? (
                  <select id="ai-model" value={aiModelInput} onChange={e => setAiModelInput(e.target.value)}>
                    {CLAUDE_MODELS.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                    {/* A full model ID can still be set through the API; show it rather than a wrong choice. */}
                    {!CLAUDE_MODELS.some(m => m.id === aiModelInput) && <option value={aiModelInput}>{aiModelInput}</option>}
                  </select>
                ) : (
                  <>
                    <input
                      id="ai-model"
                      type="text"
                      value={aiModelInput}
                      onChange={e => setAiModelInput(e.target.value)}
                      placeholder={aiConfig?.defaultModel || 'google/gemini-3-flash-preview'}
                    />
                    <span className="settings-field-hint">
                      OpenRouter model ID (e.g. google/gemini-3-flash-preview, anthropic/claude-sonnet-4)
                    </span>
                  </>
                )}
              </div>

              {aiError && <div className="settings-error">{aiError}</div>}

              <button
                className="settings-btn-primary"
                onClick={handleSaveAIConfig}
                disabled={aiConfigSaving || (!aiKeyInput && aiModelInput === aiConfig?.model)}
              >
                {aiConfigSaving ? 'SAVING...' : 'SAVE CONFIGURATION'}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className={`settings-subsection ${!aiConfig?.hasKey ? 'settings-disabled' : ''}`}>
        <h4>ICONIC SCENES</h4>
        <p className="settings-field-hint">
          AI-powered detection of famous movie moments. Shows a badge and filter
          when an iconic scene is playing on any channel.
          {!aiConfig?.hasKey && ' Set up AI above to enable.'}
        </p>
        <label className="settings-toggle-row">
          <span className="settings-toggle">
            <input
              type="checkbox"
              aria-label="Iconic scenes"
              checked={iconicScenesEnabled}
              onChange={handleIconicScenesToggle}
              disabled={!aiConfig?.hasKey}
            />
            <span className="settings-toggle-slider" />
          </span>
          <span className="settings-toggle-label">
            {iconicScenesEnabled ? 'ON' : 'OFF'}
          </span>
        </label>
        <div className="settings-iconic-refresh">
          <button
            className="settings-btn settings-btn-sm"
            onClick={handleIconicRefresh}
            disabled={!aiConfig?.hasKey || iconicRefreshing}
          >
            <ArrowClockwise size={14} className={iconicRefreshing ? 'spin' : ''} />
            {iconicRefreshing ? 'Refreshing...' : 'Refresh Scenes'}
          </button>
          {iconicLastRefreshed && (
            <span className="settings-field-hint settings-iconic-timestamp">
              Last refreshed: {new Date(iconicLastRefreshed + 'Z').toLocaleString()}
            </span>
          )}
        </div>
      </div>

      {!window.prevueHideTicker && (
      <div className={`settings-subsection ${!aiConfig?.hasKey ? 'settings-disabled' : ''}`}>
        <h4>PROGRAM FACTS</h4>
        <p className="settings-field-hint">
          AI-generated trivia and behind-the-scenes facts about what you're watching,
          shown in the channel ticker marquee.
          {!aiConfig?.hasKey && ' Set up AI above to enable.'}
        </p>
        <label className="settings-toggle-row">
          <span className="settings-toggle">
            <input
              type="checkbox"
              aria-label="Program facts"
              checked={programFactsEnabled}
              onChange={handleProgramFactsToggle}
              disabled={!aiConfig?.hasKey}
            />
            <span className="settings-toggle-slider" />
          </span>
          <span className="settings-toggle-label">
            {programFactsEnabled ? 'ON' : 'OFF'}
          </span>
        </label>
      </div>
      )}

      <div className={`settings-subsection ${!aiConfig?.hasKey ? 'settings-disabled' : ''}`}>
        <h4>WHAT DID I MISS</h4>
        <p className="settings-field-hint">
          AI-generated plot catch-up when you tune into a movie already in progress.
          Summarizes what&apos;s happened so far without spoiling the rest.
          {!aiConfig?.hasKey && ' Set up AI above to enable.'}
        </p>
        <label className="settings-toggle-row">
          <span className="settings-toggle">
            <input
              type="checkbox"
              aria-label="What did I miss"
              checked={catchUpEnabled}
              onChange={handleCatchUpToggle}
              disabled={!aiConfig?.hasKey}
            />
            <span className="settings-toggle-slider" />
          </span>
          <span className="settings-toggle-label">
            {catchUpEnabled ? 'ON' : 'OFF'}
          </span>
        </label>
      </div>

      <div className={`settings-subsection ${!aiConfig?.hasKey ? 'settings-disabled' : ''}`}>
        <h4>HIDDEN GEMS</h4>
        <p className="settings-field-hint">
          AI analyzes your watch history and library to surface underwatched items
          you&apos;d love. Shows a gold badge in the guide and recommendations in the ticker.
          {!aiConfig?.hasKey && ' Set up AI above to enable.'}
        </p>
        <label className="settings-toggle-row">
          <span className="settings-toggle">
            <input
              type="checkbox"
              aria-label="Hidden gems"
              checked={hiddenGemsEnabled}
              onChange={handleHiddenGemsToggle}
              disabled={!aiConfig?.hasKey}
            />
            <span className="settings-toggle-slider" />
          </span>
          <span className="settings-toggle-label">
            {hiddenGemsEnabled ? 'ON' : 'OFF'}
          </span>
        </label>
        <div className="settings-iconic-refresh">
          <button
            className="settings-btn settings-btn-sm"
            onClick={handleGemsRefresh}
            disabled={!aiConfig?.hasKey || gemsRefreshing}
          >
            <ArrowClockwise size={14} className={gemsRefreshing ? 'spin' : ''} />
            {gemsRefreshing ? 'Analyzing...' : 'Refresh Gems'}
          </button>
          {gemsLastRefreshed && (
            <span className="settings-field-hint settings-iconic-timestamp">
              {gemsCount} gems found &middot; Last refreshed: {new Date(gemsLastRefreshed + 'Z').toLocaleString()}
            </span>
          )}
        </div>
      </div>

      </>)}

      {show('about') && (<>
      {!panel && <div className="settings-group-heading">APP</div>}

      <div className="settings-subsection">
        <h4>INSTALL APP</h4>
        <p className="settings-field-hint">
          Install Prevue as a progressive web app for quick access from your home screen.
        </p>
        {isInstalled ? (
          <div className="settings-pwa-installed">
            <span className="settings-pwa-check"><CheckCircle size={16} weight="fill" /></span> Prevue is installed
          </div>
        ) : canInstall && prompt ? (
          <button
            className="settings-btn-sm settings-btn-pwa"
            onClick={prompt}
          >
            Install Prevue
          </button>
        ) : isIOS ? (
          <>
            <button
              className="settings-btn-sm settings-btn-pwa"
              onClick={() => setShowPWAInstructions(true)}
            >
              Add to Home Screen
            </button>
            {showPWAInstructions && (
              <div className="settings-pwa-instructions">
                <p>On iOS:</p>
                <ol>
                  <li>Tap the Share button (square with arrow up) in Safari</li>
                  <li>Scroll down and tap &quot;Add to Home Screen&quot;</li>
                  <li>Tap &quot;Add&quot; to confirm</li>
                </ol>
                <button
                  className="settings-btn-sm"
                  onClick={() => setShowPWAInstructions(false)}
                >
                  Got it
                </button>
              </div>
            )}
          </>
        ) : (
          <p className="settings-field-hint settings-pwa-hint">
            Use your browser&apos;s menu to install (e.g. Chrome: &#x22EE; &rarr; Install app).
          </p>
        )}
      </div>

      <div className="settings-subsection">
        <h4>KEYBOARD SHORTCUTS</h4>
        <p className="settings-field-hint">
          View all available keyboard shortcuts for navigating the guide and player.
        </p>
        <button
          className="settings-btn-sm"
          onClick={() => setShowShortcuts(true)}
        >
          VIEW SHORTCUTS
        </button>
      </div>

      <div className="settings-subsection">
        <h4>ABOUT</h4>
        <p className="settings-field-hint">
          Learn more about Prevue, its creator, and open-source credits.
        </p>
        <button
          className="settings-btn-sm"
          onClick={() => setShowAbout(true)}
        >
          ABOUT PREVUE
        </button>
      </div>

      </>)}

      {show('system') && (<>
      {!panel && <div className="settings-group-heading">SYSTEM</div>}

      <div className="settings-subsection settings-danger-zone">
        <h4>RESTART SERVER</h4>
        <p className="settings-field-hint">
          Restart the Prevue server process. Requires a process manager (Docker, systemd) to bring it back up.
        </p>
        <button
          className="settings-btn-sm settings-btn-danger"
          onClick={handleRestart}
          disabled={restarting}
        >
          {restarting ? 'RESTARTING...' : 'RESTART SERVER'}
        </button>
      </div>

      <div className="settings-subsection settings-danger-zone">
        <h4>FACTORY RESET</h4>
        <p className="settings-field-hint">
          Delete all servers, channels, schedules, and settings. This cannot be undone.
        </p>
        <button
          className="settings-btn-sm settings-btn-danger"
          onClick={handleFactoryReset}
          disabled={resetting}
        >
          {resetting ? 'RESETTING...' : 'FACTORY RESET'}
        </button>
      </div>
      </>)}

      {show('about') && showShortcuts && (
        <SubModal id="shortcuts-modal" onClose={() => setShowShortcuts(false)}>
        <div
          className="about-backdrop"
          onClick={(e) => { if (e.target === e.currentTarget) setShowShortcuts(false); }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="shortcuts-title"
        >
          <div className="about-modal" onClick={(e) => e.stopPropagation()}>
            <div className="about-header">
              <h2 id="shortcuts-title" className="about-title">KEYBOARD SHORTCUTS</h2>
              <button
                type="button"
                className="about-close"
                onClick={() => setShowShortcuts(false)}
                title="Close"
                aria-label="Close"
              >
                &times;
              </button>
            </div>

            <div className="about-body">
              <div className="about-section">
                <h3 className="about-section-title">GUIDE</h3>
                <table className="shortcuts-table">
                  <tbody>
                    <tr><td className="shortcut-key"><kbd>&uarr;</kbd> / <kbd>W</kbd></td><td>Previous channel</td></tr>
                    <tr><td className="shortcut-key"><kbd>&darr;</kbd> / <kbd>S</kbd></td><td>Next channel</td></tr>
                    <tr><td className="shortcut-key"><kbd>&larr;</kbd></td><td>Previous time slot</td></tr>
                    <tr><td className="shortcut-key"><kbd>&rarr;</kbd></td><td>Next time slot</td></tr>
                    <tr><td className="shortcut-key"><kbd>Enter</kbd></td><td>Tune to channel</td></tr>
                    <tr><td className="shortcut-key"><kbd>Escape</kbd></td><td>Open settings</td></tr>
                    <tr><td className="shortcut-key"><kbd>Backspace</kbd></td><td>Last channel</td></tr>
                    <tr><td className="shortcut-key"><kbd>R</kbd></td><td>Random channel</td></tr>
                    <tr><td className="shortcut-key"><kbd>F</kbd></td><td>Toggle fullscreen</td></tr>
                    <tr><td className="shortcut-key"><kbd>I</kbd></td><td>Program info</td></tr>
                  </tbody>
                </table>
              </div>

              <div className="about-divider" />

              <div className="about-section">
                <h3 className="about-section-title">PLAYER</h3>
                <table className="shortcuts-table">
                  <tbody>
                    <tr><td className="shortcut-key"><kbd>&uarr;</kbd> / <kbd>W</kbd></td><td>Channel up</td></tr>
                    <tr><td className="shortcut-key"><kbd>&darr;</kbd> / <kbd>S</kbd></td><td>Channel down</td></tr>
                    <tr><td className="shortcut-key"><kbd>Enter</kbd></td><td>Show controls</td></tr>
                    <tr><td className="shortcut-key"><kbd>Escape</kbd></td><td>Back to guide</td></tr>
                    <tr><td className="shortcut-key"><kbd>Backspace</kbd></td><td>Last channel</td></tr>
                    <tr><td className="shortcut-key"><kbd>R</kbd></td><td>Random channel</td></tr>
                    <tr><td className="shortcut-key"><kbd>F</kbd></td><td>Toggle fullscreen</td></tr>
                    <tr><td className="shortcut-key"><kbd>I</kbd></td><td>Program info</td></tr>
                    <tr><td className="shortcut-key"><kbd>P</kbd></td><td>Trigger promo overlay</td></tr>
                    <tr><td className="shortcut-key"><kbd>G</kbd></td><td>Back to guide</td></tr>
                    <tr><td className="shortcut-key"><kbd>T</kbd></td><td>Sleep timer</td></tr>
                    <tr><td className="shortcut-key"><kbd>M</kbd></td><td>What did I miss</td></tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
        </SubModal>
      )}

      {show('about') && showAbout && (
        <SubModal id="about-modal" onClose={closeAbout}>
        <div
          className="about-backdrop"
          onClick={(e) => { if (e.target === e.currentTarget) closeAbout(); }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="about-title"
        >
          <div className="about-modal" onClick={(e) => e.stopPropagation()}>
            <div className="about-header">
              <h2 id="about-title" className="about-title">PREVUE</h2>
              <button
                type="button"
                className="about-close"
                onClick={closeAbout}
                title="Close"
                aria-label="Close"
              >
                &times;
              </button>
            </div>

            <div className="about-body">
              <div className="about-app-section">
                <p className="about-tagline">
                  A retro cable TV guide experience for your media library.
                </p>
                <p className="about-description">
                  Prevue turns your media collection into a classic channel-surfing experience
                  with auto-generated channels, a live program guide, and that unmistakable
                  scrolling TV Guide aesthetic. Just like flipping through channels in the 90s
                  &mdash; but with your own content.
                </p>
                <span className="about-version">v{APP_VERSION}</span>
              </div>

              <div className="about-divider" />

              <div className="about-section">
                <h3 className="about-section-title">CREATED BY</h3>
                <p className="about-text">
                  Designed and built by <strong>Quentin Robinson</strong>.
                </p>
              </div>

              <div className="about-divider" />

              <div className="about-section">
                <h3 className="about-section-title">OPEN SOURCE</h3>
                <a
                  className="about-link"
                  href={GITHUB_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  github.com/qrobinso/prevue
                </a>
              </div>

              <div className="about-divider" />

              <div className="about-section">
                <h3 className="about-section-title">ACKNOWLEDGEMENTS</h3>
                <ul className="about-credits">
                  <li><strong>Jellyfin</strong> &mdash; The free software media system</li>
                  <li><strong>Plex</strong> &mdash; Media server platform</li>
                  <li><strong>React</strong> &mdash; UI framework</li>
                  <li><strong>Vite</strong> &mdash; Build tooling</li>
                  <li><strong>HLS.js</strong> &mdash; HTTP Live Streaming for the browser</li>
                  <li><strong>Express</strong> &mdash; Server framework</li>
                  <li><strong>better-sqlite3</strong> &mdash; Local database engine</li>
                </ul>
              </div>
            </div>
          </div>
        </div>
        </SubModal>
      )}
    </div>
  );
}
