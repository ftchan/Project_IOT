import { Bot } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import type { Gesture } from "../scene/xiaozhiGestures";
import type { mountXiaozhi } from "../scene/XiaozhiPreview";

export const XiaozhiAvatar = memo(function XiaozhiAvatar({ gesture, talking, cue }: {
  gesture: Gesture;
  talking: boolean;
  cue: object | null;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [scene, setScene] = useState<ReturnType<typeof mountXiaozhi>>();
  useEffect(() => {
    if (!window.WebGL2RenderingContext) return;
    let model: ReturnType<typeof mountXiaozhi> | undefined;
    let closed = false;
    import("../scene/XiaozhiPreview").then(({ mountXiaozhi }) => {
      if (closed || !canvas.current) return;
      model = mountXiaozhi(canvas.current);
      setScene(model);
    }).catch(error => console.warn("小智三维形象不可用", error));
    return () => {
      closed = true;
      model?.dispose();
    };
  }, []);
  useEffect(() => { scene?.play(gesture); }, [scene, gesture, cue]);
  useEffect(() => { scene?.setTalking(talking); }, [scene, talking]);
  return <>
    <canvas ref={canvas} aria-hidden="true" />
    {!scene && <Bot className="xiaozhi-fallback" aria-hidden="true" />}
  </>;
});
