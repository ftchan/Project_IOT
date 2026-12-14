import type { CameraStats } from "./api";

export function CameraMetrics({ stats, remote }: {
  stats?: CameraStats; remote?: { active: boolean; fps?: number };
}) {
  if (!stats?.fresh || !Number.isFinite(stats.fps)) return null;
  const timing = stats.captureTiming;
  const summary = <>
    <span>主机采集 {stats.fps > 0 ? stats.fps.toFixed(1) + " FPS" : "测速中"}</span>
    {timing && <span>{timing.width}×{timing.height} {timing.driverFourcc}</span>}
    {remote && <span>{remote.active ? "WebRTC · H.264" : "MJPEG 预览"}
      {remote.active && remote.fps != null && " " + remote.fps.toFixed(1) + " FPS"}</span>}
    {stats.processingMs != null && <span>定位 {stats.processingMs} ms</span>}
  </>;
  if (!timing) return <div className="camera-metrics">{summary}</div>;
  return <details className="camera-metrics">
    <summary>{summary}</summary>
    <div>每帧读图 {timing.readMs} ms · 编码 {timing.encodeMs} ms · 进程间传输 {timing.sendMs} ms</div>
    {timing.selected && <div>启动选择 {timing.selected.format ?? "驱动默认"}{timing.selected.passthrough && " 原帧直读"} · 请求 {timing.selected.fps} FPS</div>}
    {Boolean(timing.trials?.length) && <table>
      <caption>启动时实测</caption>
      <thead><tr><th>请求模式</th><th>画面尺寸与驱动格式</th><th>读帧 FPS</th></tr></thead>
      <tbody>{timing.trials?.map((trial, i) => <tr key={i}>
        <td>{trial.format ?? "默认"}{trial.passthrough && " 直读"} · {trial.fps}</td>
        <td>{trial.width}×{trial.height} {trial.actualFormat ?? "未知"}</td>
        <td>{trial.measuredFps.toFixed(1)}</td>
      </tr>)}</tbody>
    </table>}
    {timing.modes && (timing.modes.length ? <details>
      <summary>驱动支持的模式（{timing.modes.length}）</summary>
      {timing.modes.map((mode, i) => <div key={i}>
        {mode.width}×{mode.height} · {mode.format} · {mode.minFps === mode.maxFps
          ? mode.maxFps : mode.minFps + "–" + mode.maxFps} FPS
      </div>)}
    </details> : <div>驱动模式列表不可用，已直接试采。</div>)}
  </details>;
}
