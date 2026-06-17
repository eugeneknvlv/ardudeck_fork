/**
 * Joystick Panel
 *
 * Drive an ArduPilot vehicle (Plane / QuadPlane / VTOL) from a physical RC
 * transmitter or controller plugged into the computer as a USB game
 * controller, the same way Mission Planner's joystick feature works.
 *
 * Reads the controller through the browser Gamepad API (see gamepad-store),
 * maps axes/buttons to RC channels with per-channel calibration, and streams
 * RC_CHANNELS_OVERRIDE to the flight controller while the override is enabled.
 */

import { useEffect } from 'react';
import { useGamepadStore, type ChannelConfig } from '../../stores/gamepad-store';
import { useConnectionStore } from '../../stores/connection-store';
import { useTelemetryStore } from '../../stores/telemetry-store';
import { PanelContainer, SectionTitle } from './panel-utils';

// =============================================================================
// Small presentational helpers
// =============================================================================

function ChannelBar({ label, pwm, active }: { label: string; pwm: number; active: boolean }) {
  // 0 = "ignore" sentinel — show as inactive.
  const isIgnored = pwm === 0;
  const pct = isIgnored ? 0 : Math.max(0, Math.min(100, ((pwm - 1000) / 1000) * 100));
  return (
    <div className="flex items-center gap-2">
      <span className="w-28 shrink-0 text-[11px] text-content-secondary truncate" title={label}>{label}</span>
      <div className="relative flex-1 h-3 rounded bg-surface-base border border-subtle overflow-hidden">
        {!isIgnored && (
          <div
            className={`absolute inset-y-0 left-0 ${active ? 'bg-blue-500' : 'bg-surface-raised'}`}
            style={{ width: `${pct}%`, transition: 'width 0.05s linear' }}
          />
        )}
        <div className="absolute inset-y-0 left-1/2 w-px bg-border" />
      </div>
      <span className="w-12 shrink-0 text-right font-mono text-[11px] text-content">
        {isIgnored ? '—' : pwm}
      </span>
    </div>
  );
}

function RawAxisRow({ index, value }: { index: number; value: number }) {
  const pct = ((value + 1) / 2) * 100;
  return (
    <div className="flex items-center gap-2">
      <span className="w-10 shrink-0 text-[10px] text-content-tertiary font-mono">A{index}</span>
      <div className="relative flex-1 h-2 rounded bg-surface-base border border-subtle overflow-hidden">
        <div className="absolute inset-y-0 left-0 bg-emerald-500/70" style={{ width: `${pct}%` }} />
        <div className="absolute inset-y-0 left-1/2 w-px bg-border" />
      </div>
      <span className="w-12 shrink-0 text-right font-mono text-[10px] text-content-secondary">{value.toFixed(2)}</span>
    </div>
  );
}

// =============================================================================
// Channel mapping editor row
// =============================================================================

function ChannelEditor({ cfg }: { cfg: ChannelConfig }) {
  const updateChannel = useGamepadStore((s) => s.updateChannel);
  const rawAxes = useGamepadStore((s) => s.rawAxes);
  const rawButtons = useGamepadStore((s) => s.rawButtons);

  const num = (v: string, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };

  return (
    <div className="rounded-lg border border-subtle bg-surface p-2 space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-content">CH{cfg.channel} · {cfg.label}</span>
        <select
          value={cfg.source}
          onChange={(e) => updateChannel(cfg.channel, { source: e.target.value as ChannelConfig['source'] })}
          className="text-[11px] bg-surface-input border border-subtle rounded px-1.5 py-1 text-content"
        >
          <option value="none">Ignore</option>
          <option value="axis">Axis</option>
          <option value="button">Button</option>
        </select>
      </div>

      {cfg.source === 'axis' && (
        <div className="space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <label className="text-[10px] text-content-secondary">Axis</label>
            <select
              value={cfg.axisIndex}
              onChange={(e) => updateChannel(cfg.channel, { axisIndex: num(e.target.value, 0) })}
              className="text-[11px] bg-surface-input border border-subtle rounded px-1.5 py-1 text-content"
            >
              {rawAxes.map((_, i) => (
                <option key={i} value={i}>A{i}</option>
              ))}
              {rawAxes.length === 0 && <option value={cfg.axisIndex}>A{cfg.axisIndex}</option>}
            </select>
            <label className="flex items-center gap-1 text-[10px] text-content-secondary">
              <input
                type="checkbox"
                checked={cfg.reverse}
                onChange={(e) => updateChannel(cfg.channel, { reverse: e.target.checked })}
              />
              Reverse
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-[10px] text-content-secondary flex items-center gap-1">
              DZ%
              <input
                type="number" min={0} max={50} value={cfg.deadzonePct}
                onChange={(e) => updateChannel(cfg.channel, { deadzonePct: num(e.target.value, 0) })}
                className="w-14 bg-surface-input border border-subtle rounded px-1 py-0.5 text-[11px] font-mono text-content"
              />
            </label>
            <label className="text-[10px] text-content-secondary flex items-center gap-1">
              Expo%
              <input
                type="number" min={0} max={100} value={cfg.expoPct}
                onChange={(e) => updateChannel(cfg.channel, { expoPct: num(e.target.value, 0) })}
                className="w-14 bg-surface-input border border-subtle rounded px-1 py-0.5 text-[11px] font-mono text-content"
              />
            </label>
          </div>
        </div>
      )}

      {cfg.source === 'button' && (
        <div className="flex items-center gap-2 flex-wrap">
          <label className="text-[10px] text-content-secondary">Button</label>
          <select
            value={cfg.buttonIndex}
            onChange={(e) => updateChannel(cfg.channel, { buttonIndex: num(e.target.value, 0) })}
            className="text-[11px] bg-surface-input border border-subtle rounded px-1.5 py-1 text-content"
          >
            {rawButtons.map((_, i) => (
              <option key={i} value={i}>B{i}</option>
            ))}
            {rawButtons.length === 0 && <option value={cfg.buttonIndex}>B{cfg.buttonIndex}</option>}
          </select>
          <select
            value={cfg.buttonMode}
            onChange={(e) => updateChannel(cfg.channel, { buttonMode: e.target.value as ChannelConfig['buttonMode'] })}
            className="text-[11px] bg-surface-input border border-subtle rounded px-1.5 py-1 text-content"
          >
            <option value="toggle">Toggle</option>
            <option value="momentary">Hold</option>
          </select>
          <label className="flex items-center gap-1 text-[10px] text-content-secondary">
            <input
              type="checkbox"
              checked={cfg.reverse}
              onChange={(e) => updateChannel(cfg.channel, { reverse: e.target.checked })}
            />
            Reverse
          </label>
        </div>
      )}

      {cfg.source !== 'none' && (
        <div className="grid grid-cols-2 gap-2">
          <label className="text-[10px] text-content-secondary flex items-center gap-1">
            Min
            <input
              type="number" min={800} max={2200} value={cfg.min}
              onChange={(e) => updateChannel(cfg.channel, { min: num(e.target.value, 1000) })}
              className="w-16 bg-surface-input border border-subtle rounded px-1 py-0.5 text-[11px] font-mono text-content"
            />
          </label>
          <label className="text-[10px] text-content-secondary flex items-center gap-1">
            Max
            <input
              type="number" min={800} max={2200} value={cfg.max}
              onChange={(e) => updateChannel(cfg.channel, { max: num(e.target.value, 2000) })}
              className="w-16 bg-surface-input border border-subtle rounded px-1 py-0.5 text-[11px] font-mono text-content"
            />
          </label>
        </div>
      )}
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
    refreshDevices,
    selectDevice,
    setEnabled,
    resetMapping,
    setStreamHz,
    startPolling,
    stopPolling,
  } = useGamepadStore();

  const connectionState = useConnectionStore((s) => s.connectionState);
  const isConnected = connectionState?.isConnected ?? false;
  const isMavlink = connectionState?.protocol === 'mavlink';
  const armed = useTelemetryStore((s) => s.flight.armed);

  // Start/stop the polling loop with the panel lifecycle, and keep the device
  // list fresh on hot-plug.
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

  // Failsafe: release the override automatically if the link drops.
  useEffect(() => {
    if (enabled && (!isConnected || !isMavlink)) {
      void setEnabled(false);
    }
  }, [enabled, isConnected, isMavlink, setEnabled]);

  const canEnable = isConnected && isMavlink && selectedIndex != null;

  return (
    <PanelContainer>
      <div className="space-y-3">
        {/* Device selector */}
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
            Plug in your transmitter / controller in USB joystick mode, then press a button — browsers only
            report a gamepad after the first input.
          </p>
        )}

        {/* Enable override — the hero safety control */}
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

        {/* Status line */}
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
        {streamError && (
          <p className="text-[11px] text-red-400">Stream error: {streamError}</p>
        )}
        {enabled && (
          <p className="text-[10px] text-amber-300/90 leading-snug">
            Warning: the GCS is now driving the sticks. Ensure SYSID_MYGCS matches this station and that a
            hardware failsafe / RC takeover is configured before flying.
          </p>
        )}

        {/* Live channels */}
        <div>
          <SectionTitle>Channels</SectionTitle>
          <div className="space-y-1.5">
            {channels.map((c, i) => (
              <ChannelBar
                key={c.channel}
                label={`CH${c.channel} ${c.label}`}
                pwm={liveValues[i] ?? 0}
                active={enabled && c.source !== 'none'}
              />
            ))}
          </div>
        </div>

        {/* Stream rate */}
        <div className="flex items-center gap-2">
          <label className="text-[10px] text-content-secondary">Rate</label>
          <input
            type="range" min={5} max={50} value={streamHz}
            onChange={(e) => setStreamHz(Number(e.target.value))}
            className="flex-1"
          />
          <span className="w-12 text-right text-[11px] font-mono text-content">{streamHz} Hz</span>
        </div>

        {/* Raw input monitor — helps identify axis/button indices */}
        {selectedIndex != null && (rawAxes.length > 0 || rawButtons.length > 0) && (
          <div>
            <SectionTitle>Raw Input</SectionTitle>
            <div className="space-y-1 mb-2">
              {rawAxes.map((v, i) => (
                <RawAxisRow key={i} index={i} value={v} />
              ))}
            </div>
            <div className="flex flex-wrap gap-1">
              {rawButtons.map((pressed, i) => (
                <span
                  key={i}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono border ${
                    pressed ? 'bg-blue-500/30 border-blue-500/50 text-blue-200' : 'bg-surface-base border-subtle text-content-tertiary'
                  }`}
                >
                  B{i}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Mapping editor */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <SectionTitle>Mapping</SectionTitle>
            <div className="flex gap-1">
              <button
                onClick={() => resetMapping('plane')}
                className="text-[10px] px-2 py-1 rounded bg-surface border border-subtle hover:border-default text-content-secondary hover:text-content"
              >Plane preset</button>
              <button
                onClick={() => resetMapping('empty')}
                className="text-[10px] px-2 py-1 rounded bg-surface border border-subtle hover:border-default text-content-secondary hover:text-content"
              >Clear</button>
            </div>
          </div>
          <div className="space-y-2">
            {channels.map((c) => (
              <ChannelEditor key={c.channel} cfg={c} />
            ))}
          </div>
        </div>
      </div>
    </PanelContainer>
  );
}
