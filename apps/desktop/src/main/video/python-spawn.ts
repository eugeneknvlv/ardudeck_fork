/**
 * Spawn a bundled GStreamer Python sidecar with resolved Python executable.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { gstreamerChildEnv, resolvePythonLaunches, type PythonLaunch } from './gstreamer-python.js';

export interface PythonSpawnHandlers {
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (text: string) => void;
  onExit?: (code: number | null) => void;
  onReady?: () => void;
  onSpawnError?: (err: Error, launch: PythonLaunch) => void;
}

export interface PythonSpawnHandle {
  proc: ChildProcess;
  stop: () => void;
}

export function spawnPythonScript(
  scriptPath: string,
  scriptArgs: string[],
  handlers: PythonSpawnHandlers,
): PythonSpawnHandle | null {
  const launches = resolvePythonLaunches();
  let activeProc: ChildProcess | null = null;
  let launchIndex = 0;

  const trySpawn = (): boolean => {
    const launch = launches[launchIndex];
    if (!launch) return false;

    const args = [...launch.prefixArgs, scriptPath, ...scriptArgs];
    let proc: ChildProcess;
    try {
      proc = spawn(launch.command, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: gstreamerChildEnv(),
      });
    } catch (err) {
      handlers.onSpawnError?.(err instanceof Error ? err : new Error(String(err)), launch);
      launchIndex += 1;
      return trySpawn();
    }

    activeProc = proc;

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (proc === activeProc) handlers.onStdout?.(chunk);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (proc === activeProc) handlers.onStderr?.(chunk.toString());
    });
    proc.on('spawn', () => {
      if (proc === activeProc) handlers.onReady?.();
    });
    proc.on('error', (err) => {
      if (proc !== activeProc) return;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        handlers.onSpawnError?.(err, launch);
        activeProc = null;
        launchIndex += 1;
        trySpawn();
        return;
      }
      handlers.onExit?.(null);
    });
    proc.on('exit', (code) => {
      if (proc !== activeProc) return;
      handlers.onExit?.(code);
    });

    return true;
  };

  if (!trySpawn() || !activeProc) return null;

  return {
    proc: activeProc,
    stop: () => {
      if (activeProc && !activeProc.killed) {
        try {
          activeProc.kill();
        } catch {
          // already gone
        }
      }
      activeProc = null;
    },
  };
}

export function formatPythonSpawnError(): string {
  const tried = resolvePythonLaunches()
    .map((l) => (l.prefixArgs.length ? `${l.command} ${l.prefixArgs.join(' ')}` : l.command))
    .join(', ');
  return `Python not found (tried: ${tried}). Install Python 3 and ensure it is on PATH.`;
}
