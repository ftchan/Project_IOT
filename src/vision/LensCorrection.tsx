import { useEffect, useState } from "react";
import { visionApi, type LensProfile } from "./api";

export function useLensCorrection(enabled: boolean) {
  const [profile, setProfile] = useState<LensProfile | null>();
  const [selected, setSelected] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void visionApi.lensCalibration(controller.signal).then(({ profile }) => {
      if (controller.signal.aborted) return;
      setProfile(profile);
      setError("");
    }).catch(error => {
      if (controller.signal.aborted) return;
      setProfile(null);
      setError(error instanceof Error ? error.message : "无法读取镜头标定");
    });
    return () => controller.abort();
  }, [enabled]);

  return { profile, error, loading: enabled && profile === undefined, selected, setSelected,
    apply: Boolean(profile && selected) };
}

export function LensCorrectionOption({ correction, disabled }: {
  correction: ReturnType<typeof useLensCorrection>; disabled?: boolean;
}) {
  const { profile, loading, error, selected, setSelected } = correction;
  if (!profile) return <small className="muted" role="status">
    {loading ? "正在读取镜头标定…" : error || "工作站尚未配置镜头标定"}
  </small>;
  return <label className="vision-lens-option">
    <input type="checkbox" checked={selected} disabled={disabled} onChange={event => setSelected(event.target.checked)} />
    <span>使用工作站镜头标定 · {profile.name}（{profile.imageSizePx.join("×")}）</span>
  </label>;
}
