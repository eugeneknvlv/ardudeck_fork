/**
 * Shared helpers for spawning GStreamer Python sidecars (appsink + native embed).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';

export interface PythonLaunch {
  command: string;
  /** Extra args before the script path, e.g. `['-3']` for `py -3 script.py`. */
  prefixArgs: string[];
}

let cachedGstBinary: string | null | undefined;
let cachedPythonLaunches: PythonLaunch[] | undefined;

/** Locate gst-launch-1.0 via installer env vars, common dirs, or PATH. */
export function getGStreamerLaunchBinary(): string {
  if (cachedGstBinary !== undefined && cachedGstBinary !== null) {
    return cachedGstBinary;
  }

  const exe = process.platform === 'win32' ? 'gst-launch-1.0.exe' : 'gst-launch-1.0';
  const candidates: string[] = [];

  for (const key of Object.keys(process.env)) {
    if (/^GSTREAMER_1_0_ROOT_/i.test(key)) {
      const root = process.env[key];
      if (root) candidates.push(join(root, 'bin', exe));
    }
  }

  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\gstreamer\\1.0\\msvc_x86_64\\bin\\gst-launch-1.0.exe',
      'C:\\Program Files\\gstreamer\\1.0\\mingw_x86_64\\bin\\gst-launch-1.0.exe',
      'C:\\gstreamer\\1.0\\msvc_x86_64\\bin\\gst-launch-1.0.exe',
      'C:\\gstreamer\\1.0\\mingw_x86_64\\bin\\gst-launch-1.0.exe',
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Library/Frameworks/GStreamer.framework/Commands/gst-launch-1.0',
      '/opt/homebrew/bin/gst-launch-1.0',
      '/usr/local/bin/gst-launch-1.0',
    );
  } else {
    candidates.push('/usr/bin/gst-launch-1.0', '/usr/local/bin/gst-launch-1.0');
  }

  for (const p of candidates) {
    if (existsSync(p)) {
      cachedGstBinary = p;
      return p;
    }
  }

  cachedGstBinary = exe;
  return exe;
}

export function getGStreamerBinDir(): string | null {
  const gstLaunch = getGStreamerLaunchBinary();
  if (gstLaunch.includes('\\') || gstLaunch.includes('/')) {
    return join(gstLaunch, '..');
  }
  return null;
}

export function gstreamerChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const binDir = getGStreamerBinDir();
  if (binDir) {
    env.PATH = `${binDir}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? ''}`;
  }
  return env;
}

function pushUniqueLaunch(list: PythonLaunch[], launch: PythonLaunch): void {
  const key = `${launch.command}\0${launch.prefixArgs.join('\0')}`;
  if (list.some((l) => `${l.command}\0${l.prefixArgs.join('\0')}` === key)) return;
  list.push(launch);
}

function windowsPythonCandidates(): string[] {
  const paths: string[] = [];
  const roots = [
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'Python') : null,
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Python') : null,
    'C:\\Python314',
    'C:\\Python313',
    'C:\\Python312',
    'C:\\Python311',
    'C:\\Python310',
  ].filter((p): p is string => Boolean(p));

  for (const root of roots) {
    if (!existsSync(root)) continue;
    const direct = join(root, 'python.exe');
    if (existsSync(direct)) paths.push(direct);
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const exe = join(root, entry.name, 'python.exe');
        if (existsSync(exe)) paths.push(exe);
      }
    } catch {
      // ignore unreadable dirs
    }
  }

  try {
    const out = execFileSync('where.exe', ['python'], { encoding: 'utf8', windowsHide: true }).trim();
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim();
      if (p && existsSync(p)) paths.push(p);
    }
  } catch {
    // python not on PATH
  }

  return paths;
}

/** Resolve Python executables to try (absolute paths first; `py` only when present). */
export function resolvePythonLaunches(): PythonLaunch[] {
  if (cachedPythonLaunches) return cachedPythonLaunches;

  const launches: PythonLaunch[] = [];

  if (process.platform === 'win32') {
    for (const p of windowsPythonCandidates()) {
      pushUniqueLaunch(launches, { command: p, prefixArgs: [] });
    }

    try {
      execFileSync('where.exe', ['py'], { encoding: 'utf8', windowsHide: true });
      pushUniqueLaunch(launches, { command: 'py', prefixArgs: ['-3'] });
    } catch {
      // py launcher not installed — skip (avoids ENOENT)
    }
  }

  pushUniqueLaunch(launches, { command: 'python3', prefixArgs: [] });
  pushUniqueLaunch(launches, { command: 'python', prefixArgs: [] });

  cachedPythonLaunches = launches;
  return launches;
}

export function resolveBundledPythonScript(scriptName: string): string | null {
  const platform = process.platform === 'win32' ? 'win32' : process.platform;
  const appPath = app.getAppPath();
  const isAsar = appPath.includes('app.asar');

  const candidates = isAsar
    ? [join(appPath.replace('app.asar', 'app.asar.unpacked'), 'resources', 'bin', platform, scriptName)]
    : [
        join(appPath, 'resources', 'bin', platform, scriptName),
        join(appPath, '..', 'resources', 'bin', platform, scriptName),
      ];

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}
