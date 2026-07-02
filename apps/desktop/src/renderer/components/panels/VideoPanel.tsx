/**
 * Video Panel — GStreamer appsink video rendered on a canvas.
 */

import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import {
  PIPELINE_PLACEHOLDER,
  pipelineToConfigName,
} from '../../../shared/video-pipeline-utils';
import { useVideoFrameRenderer } from '../../hooks/use-video-frame-renderer';
import { useVideoStore, type VideoPipelineConfig } from '../../stores/video-store';

type DialogMode = 'manual' | 'config-pick' | 'config-create' | null;

interface MenuState {
  x: number;
  y: number;
}

const OVERLAY_Z = 50;

function isPanelVisible(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return false;
  if (rect.bottom <= 0 || rect.right <= 0) return false;
  if (rect.top >= window.innerHeight || rect.left >= window.innerWidth) return false;
  return true;
}

function pipelineFromDraft(draft: string): string {
  return draft.trim() || PIPELINE_PLACEHOLDER;
}

export function VideoPanel() {
  const { connState, error, setConnState, setError, setActivePipeline } = useVideoStore();
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { pushFrame, repaintLast, clear, setDeliver, frameCanvasRef } = useVideoFrameRenderer(
    containerRef,
    canvasRef,
  );

  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dialog, setDialog] = useState<DialogMode>(null);
  const [configs, setConfigs] = useState<VideoPipelineConfig[]>([]);
  const [draftPipeline, setDraftPipeline] = useState('');
  const [draftName, setDraftName] = useState('');
  const [reconnecting, setReconnecting] = useState(false);

  const stop = useCallback(async () => {
    try { await window.electronAPI.videoStop(); } catch { /* ignore */ }
    setReconnecting(false);
    setConnState('idle');
    setActivePipeline(null);
    clear();
  }, [setConnState, setActivePipeline, clear]);

  const startPipeline = useCallback(async (pipeline: string) => {
    const el = containerRef.current;
    if (!el) return;

    if (el.clientWidth < 2 || el.clientHeight < 2) {
      setError('Video area too small');
      setConnState('error');
      return;
    }

    await stop();
    setError(null);
    setConnState('starting');

    try {
      const res = await window.electronAPI.videoStart(pipeline);
      if (!res.success) {
        setError(res.error ?? 'Failed to start video');
        setConnState('error');
        return;
      }
      setActivePipeline(pipeline);
      setConnState('playing');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start video');
      setConnState('error');
    }
  }, [stop, setConnState, setError, setActivePipeline]);

  const syncDelivery = useCallback(() => {
    const deliver = document.visibilityState === 'visible';
    setDeliver(deliver);
    void window.electronAPI.videoSetDelivery(deliver);
    if (deliver) repaintLast();
  }, [setDeliver, repaintLast]);

  // Subscribe to frames before attach so replay on remount is not missed.
  useEffect(() => {
    const unsubscribeFrame = window.electronAPI.videoOnFrame((frame) => {
      if (!frame) return;
      pushFrame(frame);
    });
    const unsubscribeEnd = window.electronAPI.videoOnStreamEnd((streamError) => {
      setReconnecting(false);
      setConnState('error');
      setActivePipeline(null);
      setError(streamError ?? 'Видеопоток завершился');
    });
    const unsubscribeReconnect = window.electronAPI.videoOnReconnecting((active) => {
      setReconnecting(active);
      if (active) setError(null);
    });
    return () => {
      unsubscribeFrame();
      unsubscribeEnd();
      unsubscribeReconnect();
    };
  }, [pushFrame, setConnState, setError, setActivePipeline]);

  // Panel mount: attach to frame stream without stopping GStreamer on unmount.
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      await window.electronAPI.videoPanelAttach();
      if (cancelled) return;

      const status = await window.electronAPI.videoStatus();
      if (cancelled) return;

      if (status.running) {
        setConnState('playing');
        setActivePipeline(status.pipeline);
        setError(null);
        setReconnecting(status.reconnecting);
      }

      syncDelivery();
    })();

    return () => {
      cancelled = true;
      void window.electronAPI.videoPanelDetach();
    };
  }, [setConnState, setActivePipeline, setError, syncDelivery]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const update = () => syncDelivery();

    const ro = new ResizeObserver(() => {
      if (frameCanvasRef.current) repaintLast();
      update();
    });
    ro.observe(el);

    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          if (frameCanvasRef.current) repaintLast();
          update();
        }
      },
      { threshold: 0.01 },
    );
    io.observe(el);

    const onVisibility = () => update();
    document.addEventListener('visibilitychange', onVisibility);

    update();
    return () => {
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [syncDelivery, repaintLast, frameCanvasRef, connState]);

  const closeMenus = () => {
    setMenu(null);
    setDialog(null);
  };

  const openConfigList = async () => {
    setMenu(null);
    const list = await window.electronAPI.videoConfigList();
    setConfigs(list);
    setDialog('config-pick');
  };

  const openManual = () => {
    setMenu(null);
    setDraftPipeline('');
    setDialog('manual');
  };

  const openCreateConfig = () => {
    setDraftPipeline('');
    setDraftName('');
    setDialog('config-create');
  };

  const handlePickConfig = async (cfg: VideoPipelineConfig) => {
    closeMenus();
    await window.electronAPI.videoConfigSetActive(cfg.id);
    await startPipeline(cfg.pipeline);
  };

  const handleSaveConfig = async (andStart: boolean) => {
    const pipeline = pipelineFromDraft(draftPipeline);
    const saved = await window.electronAPI.videoConfigSave({
      name: draftName.trim() || pipelineToConfigName(pipeline),
      pipeline,
    });
    await window.electronAPI.videoConfigSetActive(saved.id);
    const list = await window.electronAPI.videoConfigList();
    setConfigs(list);
    closeMenus();
    if (andStart) await startPipeline(pipeline);
  };

  const handleDeleteConfig = async (id: string) => {
    await window.electronAPI.videoConfigDelete(id);
    const list = await window.electronAPI.videoConfigList();
    setConfigs(list);
  };

  const handleContextMenu = (e: MouseEvent<HTMLElement>) => {
    if (dialog || menu) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    const el = containerRef.current;
    if (!el || !el.contains(e.target as Node) || !isPanelVisible(el)) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    const rect = el.getBoundingClientRect();
    setMenu({ x: e.clientX - rect.left, y: e.clientY - rect.top });
  };

  const isBusy = connState === 'starting';

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full bg-black overflow-hidden"
      onContextMenu={handleContextMenu}
    >
      <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" />

      {connState === 'idle' && !error && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <span className="text-white/30 text-xs select-none">ПКМ — настройки видео</span>
        </div>
      )}

      {isBusy && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none bg-black/40">
          <svg className="w-8 h-8 animate-spin text-white/60" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </div>
      )}

      {reconnecting && connState === 'playing' && (
        <div className="absolute top-2 left-2 px-2 py-1 rounded bg-amber-900/70 text-amber-100 text-[10px] pointer-events-none">
          Переподключение…
        </div>
      )}

      {error && (
        <div className="absolute bottom-2 left-2 right-2 px-2 py-1 rounded bg-red-900/80 text-red-100 text-[11px] font-mono pointer-events-none">
          {error}
        </div>
      )}

      {menu && (
        <>
          <div
            className="absolute inset-0"
            style={{ zIndex: OVERLAY_Z }}
            onClick={closeMenus}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); closeMenus(); }}
          />
          <div
            className="absolute min-w-[220px] py-1 rounded-md border border-subtle bg-surface shadow-lg text-sm text-content"
            style={{ zIndex: OVERLAY_Z + 1, left: menu.x, top: menu.y }}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
          >
            <button type="button" className="w-full text-left px-3 py-2 hover:bg-surface-hover" onClick={openManual}>
              Ввести пайплайн вручную
            </button>
            <button type="button" className="w-full text-left px-3 py-2 hover:bg-surface-hover" onClick={() => void openConfigList()}>
              Выбрать конфигурацию
            </button>
            {connState === 'playing' && (
              <button
                type="button"
                className="w-full text-left px-3 py-2 hover:bg-surface-hover text-red-400"
                onClick={() => { closeMenus(); void stop(); }}
              >
                Остановить видео
              </button>
            )}
          </div>
        </>
      )}

      {dialog === 'manual' && (
        <>
          <ModalBackdrop onClose={closeMenus} />
          <ModalPanel onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
            <div className="font-medium text-content">Пайплайн GStreamer</div>
            <textarea
              value={draftPipeline}
              onChange={(e) => setDraftPipeline(e.target.value)}
              placeholder={PIPELINE_PLACEHOLDER}
              rows={8}
              spellCheck={false}
              autoFocus
              className="font-mono text-[11px] leading-snug bg-surface-input border border-subtle rounded px-2 py-1.5 text-content placeholder:text-content-tertiary resize-y"
            />
            <p className="text-[10px] text-content-tertiary">
              Полный gst-launch пайплайн с <span className="font-mono">appsink</span> в конце.
              Пустое поле — запустится пример из подсказки.
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" className="px-3 py-1.5 text-sm rounded hover:bg-surface-hover text-content-secondary" onClick={closeMenus}>
                Отмена
              </button>
              <button
                type="button"
                className="px-3 py-1.5 text-sm rounded bg-emerald-600 hover:bg-emerald-500 text-white"
                onClick={() => void (async () => {
                  closeMenus();
                  await startPipeline(pipelineFromDraft(draftPipeline));
                })()}
              >
                Запустить
              </button>
            </div>
          </ModalPanel>
        </>
      )}

      {dialog === 'config-pick' && (
        <>
          <ModalBackdrop onClose={closeMenus} />
          <div
            className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[min(420px,90%)] max-h-[85%] flex flex-col rounded-lg border border-subtle bg-surface shadow-xl"
            style={{ zIndex: OVERLAY_Z + 1 }}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
          >
            <div className="px-4 py-3 border-b border-subtle font-medium text-content">Конфигурации</div>
            <div className="overflow-y-auto flex-1 py-1">
              {configs.length === 0 && (
                <div className="px-4 py-3 text-content-tertiary text-sm">Нет сохранённых конфигураций</div>
              )}
              {configs.map((cfg) => (
                <div key={cfg.id} className="flex items-stretch hover:bg-surface-hover group">
                  <button
                    type="button"
                    className="flex-1 min-w-0 text-left px-4 py-2 text-sm"
                    onClick={() => void handlePickConfig(cfg)}
                  >
                    <div className="font-medium text-content truncate">{cfg.name}</div>
                    <div className="text-[10px] text-content-tertiary font-mono truncate mt-0.5">{cfg.pipeline}</div>
                  </button>
                  <button
                    type="button"
                    className="shrink-0 px-3 text-content-tertiary hover:text-red-400 hover:bg-surface-hover"
                    title="Удалить конфигурацию"
                    aria-label={`Удалить ${cfg.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDeleteConfig(cfg.id);
                    }}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
            <div className="border-t border-subtle p-2">
              <button
                type="button"
                className="w-full px-3 py-2 rounded text-sm bg-emerald-600 hover:bg-emerald-500 text-white"
                onClick={openCreateConfig}
              >
                Создать новую конфигурацию
              </button>
              <button type="button" className="w-full mt-1 px-3 py-2 text-sm text-content-secondary hover:bg-surface-hover rounded" onClick={closeMenus}>
                Отмена
              </button>
            </div>
          </div>
        </>
      )}

      {dialog === 'config-create' && (
        <>
          <ModalBackdrop onClose={closeMenus} />
          <ModalPanel
            className="gap-3"
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
          >
            <div className="font-medium text-content">Новая конфигурация</div>
            <label className="flex flex-col gap-1 text-xs text-content-secondary">
              Имя
              <input
                type="text"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                placeholder="Название конфигурации"
                className="font-sans text-sm bg-surface-input border border-subtle rounded px-2 py-1.5 text-content placeholder:text-content-tertiary"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-content-secondary">
              Пайплайн GStreamer
              <textarea
                value={draftPipeline}
                onChange={(e) => {
                  setDraftPipeline(e.target.value);
                  const pipeline = pipelineFromDraft(e.target.value);
                  if (!draftName || draftName === pipelineToConfigName(pipelineFromDraft(draftPipeline))) {
                    setDraftName(pipelineToConfigName(pipeline));
                  }
                }}
                placeholder={PIPELINE_PLACEHOLDER}
                rows={6}
                spellCheck={false}
                className="font-mono text-[11px] leading-snug bg-surface-input border border-subtle rounded px-2 py-1.5 text-content placeholder:text-content-tertiary resize-y"
              />
            </label>
            <p className="text-[10px] text-content-tertiary">
              Заканчивайте на <span className="font-mono">appsink</span>. Пустое поле — будет использован пример из подсказки.
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" className="px-3 py-1.5 text-sm rounded hover:bg-surface-hover text-content-secondary" onClick={closeMenus}>
                Отмена
              </button>
              <button type="button" className="px-3 py-1.5 text-sm rounded bg-surface-hover text-content" onClick={() => void handleSaveConfig(false)}>
                Сохранить
              </button>
              <button type="button" className="px-3 py-1.5 text-sm rounded bg-emerald-600 hover:bg-emerald-500 text-white" onClick={() => void handleSaveConfig(true)}>
                Сохранить и запустить
              </button>
            </div>
          </ModalPanel>
        </>
      )}
    </div>
  );
}

function ModalBackdrop({ onClose }: { onClose: () => void }) {
  return (
    <div
      className="absolute inset-0 bg-black/50"
      style={{ zIndex: OVERLAY_Z }}
      onClick={onClose}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }}
    />
  );
}

function ModalPanel({
  children,
  className = 'gap-3',
  onContextMenu,
}: {
  children: ReactNode;
  className?: string;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      className={`absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[min(560px,92%)] max-h-[85%] rounded-lg border border-subtle bg-surface shadow-xl p-4 flex flex-col ${className}`}
      style={{ zIndex: OVERLAY_Z + 1 }}
      onContextMenu={onContextMenu}
    >
      {children}
    </div>
  );
}
