import {
  ArrowLeftRight, ArrowUpDown, AudioLines, Brain, Ear, Hand, HandHeart, Minus, Orbit,
  PartyPopper, PersonStanding, Pause, Play, Plus, RotateCcw,
} from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gestureLabel, type Gesture } from "../scene/xiaozhiGestures";
import { mountXiaozhi } from "../scene/XiaozhiPreview";
import { Button } from "./common";
import { LabPage } from "./LabPage";
import "./xiaozhi.css";

const gestures = {
  idle: Orbit, wave: Hand, nod: ArrowUpDown, shake: ArrowLeftRight, bow: PersonStanding,
  listen: Ear, think: Brain, speak: AudioLines, clap: HandHeart, cheer: PartyPopper,
} satisfies Record<Gesture, typeof Hand>;

const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
function subscribeMotion(update: () => void) {
  reduced.addEventListener("change", update);
  return () => reduced.removeEventListener("change", update);
}

export default function XiaozhiWorkbench() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const preview = useRef<ReturnType<typeof mountXiaozhi> | null>(null);
  const [gesture, setGesture] = useState<Gesture>("idle");
  const [paused, setPaused] = useState(false);
  const [failed, setFailed] = useState(false);
  const still = useSyncExternalStore(subscribeMotion, () => reduced.matches);

  useEffect(() => {
    try {
      preview.current = mountXiaozhi(canvas.current!, { onGesture: setGesture });
    } catch (error) {
      console.error(error);
      setFailed(true);
    }
    return () => {
      preview.current?.dispose();
      preview.current = null;
    };
  }, []);

  return <LabPage tool="avatar" className="xiaozhi" actions={
    <div className="xiaozhi-controls">
      {!still && <Button disabled={failed} icon={paused ? <Play /> : <Pause />} onClick={() => {
        preview.current?.pause(!paused);
        setPaused(!paused);
      }}>{paused ? "继续" : "暂停"}</Button>}
      <Button disabled={failed} icon={<RotateCcw />} onClick={() => preview.current?.reset()}>重置视角</Button>
    </div>
  }>
    <div className="xiaozhi-view">
      <div className="xiaozhi-stage">
        {failed ? <p role="alert">无法加载小智，请检查浏览器是否支持 WebGL 2 和硬件加速。</p> : <>
          <canvas tabIndex={0} aria-label="小智三维模型，方向键旋转，回车或空格挥手" ref={canvas} />
          <div className="xiaozhi-caption">
            <span>动作预览</span>
            <strong role="status">{gestureLabel[gesture]}{still ? " / 静态" : paused ? " / 已暂停" : ""}</strong>
          </div>
          <div className="xiaozhi-zoom">
            <Button aria-label="放大" title="放大" icon={<Plus />} onClick={() => preview.current?.magnify(1.15)} />
            <Button aria-label="缩小" title="缩小" icon={<Minus />} onClick={() => preview.current?.magnify(1 / 1.15)} />
          </div>
        </>}
      </div>
      <div className="xiaozhi-actions" role="group" aria-label="动作预览">
        {(Object.keys(gestures) as Gesture[]).map(id => {
          const Icon = gestures[id];
          return <Button key={id} disabled={failed} icon={<Icon />} aria-pressed={gesture === id}
            onClick={() => preview.current?.play(id)}>{gestureLabel[id]}</Button>;
        })}
      </div>
    </div>
  </LabPage>;
}
