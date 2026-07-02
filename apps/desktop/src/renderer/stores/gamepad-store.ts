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
  /** Optional user label shown beside RCi in the UI. */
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

export interface JoystickMappingProfile {
  id: string;
  name: string;
  channels: ChannelConfig[];
  streamHz: number;
  updatedAt: number;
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
  profiles: JoystickMappingProfile[];
  activeProfileId: string | null;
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
  loadProfile: (id: string) => void;
  saveProfile: (name?: string, id?: string) => JoystickMappingProfile;
  deleteProfile: (id: string) => void;
  /** Start the rAF polling loop (call when the panel mounts). */
  startPolling: () => void;
  /** Stop polling + release any active override (call on unmount). */
  stopPolling: () => Promise<void>;
}

// =============================================================================
// Presets
// =============================================================================

export type PresetId = 'plane' | 'mode2' | 'empty';

const CHANNEL_COUNT = 8;

function emptyChannel(channel: number): ChannelConfig {
  return {
    channel,
    label: '',
    source: 'none',
    axisIndex: 0,
    buttonIndex: 0,
    reverse: false,
    deadzonePct: 4,
    expoPct: 0,
    min: 1000,
    max: 2000,
    buttonMode: 'toggle',
  };
}

// AETR-ish default. Typical USB RC adapters expose Sticks as axes 0-3.
function defaultChannels(preset: PresetId): ChannelConfig[] {
  const channels = Array.from({ length: CHANNEL_COUNT }, (_, i) => emptyChannel(i + 1));

  if (preset === 'plane' || preset === 'mode2') {
    channels[0] = { ...channels[0]!, source: 'axis', axisIndex: 0, reverse: false };
    channels[1] = { ...channels[1]!, source: 'axis', axisIndex: 1, reverse: true };
    channels[2] = { ...channels[2]!, source: 'axis', axisIndex: 2, reverse: true, deadzonePct: 0 };
    channels[3] = { ...channels[3]!, source: 'axis', axisIndex: 3, reverse: false };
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
  const t = (shaped + 1) / 2;
  return Math.round(cfg.min + t * (cfg.max - cfg.min));
}

function cloneChannels(channels: ChannelConfig[]): ChannelConfig[] {
  return channels.map((c) => ({ ...c }));
}

function normalizeChannels(channels: ChannelConfig[]): ChannelConfig[] {
  const byChannel = new Map(channels.map((c) => [c.channel, c]));
  return Array.from({ length: CHANNEL_COUNT }, (_, i) => {
    const ch = i + 1;
    const existing = byChannel.get(ch);
    return existing ? { ...emptyChannel(ch), ...existing, channel: ch } : emptyChannel(ch);
  });
}

// =============================================================================
// Persistence
// =============================================================================

const LEGACY_STORAGE_KEY = 'ardudeck.gamepad.config.v1';
const PROFILES_STORAGE_KEY = 'ardudeck.gamepad.profiles.v2';

interface ProfilesFile {
  profiles: JoystickMappingProfile[];
  activeId: string | null;
}

function newProfileId(): string {
  return `jp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function defaultProfileName(): string {
  return `Mapping ${new Date().toLocaleString()}`;
}

function loadProfilesFile(): ProfilesFile {
  try {
    const raw = localStorage.getItem(PROFILES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ProfilesFile;
      if (Array.isArray(parsed.profiles)) {
        return {
          profiles: parsed.profiles.map((p) => ({
            ...p,
            channels: normalizeChannels(p.channels ?? []),
            streamHz: p.streamHz ?? 25,
          })),
          activeId: parsed.activeId ?? null,
        };
      }
    }
  } catch {
    // fall through to migration
  }

  try {
    const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as { channels?: ChannelConfig[]; streamHz?: number };
      if (Array.isArray(legacy.channels) && legacy.channels.length > 0) {
        const migrated: JoystickMappingProfile = {
          id: newProfileId(),
          name: 'Imported mapping',
          channels: normalizeChannels(legacy.channels.map((c) => ({ ...c, label: c.label ?? '' }))),
          streamHz: legacy.streamHz ?? 25,
          updatedAt: Date.now(),
        };
        const file: ProfilesFile = { profiles: [migrated], activeId: migrated.id };
        saveProfilesFile(file);
        localStorage.removeItem(LEGACY_STORAGE_KEY);
        return file;
      }
    }
  } catch {
    // ignore
  }

  const created: JoystickMappingProfile = {
    id: newProfileId(),
    name: 'Default',
    channels: defaultChannels('plane'),
    streamHz: 25,
    updatedAt: Date.now(),
  };
  const file: ProfilesFile = { profiles: [created], activeId: created.id };
  saveProfilesFile(file);
  return file;
}

function saveProfilesFile(file: ProfilesFile): void {
  try {
    localStorage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(file));
  } catch {
    // non-fatal
  }
}

function persistDraft(channels: ChannelConfig[], streamHz: number, activeProfileId: string | null): void {
  if (!activeProfileId) return;
  const file = loadProfilesFile();
  const idx = file.profiles.findIndex((p) => p.id === activeProfileId);
  if (idx < 0) return;
  file.profiles[idx] = {
    ...file.profiles[idx]!,
    channels: cloneChannels(channels),
    streamHz,
    updatedAt: Date.now(),
  };
  saveProfilesFile(file);
}

// =============================================================================
// Loop state (module-scoped so it survives store re-renders)
// =============================================================================

let rafHandle: number | null = null;
let streamTimer: ReturnType<typeof setInterval> | null = null;
const toggleState = new Map<number, boolean>();
const prevButtonPressed = new Map<number, boolean>();
let lastUiUpdate = 0;
const UI_UPDATE_MS = 50;

const profilesFile = loadProfilesFile();
const activeProfile =
  profilesFile.profiles.find((p) => p.id === profilesFile.activeId) ??
  profilesFile.profiles[0] ??
  null;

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
        const hi = cfg.reverse ? cfg.min : cfg.max;
        const lo = cfg.reverse ? cfg.max : cfg.min;
        return pressed ? hi : lo;
      }
      return 0;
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

  function applyChannels(channels: ChannelConfig[], streamHz: number): void {
    toggleState.clear();
    prevButtonPressed.clear();
    const normalized = normalizeChannels(channels);
    set({
      channels: normalized,
      liveValues: normalized.map(() => 0),
      streamHz,
    });
    if (get().enabled) startStreamTimer();
  }

  const initialChannels = activeProfile?.channels ?? defaultChannels('plane');
  const initialHz = activeProfile?.streamHz ?? 25;

  return {
    devices: [],
    selectedIndex: null,
    enabled: false,
    channels: initialChannels,
    profiles: profilesFile.profiles,
    activeProfileId: activeProfile?.id ?? null,
    liveValues: initialChannels.map(() => 0),
    rawAxes: [],
    rawButtons: [],
    streamHz: initialHz,
    streamError: null,

    refreshDevices: () => {
      const devices = readDevices();
      const { selectedIndex } = get();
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
          // ignore
        }
      }
    },

    updateChannel: (channel, patch) => {
      set((s) => {
        const channels = s.channels.map((c) => (c.channel === channel ? { ...c, ...patch } : c));
        persistDraft(channels, s.streamHz, s.activeProfileId);
        const profiles = loadProfilesFile().profiles;
        return { channels, profiles };
      });
    },

    resetMapping: (preset = 'plane') => {
      const channels = defaultChannels(preset);
      const { streamHz, activeProfileId } = get();
      persistDraft(channels, streamHz, activeProfileId);
      applyChannels(channels, streamHz);
      set({ profiles: loadProfilesFile().profiles });
    },

    setStreamHz: (hz) => {
      const streamHz = Math.max(5, Math.min(60, Math.round(hz)));
      const { channels, activeProfileId } = get();
      persistDraft(channels, streamHz, activeProfileId);
      set({ streamHz, profiles: loadProfilesFile().profiles });
      if (get().enabled) startStreamTimer();
    },

    loadProfile: (id) => {
      const file = loadProfilesFile();
      const profile = file.profiles.find((p) => p.id === id);
      if (!profile) return;
      file.activeId = id;
      saveProfilesFile(file);
      applyChannels(profile.channels, profile.streamHz);
      set({ profiles: file.profiles, activeProfileId: id });
    },

    saveProfile: (name, id) => {
      const state = get();
      const file = loadProfilesFile();
      const now = Date.now();
      const channels = cloneChannels(state.channels);
      const streamHz = state.streamHz;

      if (id) {
        const idx = file.profiles.findIndex((p) => p.id === id);
        if (idx >= 0) {
          const updated: JoystickMappingProfile = {
            ...file.profiles[idx]!,
            name: name?.trim() || file.profiles[idx]!.name,
            channels,
            streamHz,
            updatedAt: now,
          };
          file.profiles[idx] = updated;
          file.activeId = updated.id;
          saveProfilesFile(file);
          set({ profiles: file.profiles, activeProfileId: updated.id });
          return updated;
        }
      }

      const created: JoystickMappingProfile = {
        id: newProfileId(),
        name: name?.trim() || defaultProfileName(),
        channels,
        streamHz,
        updatedAt: now,
      };
      file.profiles.push(created);
      file.activeId = created.id;
      saveProfilesFile(file);
      set({ profiles: file.profiles, activeProfileId: created.id });
      return created;
    },

    deleteProfile: (id) => {
      const file = loadProfilesFile();
      if (file.profiles.length <= 1) return;
      file.profiles = file.profiles.filter((p) => p.id !== id);
      if (file.activeId === id) {
        file.activeId = file.profiles[0]?.id ?? null;
      }
      saveProfilesFile(file);
      const next = file.profiles.find((p) => p.id === file.activeId);
      if (next) {
        applyChannels(next.channels, next.streamHz);
      }
      set({ profiles: file.profiles, activeProfileId: file.activeId });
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
