/**
 * Gamepad / USB Joystick Store
 *
 * Reads a physical RC transmitter (or any controller) connected to the
 * computer as a USB game controller via the browser Gamepad API — no native
 * dependency required, Chromium exposes it directly inside Electron.
 *
 * Axis/button values are mapped to RC channel PWM (1000-2000) using a
 * per-channel calibration (reverse, deadzone, expo, endpoints) and streamed to
 * the flight controller as RC_CHANNELS_OVERRIDE at a fixed rate via the main
 * process (see ipc-handlers `rc-override:stream`). This mirrors how Mission
 * Planner's joystick feature drives ArduPlane / QuadPlane through the mixer.
 *
 * Safety:
 * - Override is OFF by default; the user must explicitly enable it.
 * - Streaming stops (and the override is released) on disconnect, panel close,
 *   or when the gamepad disappears.
 * - The main process runs an independent watchdog that releases the override
 *   if this stream ever stalls.
 */

import { create } from 'zustand';

// =============================================================================
// Types
// =============================================================================

export type ChannelSourceKind = 'axis' | 'button' | 'none';
export type ButtonMode = 'momentary' | 'toggle';

export interface ChannelConfig {
  /** RC channel number (1-18). */
  channel: number;
  /** Human label for the UI (e.g. "Roll", "Throttle", "Flight Mode"). */
  label: string;
  /** What drives this channel. */
  source: ChannelSourceKind;
  /** Gamepad axis index (when source = 'axis'). */
  axisIndex: number;
  /** Gamepad button index (when source = 'button'). */
  buttonIndex: number;
  /** Invert the axis / swap button endpoints. */
  reverse: boolean;
  /** Deadzone around centre, percent of full travel (0-50). Axis only. */
  deadzonePct: number;
  /** Exponential softening of stick response, percent (0-100). Axis only. */
  expoPct: number;
  /** Output PWM at full-low. */
  min: number;
  /** Output PWM at full-high. */
  max: number;
  /** How a button behaves: hold (momentary) or latch (toggle). */
  buttonMode: ButtonMode;
}

export interface GamepadDevice {
  index: number;
  id: string;
  axes: number;
  buttons: number;
}

interface GamepadState {
  devices: GamepadDevice[];
  selectedIndex: number | null;
  /** Override actively streaming to the FC. */
  enabled: boolean;
  /** Per-channel mapping/calibration. */
  channels: ChannelConfig[];
  /** Live computed PWM per channel, for UI bars. */
  liveValues: number[];
  /** Live raw axis values for the calibration UI. */
  rawAxes: number[];
  /** Live raw button states for the calibration UI. */
  rawButtons: boolean[];
  /** Streaming rate in Hz. */
  streamHz: number;
  /** Last stream error surfaced from main. */
  streamError: string | null;

  refreshDevices: () => void;
  selectDevice: (index: number | null) => void;
  setEnabled: (enabled: boolean) => Promise<void>;
  updateChannel: (channel: number, patch: Partial<ChannelConfig>) => void;
  resetMapping: (preset?: PresetId) => void;
  setStreamHz: (hz: number) => void;
  /** Start the rAF polling loop (call when the panel mounts). */
  startPolling: () => void;
  /** Stop polling + release any active override (call on unmount). */
  stopPolling: () => Promise<void>;
}

// =============================================================================
// Presets
// =============================================================================

export type PresetId = 'plane' | 'mode2' | 'empty';

// AETR-ish default. Typical USB RC adapters expose Sticks as axes 0-3.
// Axis 0 = right horizontal (Roll/Aileron), 1 = right vertical (Pitch),
// 2 = left vertical (Throttle), 3 = left horizontal (Yaw/Rudder).
// Browsers report "up" as negative on vertical axes, so pitch/throttle are
// reversed by default to get stick-up = high PWM.
function defaultChannels(preset: PresetId): ChannelConfig[] {
  const base = (channel: number, label: string): ChannelConfig => ({
    channel,
    label,
    source: 'none',
    axisIndex: 0,
    buttonIndex: 0,
    reverse: false,
    deadzonePct: 4,
    expoPct: 0,
    min: 1000,
    max: 2000,
    buttonMode: 'toggle',
  });

  const channels: ChannelConfig[] = [
    base(1, 'Roll / Aileron'),
    base(2, 'Pitch / Elevator'),
    base(3, 'Throttle'),
    base(4, 'Yaw / Rudder'),
    base(5, 'Flight Mode'),
    base(6, 'AUX2'),
    base(7, 'AUX3'),
    base(8, 'AUX4'),
  ];

  if (preset === 'plane' || preset === 'mode2') {
    channels[0] = { ...channels[0]!, source: 'axis', axisIndex: 0, reverse: false };
    channels[1] = { ...channels[1]!, source: 'axis', axisIndex: 1, reverse: true };
    channels[2] = { ...channels[2]!, source: 'axis', axisIndex: 2, reverse: true, deadzonePct: 0 };
    channels[3] = { ...channels[3]!, source: 'axis', axisIndex: 3, reverse: false };
    // Flight mode on a button by default (toggle two positions); the user can
    // remap to a 3-position switch axis in the panel.
    channels[4] = { ...channels[4]!, source: 'button', buttonIndex: 0, buttonMode: 'toggle' };
  }

  return channels;
}

// =============================================================================
// Calibration math
// =============================================================================

/** Apply deadzone (recentred), expo and reverse to a raw -1..1 axis value. */
function shapeAxis(raw: number, cfg: ChannelConfig): number {
  let v = Math.max(-1, Math.min(1, raw));
  const dz = cfg.deadzonePct / 100;
  if (dz > 0) {
    if (Math.abs(v) <= dz) {
      v = 0;
    } else {
      // Rescale the remaining travel so motion resumes smoothly past the dz.
      v = (v - Math.sign(v) * dz) / (1 - dz);
    }
  }
  const expo = cfg.expoPct / 100;
  if (expo > 0) {
    v = (1 - expo) * v + expo * v * v * v;
  }
  if (cfg.reverse) v = -v;
  return Math.max(-1, Math.min(1, v));
}

/** Map a shaped -1..1 value to the channel's [min,max] PWM band. */
function axisToPwm(shaped: number, cfg: ChannelConfig): number {
  const t = (shaped + 1) / 2; // 0..1
  return Math.round(cfg.min + t * (cfg.max - cfg.min));
}

// =============================================================================
// Persistence (localStorage — mapping is per-machine, like a controller setup)
// =============================================================================

const STORAGE_KEY = 'ardudeck.gamepad.config.v1';

interface PersistedConfig {
  channels: ChannelConfig[];
  streamHz: number;
}

function loadPersisted(): PersistedConfig | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedConfig;
    if (!Array.isArray(parsed.channels) || parsed.channels.length === 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

function savePersisted(channels: ChannelConfig[], streamHz: number): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ channels, streamHz } satisfies PersistedConfig));
  } catch {
    // storage unavailable — non-fatal
  }
}

// =============================================================================
// Loop state (module-scoped so it survives store re-renders)
// =============================================================================

let rafHandle: number | null = null;
let streamTimer: ReturnType<typeof setInterval> | null = null;
// Toggle latches per channel index (for buttonMode = 'toggle').
const toggleState = new Map<number, boolean>();
const prevButtonPressed = new Map<number, boolean>();
// UI is updated at a throttled rate to avoid 60fps re-renders.
let lastUiUpdate = 0;
const UI_UPDATE_MS = 50;

// =============================================================================
// Store
// =============================================================================

export const useGamepadStore = create<GamepadState>((set, get) => {
  function readDevices(): GamepadDevice[] {
    if (typeof navigator === 'undefined' || !navigator.getGamepads) return [];
    const pads = navigator.getGamepads();
    const out: GamepadDevice[] = [];
    for (const p of pads) {
      if (!p) continue;
      out.push({ index: p.index, id: p.id, axes: p.axes.length, buttons: p.buttons.length });
    }
    return out;
  }

  /** Compute PWM for every channel from the selected gamepad's current state. */
  function computeChannels(): { values: number[]; rawAxes: number[]; rawButtons: boolean[] } {
    const { selectedIndex, channels } = get();
    const empty = { values: channels.map(() => 0), rawAxes: [], rawButtons: [] };
    if (selectedIndex == null || typeof navigator === 'undefined' || !navigator.getGamepads) {
      return empty;
    }
    const pad = navigator.getGamepads()[selectedIndex];
    if (!pad) return empty;

    const rawAxes = Array.from(pad.axes);
    const rawButtons = pad.buttons.map((b) => b.pressed);

    const values = channels.map((cfg, idx) => {
      if (cfg.source === 'axis') {
        const raw = pad.axes[cfg.axisIndex] ?? 0;
        return axisToPwm(shapeAxis(raw, cfg), cfg);
      }
      if (cfg.source === 'button') {
        const btn = pad.buttons[cfg.buttonIndex];
        const pressed = btn ? btn.pressed : false;
        if (cfg.buttonMode === 'toggle') {
          const prev = prevButtonPressed.get(idx) ?? false;
          if (pressed && !prev) {
            toggleState.set(idx, !(toggleState.get(idx) ?? false));
          }
          prevButtonPressed.set(idx, pressed);
          const on = toggleState.get(idx) ?? false;
          const hi = cfg.reverse ? cfg.min : cfg.max;
          const lo = cfg.reverse ? cfg.max : cfg.min;
          return on ? hi : lo;
        }
        // momentary
        const hi = cfg.reverse ? cfg.min : cfg.max;
        const lo = cfg.reverse ? cfg.max : cfg.min;
        return pressed ? hi : lo;
      }
      return 0; // 'none' → ignore channel on the FC
    });

    return { values, rawAxes, rawButtons };
  }

  function tick(): void {
    const { values, rawAxes, rawButtons } = computeChannels();
    const now = performance.now();
    if (now - lastUiUpdate >= UI_UPDATE_MS) {
      lastUiUpdate = now;
      set({ liveValues: values, rawAxes, rawButtons });
    }
    rafHandle = requestAnimationFrame(tick);
  }

  async function streamOnce(): Promise<void> {
    const state = get();
    if (!state.enabled) return;
    const { values } = computeChannels();
    try {
      const res = await window.electronAPI.rcOverrideStream(values);
      if (!res.success && res.error) {
        set({ streamError: res.error });
      } else if (state.streamError) {
        set({ streamError: null });
      }
    } catch (err) {
      set({ streamError: err instanceof Error ? err.message : 'stream failed' });
    }
  }

  function startStreamTimer(): void {
    if (streamTimer) clearInterval(streamTimer);
    const hz = Math.max(5, Math.min(60, get().streamHz));
    streamTimer = setInterval(() => void streamOnce(), Math.round(1000 / hz));
  }

  function stopStreamTimer(): void {
    if (streamTimer) {
      clearInterval(streamTimer);
      streamTimer = null;
    }
  }

  const persisted = loadPersisted();
  const initialChannels = persisted?.channels ?? defaultChannels('plane');
  const initialHz = persisted?.streamHz ?? 25;

  return {
    devices: [],
    selectedIndex: null,
    enabled: false,
    channels: initialChannels,
    liveValues: initialChannels.map(() => 0),
    rawAxes: [],
    rawButtons: [],
    streamHz: initialHz,
    streamError: null,

    refreshDevices: () => {
      const devices = readDevices();
      const { selectedIndex } = get();
      // Auto-select the first device if none chosen yet.
      const nextSelected =
        selectedIndex != null && devices.some((d) => d.index === selectedIndex)
          ? selectedIndex
          : devices[0]?.index ?? null;
      set({ devices, selectedIndex: nextSelected });
    },

    selectDevice: (index) => {
      toggleState.clear();
      prevButtonPressed.clear();
      set({ selectedIndex: index });
    },

    setEnabled: async (enabled) => {
      if (enabled) {
        // Safety: never enable unless a device is selected.
        if (get().selectedIndex == null) {
          set({ streamError: 'No joystick selected' });
          return;
        }
        set({ enabled: true, streamError: null });
        startStreamTimer();
      } else {
        set({ enabled: false });
        stopStreamTimer();
        try {
          await window.electronAPI.rcOverrideRelease();
        } catch {
          // ignore — disconnect path will also release
        }
      }
    },

    updateChannel: (channel, patch) => {
      set((s) => {
        const channels = s.channels.map((c) => (c.channel === channel ? { ...c, ...patch } : c));
        savePersisted(channels, s.streamHz);
        return { channels };
      });
    },

    resetMapping: (preset = 'plane') => {
      toggleState.clear();
      prevButtonPressed.clear();
      const channels = defaultChannels(preset);
      savePersisted(channels, get().streamHz);
      set({ channels, liveValues: channels.map(() => 0) });
    },

    setStreamHz: (hz) => {
      const streamHz = Math.max(5, Math.min(60, Math.round(hz)));
      savePersisted(get().channels, streamHz);
      set({ streamHz });
      if (get().enabled) startStreamTimer();
    },

    startPolling: () => {
      if (rafHandle == null) {
        rafHandle = requestAnimationFrame(tick);
      }
      get().refreshDevices();
    },

    stopPolling: async () => {
      if (rafHandle != null) {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
      stopStreamTimer();
      if (get().enabled) {
        set({ enabled: false });
        try {
          await window.electronAPI.rcOverrideRelease();
        } catch {
          // ignore
        }
      }
    },
  };
});
