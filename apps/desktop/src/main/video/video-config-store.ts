/**
 * Persisted GStreamer pipeline configurations (name + pipeline string).
 */

import { app } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipelineToConfigName } from '../../shared/video-pipeline-utils.js';

export interface VideoPipelineConfig {
  id: string;
  name: string;
  pipeline: string;
  updatedAt: number;
}

interface ConfigFile {
  configs: VideoPipelineConfig[];
  activeId: string | null;
}

class VideoConfigStore {
  private readonly path: string;

  constructor() {
    const dir = join(app.getPath('userData'), 'video');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.path = join(dir, 'pipeline-configs.json');
  }

  private read(): ConfigFile {
    try {
      if (!existsSync(this.path)) return { configs: [], activeId: null };
      return JSON.parse(readFileSync(this.path, 'utf8')) as ConfigFile;
    } catch {
      return { configs: [], activeId: null };
    }
  }

  private write(data: ConfigFile): void {
    writeFileSync(this.path, JSON.stringify(data, null, 2), 'utf8');
  }

  list(): VideoPipelineConfig[] {
    return this.read().configs;
  }

  getActiveId(): string | null {
    return this.read().activeId;
  }

  getActive(): VideoPipelineConfig | null {
    const data = this.read();
    if (!data.activeId) return null;
    return data.configs.find((c) => c.id === data.activeId) ?? null;
  }

  setActive(id: string | null): void {
    const data = this.read();
    data.activeId = id;
    this.write(data);
  }

  save(input: { id?: string; name?: string; pipeline: string }): VideoPipelineConfig {
    const data = this.read();
    const now = Date.now();
    const pipeline = input.pipeline.trim();

    if (input.id) {
      const idx = data.configs.findIndex((c) => c.id === input.id);
      if (idx >= 0) {
        const existing = data.configs[idx]!;
        const updated: VideoPipelineConfig = {
          id: existing.id,
          name: input.name?.trim() || existing.name,
          pipeline,
          updatedAt: now,
        };
        data.configs[idx] = updated;
        this.write(data);
        return updated;
      }
    }

    const created: VideoPipelineConfig = {
      id: randomUUID(),
      name: input.name?.trim() || pipelineToConfigName(pipeline),
      pipeline,
      updatedAt: now,
    };
    data.configs.push(created);
    this.write(data);
    return created;
  }

  delete(id: string): void {
    const data = this.read();
    data.configs = data.configs.filter((c) => c.id !== id);
    if (data.activeId === id) data.activeId = null;
    this.write(data);
  }
}

export const videoConfigStore = new VideoConfigStore();