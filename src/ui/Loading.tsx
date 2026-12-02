import { Component, useEffect, type CSSProperties, type ReactNode } from "react";
import { Button, Panel } from "./common";

export function LoadingPanel({ message, scene = false }: { message: string; scene?: boolean }) {
  return (
    <Panel className={scene ? "world-message" : "page-loading"} role="status">
      <div className="ef-progress is-unknown loading-progress" aria-hidden="true">
        <span className="ef-eyebrow slash">LOADING</span>
        <span className="ef-field">{message}</span>
        <i />
      </div>
      <span className="sr-only">{message}</span>
    </Panel>
  );
}

export function MonitorLoading({ loaded, total, revealing, onDismissed }: {
  loaded: number;
  total: number;
  revealing: boolean;
  onDismissed(): void;
}) {
  const ratio = total > 0 ? Math.min(1, Math.max(0, loaded / total)) : 0;
  const percent = String(Math.round(ratio * 100)).padStart(3, "0");

  return (
    <div
      className="monitor-loading-screen"
      data-revealing={revealing}
      role="status"
      onAnimationEnd={event => {
        if (revealing && event.target === event.currentTarget) onDismissed();
      }}
    >
      <div className="monitor-loading-card">
        <span className="ef-eyebrow slash">WORKCELL 3D / INITIALIZING</span>
        <div className="monitor-loading-label">
          <span>加载 3D 模型</span>
          {total > 0 && (
            <span className="monitor-loading-progress ef-field">
              {loaded} / {total}
            </span>
          )}
        </div>
        <div
          className={total > 0 ? "ef-progress" : "ef-progress is-unknown"}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={total > 0 ? Math.round(ratio * 100) : undefined}
          style={{ "--p": ratio } as CSSProperties}
        >
          <span className="ef-eyebrow">ASSETS</span>
          <span className="ef-field">{total > 0 ? `${percent}%` : "..."}</span>
          <i />
        </div>
      </div>
    </div>
  );
}

export class LoadBoundary extends Component<{
  children: ReactNode;
  scene?: boolean;
  onError?: () => void;
  fallback?: ReactNode;
}, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError?.(); }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    const scene = this.props.scene;
    return (
      <Panel className={scene ? "world-message" : "page-loading"} role="alert">
        {scene ? "三维场景加载失败" : "页面加载失败"}
        <Button onClick={() => window.location.reload()}>重新加载</Button>
      </Panel>
    );
  }
}

export function StartSceneAfterPaint({ start }: { start(): void }) {
  useEffect(() => {
    let nextFrame: number | undefined;
    const firstFrame = requestAnimationFrame(() => { nextFrame = requestAnimationFrame(start); });
    return () => {
      cancelAnimationFrame(firstFrame);
      if (nextFrame !== undefined) cancelAnimationFrame(nextFrame);
    };
  }, [start]);
  return null;
}
