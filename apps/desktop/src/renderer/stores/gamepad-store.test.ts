import { describe, it, expect } from 'vitest';
import {
  mapCenteredAxisToPwm,
  mapThrottleAxisToPwm,
  isThrottleStyleChannel,
} from './gamepad-store';

describe('mapCenteredAxisToPwm', () => {
  const aileron = { min: 1000, max: 2000, trim: 1500, dz: 0 };

  it('maps centred stick axes through trim', () => {
    expect(mapCenteredAxisToPwm(-1, -1, 0, 1, aileron)).toBe(1000);
    expect(mapCenteredAxisToPwm(0, -1, 0, 1, aileron)).toBe(1500);
    expect(mapCenteredAxisToPwm(1, -1, 0, 1, aileron)).toBe(2000);
  });

  it('snaps to trim inside FC deadzone', () => {
    const cal = { min: 1000, max: 2000, trim: 1500, dz: 20 };
    expect(mapCenteredAxisToPwm(0, -1, 0, 1, cal)).toBe(1500);
    expect(mapCenteredAxisToPwm(0.01, -1, 0, 1, cal)).toBe(1500);
  });
});

describe('mapThrottleAxisToPwm', () => {
  const throttle = { min: 988, max: 2012, trim: 988, dz: 0 };

  it('maps full stick travel linearly MIN→MAX (TRIM is idle, not centre)', () => {
    expect(mapThrottleAxisToPwm(-1, -1, 1, throttle)).toBe(988);
    expect(mapThrottleAxisToPwm(0, -1, 1, throttle)).toBe(1500);
    expect(mapThrottleAxisToPwm(1, -1, 1, throttle)).toBe(2012);
  });

  it('snaps to idle inside low-end deadzone', () => {
    const cal = { min: 988, max: 2012, trim: 988, dz: 30 };
    expect(mapThrottleAxisToPwm(-1, -1, 1, cal)).toBe(988);
    expect(mapThrottleAxisToPwm(-0.95, -1, 1, cal)).toBe(988);
  });
});

describe('isThrottleStyleChannel', () => {
  it('detects trim at minimum as throttle', () => {
    expect(isThrottleStyleChannel({ min: 988, max: 2012, trim: 988, dz: 0 })).toBe(true);
  });

  it('does not treat centred trim as throttle', () => {
    expect(isThrottleStyleChannel({ min: 1000, max: 2000, trim: 1500, dz: 0 })).toBe(false);
  });
});
