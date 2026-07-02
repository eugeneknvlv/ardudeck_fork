/**
 * Gamepad / USB Joystick Store
 *
 * Reads a physical RC transmitter (or any controller) connected to the
 * computer as a USB game controller via the browser Gamepad API — no native
 * dependency required, Chromium exposes it directly inside Electron.
 *
 * Axis/button values are mapped to RC channel PWM using per-channel expo /
 * reverse and the vehicle's RCx_MIN / MAX / TRIM / DZ parameters when
 * connected (1000–2000 µs before connect). Streamed to the flight controller
 * as RC_CHANNELS_OVERRIDE via the main process.
 */

import { create } from 'zustand';
import { useConnectionStore } from './connection-store';
import { useParameterStore } from './parameter-store';

// =============================================================================
// Types
// =============================================================================

export type ButtonMode = 'momentary' | 'toggle';

export interface ChannelConfig {
  /** RC channel number (1-18). */
  channel: number;
  /** Optional user label shown beside RCi in the UI. */
  label: string;
  /**
   * Combined gamepad input index: 0..axes-1 = stick axes, axes.. = buttons.
   * null = unmapped (PWM 0 → FC ignores).
   */
  inputIndex: number | null;
  /** Invert the axis / swap button endpoints. */
  reverse: boolean;
  /** Exponential softening of stick response, percent (0-100). Axis inputs only. */
  expoPct: number;
  /** How a button behaves: hold (momentary) or latch (toggle). */
  buttonMode: ButtonMode;
}

export interface RcChannelCalibration {
  min: number;
  max: number;
  trim: number;
  dz: number;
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
  createNewProfile: () => void;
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

const JOYSTICK_PARAMS_WAIT_MESSAGE = 'Дождитесь загрузки параметров для включения джойстика';

export { JOYSTICK_PARAMS_WAIT_MESSAGE };

/** Legacy persisted channels used axis/button source kinds. */
interface LegacyChannelConfig extends Partial<ChannelConfig> {
  source?: 'axis' | 'button' | 'none';
  axisIndex?: number;
  buttonIndex?: number;
}

function emptyChannel(channel: number): ChannelConfig {
  return {
    channel,
    label: '',
    inputIndex: null,
    reverse: false,
    expoPct: 0,
    buttonMode: 'toggle',
  };
}

function defaultChannels(preset: PresetId): ChannelConfig[] {
  const channels = Array.from({ length: CHANNEL_COUNT }, (_, i) => emptyChannel(i + 1));

  if (preset === 'plane' || preset === 'mode2') {
    channels[0] = { ...channels[0]!, inputIndex: 0, reverse: false };
    channels[1] = { ...channels[1]!, inputIndex: 1, reverse: true };
    channels[2] = { ...channels[2]!, inputIndex: 2, reverse: true };
    channels[3] = { ...channels[3]!, inputIndex: 3, reverse: false };
    channels[4] = { ...channels[4]!, inputIndex: 4, buttonMode: 'toggle' };
  }

  return channels;
}

// =============================================================================
// Calibration math
// =============================================================================

/** Gamepad API axis range (sticks report roughly -1..+1, centre 0). */
const GAMEPAD_AXIS_RAW_MIN = -1;
const GAMEPAD_AXIS_RAW_MAX = 1;
const GAMEPAD_AXIS_RAW_CENTER = 0;

/** Button raw range before mapping to FC endpoints. */
const GAMEPAD_BUTTON_RAW_OFF = 0;
const GAMEPAD_BUTTON_RAW_ON = 1;

export function getRcChannelCalibration(rcChannel: number, fcConnected: boolean): RcChannelCalibration {
  if (!fcConnected) {
    return { min: 1000, max: 2000, trim: 1500, dz: 0 };
  }
  const params = useParameterStore.getState().parameters;
  return {
    min: (params.get(`RC${rcChannel}_MIN`)?.value as number) ?? 1000,
    max: (params.get(`RC${rcChannel}_MAX`)?.value as number) ?? 2000,
    trim: (params.get(`RC${rcChannel}_TRIM`)?.value as number) ?? 1500,
    dz: (params.get(`RC${rcChannel}_DZ`)?.value as number) ?? 0,
  };
}

/** RC channel number that carries throttle (RCMAP_THROTTLE, default RC3). */
export function getThrottleRcChannel(fcConnected: boolean): number {
  if (!fcConnected) return 3;
  const params = useParameterStore.getState().parameters;
  return (params.get('RCMAP_THROTTLE')?.value as number) ?? 3;
}

/**
 * Throttle-style channel: TRIM sits at idle (near MIN), not at stick centre.
 * ArduPilot sets RCx_TRIM = RCx_MIN during throttle calibration.
 */
export function isThrottleStyleChannel(cal: RcChannelCalibration): boolean {
  const span = cal.max - cal.min;
  if (span <= 0) return false;
  return Math.abs(cal.trim - cal.min) <= span * 0.05;
}

function isFcConnected(): boolean {
  const state = useConnectionStore.getState().connectionState;
  return Boolean(state?.isConnected && state.protocol === 'mavlink');
}


/** RC channel numbers that have an RCx_MIN entry in the loaded parameter set. */
function discoveredRcChannels(parameters: Map<string, unknown>): number[] {
  const channels = new Set<number>();
  for (const id of parameters.keys()) {
    const match = /^RC(\d+)_MIN$/.exec(id);
    if (match) channels.add(Number(match[1]));
  }
  return [...channels];
}

/** At least one RC channel mapped to a gamepad input. */
export function hasMappedJoystickChannels(channels: ChannelConfig[]): boolean {
  return channels.some((c) => c.inputIndex != null);
}

/**
 * All RC calibration params needed before streaming: RC1..8 (panel) plus every
 * RCx_MIN discovered on the vehicle (e.g. RC9–16) must have matching MIN/MAX.
 */
export function areRcParamsReadyForJoystick(fcConnected: boolean): boolean {
  if (!fcConnected) return false;
  const { isLoading, paramCount, parameters } = useParameterStore.getState();
  if (isLoading || paramCount === 0) return false;

  const required = new Set<number>();
  for (let ch = 1; ch <= CHANNEL_COUNT; ch++) required.add(ch);
  for (const ch of discoveredRcChannels(parameters)) required.add(ch);

  if (required.size === 0) return false;

  return [...required].every(
    (ch) => parameters.has(`RC${ch}_MIN`) && parameters.has(`RC${ch}_MAX`),
  );
}

export function canStartJoystickOverride(state: {
  selectedIndex: number | null;
  channels: ChannelConfig[];
  fcConnected: boolean;
}): { ok: boolean; reason?: string } {
  if (!state.fcConnected) {
    return { ok: false, reason: 'Connect to a vehicle to enable joystick control.' };
  }
  if (state.selectedIndex == null) {
    return { ok: false, reason: 'Select a USB controller.' };
  }
  if (!areRcParamsReadyForJoystick(state.fcConnected)) {
    return { ok: false, reason: JOYSTICK_PARAMS_WAIT_MESSAGE };
  }
  if (!hasMappedJoystickChannels(state.channels)) {
    return { ok: false, reason: 'Map at least one RC channel before enabling override.' };
  }
  return { ok: true };
}

/** Resolve combined CH index to axis or button on the active gamepad. */
export function resolveGamepadInput(
  inputIndex: number,
  axisCount: number,
): { kind: 'axis' | 'button'; index: number } {
  if (inputIndex >= 1000) {
    return { kind: 'button', index: inputIndex - 1000 };
  }
  if (inputIndex >= axisCount) {
    return { kind: 'button', index: inputIndex - axisCount };
  }
  return { kind: 'axis', index: inputIndex };
}

/** Apply expo and reverse to a raw stick value (before endpoint mapping). */
function shapeAxis(raw: number, reverse: boolean, expoPct: number): number {
  let v = raw;
  const expo = expoPct / 100;
  if (expo > 0) {
    const sign = Math.sign(v) || 1;
    const abs = Math.min(1, Math.abs(v));
    const shaped = (1 - expo) * abs + expo * abs * abs * abs;
    v = sign * shaped;
  }
  if (reverse) v = -v;
  return v;
}

/**
 * Map a centred stick axis (roll/pitch/yaw): raw centre → TRIM, extremes → MIN/MAX.
 */
export function mapCenteredAxisToPwm(
  raw: number,
  rawMin: number,
  rawCenter: number,
  rawMax: number,
  cal: RcChannelCalibration,
): number {
  const { min, max, trim, dz } = cal;
  let pwm: number;

  if (raw <= rawCenter) {
    const span = rawCenter - rawMin;
    const t = span > 0 ? (raw - rawMin) / span : 0;
    pwm = min + t * (trim - min);
  } else {
    const span = rawMax - rawCenter;
    const t = span > 0 ? (raw - rawCenter) / span : 0;
    pwm = trim + t * (max - trim);
  }

  if (dz > 0 && pwm >= trim - dz && pwm <= trim + dz) {
    pwm = trim;
  }

  return Math.round(Math.max(min, Math.min(max, pwm)));
}

/**
 * Map a throttle axis: full stick travel MIN→MAX. TRIM marks idle at bottom, not axis centre.
 * Matches Mission Planner / real RX behaviour.
 */
export function mapThrottleAxisToPwm(
  raw: number,
  rawMin: number,
  rawMax: number,
  cal: RcChannelCalibration,
): number {
  const { min, max, dz } = cal;
  const span = rawMax - rawMin;
  const t = span > 0 ? (raw - rawMin) / span : 0;
  let pwm = min + t * (max - min);

  // Throttle deadzone sits at the low end (idle), not around TRIM/mid-stick.
  if (dz > 0 && pwm <= min + dz) {
    pwm = min;
  }

  return Math.round(Math.max(min, Math.min(max, pwm)));
}

/** @deprecated alias kept for tests */
export const mapRawToPwm = mapCenteredAxisToPwm;

function axisRawToPwm(
  raw: number,
  reverse: boolean,
  expoPct: number,
  cal: RcChannelCalibration,
  rcChannel: number,
  fcConnected: boolean,
): number {
  const shaped = shapeAxis(raw, reverse, expoPct);
  const clamped = Math.max(GAMEPAD_AXIS_RAW_MIN, Math.min(GAMEPAD_AXIS_RAW_MAX, shaped));
  const throttleCh = getThrottleRcChannel(fcConnected);
  if (rcChannel === throttleCh || isThrottleStyleChannel(cal)) {
    return mapThrottleAxisToPwm(clamped, GAMEPAD_AXIS_RAW_MIN, GAMEPAD_AXIS_RAW_MAX, cal);
  }
  return mapCenteredAxisToPwm(
    clamped,
    GAMEPAD_AXIS_RAW_MIN,
    GAMEPAD_AXIS_RAW_CENTER,
    GAMEPAD_AXIS_RAW_MAX,
    cal,
  );
}

function buttonRawToPwm(pressed: boolean, reverse: boolean, cal: RcChannelCalibration): number {
  const raw = pressed ? GAMEPAD_BUTTON_RAW_ON : GAMEPAD_BUTTON_RAW_OFF;
  const lo = reverse ? cal.max : cal.min;
  const hi = reverse ? cal.min : cal.max;
  return mapThrottleAxisToPwm(raw, GAMEPAD_BUTTON_RAW_OFF, GAMEPAD_BUTTON_RAW_ON, {
    ...cal,
    min: lo,
    max: hi,
  });
}

function cloneChannels(channels: ChannelConfig[]): ChannelConfig[] {
  return channels.map((c) => ({ ...c }));
}

function migrateLegacyChannel(channel: number, raw: LegacyChannelConfig): ChannelConfig {
  const base = emptyChannel(channel);
  if (!raw) return base;

  // Current on-disk format — inputIndex is authoritative; do not require legacy `source`.
  if (Object.prototype.hasOwnProperty.call(raw, 'inputIndex')) {
    return {
      ...base,
      label: raw.label ?? '',
      inputIndex: raw.inputIndex ?? null,
      reverse: raw.reverse ?? false,
      expoPct: raw.expoPct ?? 0,
      buttonMode: raw.buttonMode ?? 'toggle',
    };
  }

  if (raw.source === 'none') {
    return { ...base, label: raw.label ?? '' };
  }
  if (raw.source === 'axis') {
    return {
      ...base,
      label: raw.label ?? '',
      inputIndex: raw.axisIndex ?? 0,
      reverse: raw.reverse ?? false,
      expoPct: raw.expoPct ?? 0,
      buttonMode: raw.buttonMode ?? 'toggle',
    };
  }
  if (raw.source === 'button') {
    return {
      ...base,
      label: raw.label ?? '',
      inputIndex: 1000 + (raw.buttonIndex ?? 0),
      reverse: raw.reverse ?? false,
      expoPct: 0,
      buttonMode: raw.buttonMode ?? 'toggle',
    };
  }

  return { ...base, label: raw.label ?? '' };
}

function normalizeChannels(channels: ChannelConfig[] | LegacyChannelConfig[]): ChannelConfig[] {
  const byChannel = new Map(
    channels.map((c, i) => {
      const ch = (c as ChannelConfig).channel ?? i + 1;
      return [ch, migrateLegacyChannel(ch, c as LegacyChannelConfig)];
    }),
  );
  return Array.from({ length: CHANNEL_COUNT }, (_, i) => {
    const ch = i + 1;
    return byChannel.get(ch) ?? emptyChannel(ch);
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

function sanitizeProfileName(name: string): string {
  return name === 'Imported mapping' ? defaultProfileName() : name;
}

function loadProfilesFile(): ProfilesFile {
  try {
    const raw = localStorage.getItem(PROFILES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ProfilesFile;
      if (Array.isArray(parsed.profiles)) {
        const profiles = parsed.profiles.map((p) => ({
          ...p,
          name: sanitizeProfileName(p.name),
          channels: normalizeChannels(p.channels ?? []),
          streamHz: p.streamHz ?? 25,
        }));
        const renamed = profiles.some((p, i) => p.name !== parsed.profiles[i]?.name);
        const file = { profiles, activeId: parsed.activeId ?? null };
        if (renamed) saveProfilesFile(file);
        return file;
      }
    }
  } catch {
    // fall through to migration
  }

  try {
    const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as { channels?: LegacyChannelConfig[]; streamHz?: number };
      if (Array.isArray(legacy.channels) && legacy.channels.length > 0) {
        const migrated: JoystickMappingProfile = {
          id: newProfileId(),
          name: defaultProfileName(),
          channels: normalizeChannels(legacy.channels),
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
    const axisCount = rawAxes.length;
    const fcConnected = isFcConnected();

    const values = channels.map((cfg, idx) => {
      if (cfg.inputIndex == null) return 0;

      const resolved = resolveGamepadInput(cfg.inputIndex, axisCount);
      const cal = getRcChannelCalibration(cfg.channel, fcConnected);

      if (resolved.kind === 'axis') {
        const raw = pad.axes[resolved.index] ?? 0;
        return axisRawToPwm(raw, cfg.reverse, cfg.expoPct, cal, cfg.channel, fcConnected);
      }

      const btn = pad.buttons[resolved.index];
      const pressed = btn ? btn.pressed : false;
      let on = pressed;
      if (cfg.buttonMode === 'toggle') {
        const prev = prevButtonPressed.get(idx) ?? false;
        if (pressed && !prev) {
          toggleState.set(idx, !(toggleState.get(idx) ?? false));
        }
        prevButtonPressed.set(idx, pressed);
        on = toggleState.get(idx) ?? false;
      }
      return buttonRawToPwm(on, cfg.reverse, cal);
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
        const s = get();
        const gate = canStartJoystickOverride({
          selectedIndex: s.selectedIndex,
          channels: s.channels,
          fcConnected: isFcConnected(),
        });
        if (!gate.ok) {
          set({ streamError: gate.reason ?? 'Cannot enable override' });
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
      set((s) => ({
        channels: s.channels.map((c) => (c.channel === channel ? { ...c, ...patch } : c)),
      }));
    },

    resetMapping: (preset = 'plane') => {
      const channels = defaultChannels(preset);
      applyChannels(channels, get().streamHz);
    },

    setStreamHz: (hz) => {
      const streamHz = Math.max(5, Math.min(60, Math.round(hz)));
      set({ streamHz });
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

    createNewProfile: () => {
      applyChannels(defaultChannels('empty'), get().streamHz);
      set({ activeProfileId: null });
    },

    saveProfile: (name, id) => {
      const state = get();
      const file = loadProfilesFile();
      const now = Date.now();
      const channels = normalizeChannels(cloneChannels(state.channels));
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
          set({ channels, profiles: file.profiles, activeProfileId: updated.id, streamHz });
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
      set({ channels, profiles: file.profiles, activeProfileId: created.id, streamHz });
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
