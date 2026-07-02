/**
 * Joystick Panel
 *
 * Drive an ArduPilot vehicle from a USB game controller via RC_CHANNELS_OVERRIDE.
 */

import { useEffect, useMemo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import {
  useGamepadStore,
  type ChannelConfig,
  getRcChannelCalibration,
  resolveGamepadInput,
  canStartJoystickOverride,
  areRcParamsReadyForJoystick,
  hasMappedJoystickChannels,
  JOYSTICK_PARAMS_WAIT_MESSAGE,
} from '../../stores/gamepad-store';
import { useConnectionStore } from '../../stores/connection-store';
import { useTelemetryStore } from '../../stores/telemetry-store';
import { PanelContainer, SectionTitle } from './panel-utils';

// =============================================================================
// Helpers
// =============================================================================

function num(v: string, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

const selectClass =
  'text-[10px] bg-surface-input border border-subtle rounded px-1 py-0.5 text-content';
const inputClass =
  'bg-surface-input border border-subtle rounded px-1 py-0.5 text-[10px] font-mono text-content';

const RAW_INPUT_COLLAPSED_COUNT = 16;

// =============================================================================
// Channel row — PWM bar left, mapping settings right
// =============================================================================

function ChannelRow({
  cfg,
  pwm,
  active,
  axisCount,
  inputCount,
  fcConnected,
}: {
  cfg: ChannelConfig;
  pwm: number;
  active: boolean;
  axisCount: number;
  inputCount: number;
  fcConnected: boolean;
}) {
  const updateChannel = useGamepadStore((s) => s.updateChannel);
  const cal = getRcChannelCalibration(cfg.channel, fcConnected);

  const isIgnored = pwm === 0;
  const span = cal.max - cal.min;
  const pct = isIgnored || span <= 0 ? 0 : Math.max(0, Math.min(100, ((pwm - cal.min) / span) * 100));

  const resolved =
    cfg.inputIndex != null ? resolveGamepadInput(cfg.inputIndex, axisCount) : null;
  const isButton = resolved?.kind === 'button';

  return (
    <div className="rounded-lg border border-subtle bg-surface/60 p-2 space-y-1.5">
      <div className="flex items-center gap-2 min-w-0">
        <span className="shrink-0 font-mono text-[11px] font-medium text-content w-8">RC{cfg.channel}</span>
        <input
          type="text"
          value={cfg.label}
          onChange={(e) => updateChannel(cfg.channel, { label: e.target.value })}
          placeholder="имя канала…"
          title="Имя канала (необязательно)"
          className="min-w-0 flex-1 text-[11px] bg-transparent border border-dashed border-content-tertiary/50 hover:border-content-tertiary focus:border-emerald-500/60 focus:bg-surface-input rounded px-2 py-0.5 text-content placeholder:text-content-tertiary/80 placeholder:italic transition-colors"
        />
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-1 min-w-[120px]">
          <div className="relative flex-1 h-3 rounded bg-surface-base border border-subtle overflow-hidden">
            {!isIgnored && (
              <div
                className={`absolute inset-y-0 left-0 ${active ? 'bg-blue-500' : 'bg-surface-raised'}`}
                style={{ width: `${pct}%`, transition: 'width 0.05s linear' }}
              />
            )}
            <div className="absolute inset-y-0 left-1/2 w-px bg-border" />
          </div>
          <span className="w-10 shrink-0 text-right font-mono text-[10px] text-content">
            {isIgnored ? '—' : pwm}
          </span>
        </div>

        <div className="flex items-center gap-2 flex-wrap ml-auto">
          <select
            value={cfg.inputIndex ?? ''}
            onChange={(e) => {
              const v = e.target.value;
              updateChannel(cfg.channel, { inputIndex: v === '' ? null : num(v, 0) });
            }}
            className={selectClass}
          >
            <option value="">—</option>
            {Array.from({ length: inputCount }, (_, i) => (
              <option key={i} value={i}>CH{i + 1}</option>
            ))}
          </select>

          {isButton && (
            <select
              value={cfg.buttonMode}
              onChange={(e) =>
                updateChannel(cfg.channel, { buttonMode: e.target.value as ChannelConfig['buttonMode'] })
              }
              className={selectClass}
            >
              <option value="toggle">Toggle</option>
              <option value="momentary">Hold</option>
            </select>
          )}

          {!isButton && cfg.inputIndex != null && (
            <label className="text-[10px] text-content-secondary flex items-center gap-0.5">
              Expo
              <input
                type="number"
                min={0}
                max={100}
                value={cfg.expoPct}
                onChange={(e) => updateChannel(cfg.channel, { expoPct: num(e.target.value, 0) })}
                className={`w-9 ${inputClass}`}
              />
            </label>
          )}

          {cfg.inputIndex != null && (
            <label className="flex items-center gap-1 text-[10px] text-content-secondary">
              <input
                type="checkbox"
                checked={cfg.reverse}
                onChange={(e) => updateChannel(cfg.channel, { reverse: e.target.checked })}
              />
              Rev
            </label>
          )}
        </div>
      </div>
    </div>
  );
}

function RawInputRow({
  index,
  value,
  isButton,
}: {
  index: number;
  value: number;
  isButton: boolean;
}) {
  const pct = isButton ? (value > 0.5 ? 100 : 0) : ((value + 1) / 2) * 100;
  return (
    <div className="flex items-center gap-2">
      <span className="w-10 shrink-0 text-[10px] text-content-tertiary font-mono">CH{index + 1}</span>
      <div className="relative flex-1 h-2 rounded bg-surface-base border border-subtle overflow-hidden">
        <div className="absolute inset-y-0 left-0 bg-emerald-500/70" style={{ width: `${pct}%` }} />
        {!isButton && <div className="absolute inset-y-0 left-1/2 w-px bg-border" />}
      </div>
      <span className="w-12 shrink-0 text-right font-mono text-[10px] text-content-secondary">
        {isButton ? (value > 0.5 ? '1' : '0') : value.toFixed(2)}
      </span>
    </div>
  );
}

// =============================================================================
// Main panel
// =============================================================================

export function JoystickPanel() {
  const {
    devices,
    selectedIndex,
    enabled,
    channels,
    liveValues,
    rawAxes,
    rawButtons,
    streamHz,
    streamError,
    profiles,
    activeProfileId,
    refreshDevices,
    selectDevice,
    setEnabled,
    resetMapping,
    setStreamHz,
    loadProfile,
    createNewProfile,
    saveProfile,
    deleteProfile,
    startPolling,
    stopPolling,
  } = useGamepadStore();

  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [draftProfileName, setDraftProfileName] = useState('');
  const [rawInputExpanded, setRawInputExpanded] = useState(false);

  const connectionState = useConnectionStore((s) => s.connectionState);
  const isConnected = connectionState?.isConnected ?? false;
  const isMavlink = connectionState?.protocol === 'mavlink';
  const fcConnected = isConnected && isMavlink;
  const armed = useTelemetryStore((s) => s.flight.armed);

  const rcParamsReady = areRcParamsReadyForJoystick(fcConnected);
  const mappingReady = hasMappedJoystickChannels(channels);
  const overrideGate = canStartJoystickOverride({
    selectedIndex,
    channels,
    fcConnected,
  });
  const canEnable = overrideGate.ok;

  const activeProfile = profiles.find((p) => p.id === activeProfileId);
  const inputCount = rawAxes.length + rawButtons.length;

  const rawInputs = useMemo(() => {
    const inputs: { value: number; isButton: boolean }[] = [];
    rawAxes.forEach((v) => inputs.push({ value: v, isButton: false }));
    rawButtons.forEach((v) => inputs.push({ value: v ? 1 : 0, isButton: true }));
    return inputs;
  }, [rawAxes, rawButtons]);

  const visibleRawInputs = rawInputExpanded
    ? rawInputs
    : rawInputs.slice(0, RAW_INPUT_COLLAPSED_COUNT);
  const hiddenRawCount = Math.max(0, rawInputs.length - RAW_INPUT_COLLAPSED_COUNT);

  useEffect(() => {
    startPolling();
    const onChange = () => refreshDevices();
    window.addEventListener('gamepadconnected', onChange);
    window.addEventListener('gamepaddisconnected', onChange);
    return () => {
      window.removeEventListener('gamepadconnected', onChange);
      window.removeEventListener('gamepaddisconnected', onChange);
      void stopPolling();
    };
  }, [startPolling, stopPolling, refreshDevices]);

  useEffect(() => {
    if (enabled && !canEnable) {
      void setEnabled(false);
    }
  }, [enabled, canEnable, setEnabled]);

  const openSaveAs = () => {
    setDraftProfileName('');
    setSaveDialogOpen(true);
  };

  const handleSaveAs = () => {
    saveProfile(draftProfileName.trim() || undefined);
    setSaveDialogOpen(false);
  };

  const handleSave = () => {
    if (activeProfileId) {
      saveProfile(activeProfile?.name, activeProfileId);
    } else {
      openSaveAs();
    }
  };

  return (
    <PanelContainer className="relative">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <select
            value={selectedIndex ?? ''}
            onChange={(e) => selectDevice(e.target.value === '' ? null : Number(e.target.value))}
            className="flex-1 text-xs bg-surface-input border border-subtle rounded px-2 py-1.5 text-content"
          >
            <option value="">{devices.length ? 'Select controller…' : 'No controller detected'}</option>
            {devices.map((d) => (
              <option key={d.index} value={d.index}>
                {d.id.length > 48 ? `${d.id.slice(0, 48)}…` : d.id}
              </option>
            ))}
          </select>
          <button
            onClick={refreshDevices}
            className="text-xs px-2 py-1.5 rounded bg-surface border border-subtle hover:border-default text-content-secondary hover:text-content"
            title="Rescan controllers"
          >⟳</button>
        </div>

        {devices.length === 0 && (
          <p className="text-[11px] text-content-tertiary leading-snug">
            Plug in your transmitter in USB joystick mode, then press a button — browsers only
            report a gamepad after the first input.
          </p>
        )}

        <button
          onClick={() => void setEnabled(!enabled)}
          disabled={!canEnable}
          className={`w-full px-3 py-2.5 rounded-lg font-bold text-sm uppercase tracking-wider transition-all border-2
            ${!canEnable ? 'opacity-40 cursor-not-allowed bg-surface border-subtle text-content-secondary' : 'cursor-pointer'}
            ${enabled
              ? 'bg-red-500/15 border-red-500/50 text-red-400 hover:bg-red-500/25'
              : canEnable
                ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-400 hover:bg-emerald-500/25'
                : ''}
          `}
        >
          {enabled ? 'Stop Override' : 'Take Control (RC Override)'}
        </button>

        <div className="flex items-center gap-2 text-[11px]">
          <span className={`w-2 h-2 rounded-full shrink-0 ${enabled ? 'bg-red-400 animate-pulse' : 'bg-content-tertiary'}`} />
          <span className={enabled ? 'text-red-400 font-medium' : 'text-content-secondary'}>
            {enabled ? `Streaming @ ${streamHz}Hz` : 'Override idle'}
          </span>
          {armed && <span className="ml-auto px-1.5 py-0.5 rounded bg-red-500/20 text-red-300">ARMED</span>}
        </div>

        {!isConnected && (
          <p className="text-[11px] text-amber-400">Connect to a vehicle to enable joystick control.</p>
        )}
        {isConnected && !isMavlink && (
          <p className="text-[11px] text-amber-400">Joystick override requires a MAVLink connection.</p>
        )}
        {fcConnected && selectedIndex != null && !rcParamsReady && (
          <p className="text-[11px] text-amber-400">{JOYSTICK_PARAMS_WAIT_MESSAGE}</p>
        )}
        {fcConnected && selectedIndex != null && rcParamsReady && !mappingReady && (
          <p className="text-[11px] text-amber-400">
            Назначьте хотя бы один канал пульта (CH…) в списке RC ниже.
          </p>
        )}
        {streamError && (
          <p className="text-[11px] text-red-400">Stream error: {streamError}</p>
        )}
        {enabled && (
          <p className="text-[10px] text-amber-300/90 leading-snug">
            Warning: the GCS is now driving the sticks. Ensure SYSID_MYGCS matches this station and that a
            hardware failsafe / RC takeover is configured before flying.
          </p>
        )}

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <SectionTitle>Channels</SectionTitle>
            <button
              onClick={() => resetMapping('empty')}
              className="text-[10px] px-2 py-1 rounded bg-surface border border-subtle hover:border-default text-content-secondary hover:text-content"
            >Clear</button>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            <select
              value={activeProfileId ?? ''}
              onChange={(e) => {
                if (e.target.value) loadProfile(e.target.value);
              }}
              className="flex-1 min-w-[120px] text-[11px] bg-surface-input border border-subtle rounded px-2 py-1 text-content"
            >
              {!activeProfileId && (
                <option value="">Новый маппинг (не сохранён)</option>
              )}
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={createNewProfile}
              className="text-[10px] px-2 py-1 rounded bg-surface border border-subtle hover:border-default text-content-secondary hover:text-content"
              title="Создать новый маппинг"
            >
              Новый
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="text-[10px] px-2 py-1 rounded bg-surface border border-subtle hover:border-default text-content-secondary hover:text-content"
              title="Save changes to current mapping"
            >
              Save
            </button>
            <button
              type="button"
              onClick={openSaveAs}
              className="text-[10px] px-2 py-1 rounded bg-surface border border-subtle hover:border-default text-content-secondary hover:text-content"
            >
              Save as…
            </button>
            <button
              type="button"
              onClick={() => activeProfileId && deleteProfile(activeProfileId)}
              disabled={!activeProfileId || profiles.length <= 1}
              className="p-1 rounded text-content-tertiary hover:text-red-400 hover:bg-surface-hover disabled:opacity-40"
              title="Delete mapping"
              aria-label="Delete mapping"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="space-y-2">
            {channels.map((c, i) => (
              <ChannelRow
                key={c.channel}
                cfg={c}
                pwm={liveValues[i] ?? 0}
                active={enabled && c.inputIndex != null}
                axisCount={rawAxes.length}
                inputCount={inputCount}
                fcConnected={fcConnected}
              />
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <label className="text-[10px] text-content-secondary">Rate</label>
          <input
            type="range" min={5} max={50} value={streamHz}
            onChange={(e) => setStreamHz(Number(e.target.value))}
            className="flex-1"
          />
          <span className="w-12 text-right text-[11px] font-mono text-content">{streamHz} Hz</span>
        </div>

        {selectedIndex != null && rawInputs.length > 0 && (
          <div>
            <SectionTitle>Raw Input</SectionTitle>
            <div className="space-y-1">
              {visibleRawInputs.map((input, i) => (
                <RawInputRow key={i} index={i} value={input.value} isButton={input.isButton} />
              ))}
            </div>
            {hiddenRawCount > 0 && (
              <button
                type="button"
                onClick={() => setRawInputExpanded((v) => !v)}
                className="mt-1.5 text-[10px] text-content-secondary hover:text-content"
              >
                {rawInputExpanded
                  ? 'Свернуть'
                  : `Показать ещё ${hiddenRawCount} канал${hiddenRawCount === 1 ? '' : hiddenRawCount < 5 ? 'а' : 'ов'}`}
              </button>
            )}
          </div>
        )}

        {saveDialogOpen && (
          <>
            <div className="absolute inset-0 z-40 bg-black/40" onClick={() => setSaveDialogOpen(false)} />
            <div className="absolute left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 w-[min(320px,90%)] rounded-lg border border-subtle bg-surface shadow-xl p-4 space-y-3">
              <div className="text-sm font-medium text-content">Сохранить маппинг</div>
              <input
                type="text"
                value={draftProfileName}
                onChange={(e) => setDraftProfileName(e.target.value)}
                placeholder="Имя конфигурации"
                autoFocus
                className="w-full text-sm bg-surface-input border border-subtle rounded px-2 py-1.5 text-content placeholder:text-content-tertiary"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSaveAs();
                  if (e.key === 'Escape') setSaveDialogOpen(false);
                }}
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="px-3 py-1.5 text-sm rounded hover:bg-surface-hover text-content-secondary"
                  onClick={() => setSaveDialogOpen(false)}
                >
                  Отмена
                </button>
                <button
                  type="button"
                  className="px-3 py-1.5 text-sm rounded bg-emerald-600 hover:bg-emerald-500 text-white"
                  onClick={handleSaveAs}
                >
                  Сохранить
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </PanelContainer>
  );
}
