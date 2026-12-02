import { useEffect, useRef, useState } from "react";
import { Vector3 } from "three";
import { Input } from "@/components/ui/input";
import { LINE_API, type Snapshot, type Vec3 } from "../sim/types";
import type { Instance, ReferenceCheck, SceneDocument } from "../scene/document";
import { worldMatrix } from "../scene/edits";
import { Button, Notice } from "./common";

export function ReferenceMeasurement({ doc, item, save }: {
  doc: SceneDocument; item: Instance; save(value: ReferenceCheck): void;
}) {
  const check = item.referenceCheck;
  const [local, setLocal] = useState(["", "", ""]);
  const [measured, setMeasured] = useState<string[] | null>(null);
  const [problem, setProblem] = useState("");
  const [fetching, setFetching] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const coord = check ? new Vector3(...check.point).applyMatrix4(worldMatrix(new Map(doc.instances.map(i => [i.id, i])), item))
    .multiplyScalar(1000).toArray() : null;
  const stored = check?.actualMm ?? [null, null, null];
  const actual = measured ?? stored.map(value => value?.toString() ?? "");
  const diff = coord?.map((v, i) => stored[i] === null ? null : v - stored[i]!);
  const axes = ["X", "Y", "Z"];
  async function readTcp() {
    if (!check) return;
    setFetching(true);
    setProblem("");
    const controller = new AbortController();
    request.current = controller;
    const timeout = window.setTimeout(() => controller.abort("timeout"), 4500);
    try {
      const response = await fetch(LINE_API + "/snapshot", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error("无法读取工作站快照");
      const snapshot: Snapshot = await response.json();
      if (controller.signal.aborted) return;
      const sample = snapshot.abbTcp;
      if (!sample || snapshot.workcell?.ioDebugEnabled)
        throw new Error("需要有效的 ABB 实时 TCP 读数，并退出 IO 调试。");
      save({ ...check, actualMm: sample.tcpM.map(v => v * 1000) as Vec3, source: "abb", readAt: new Date(sample.observedAtMs).toISOString() });
      setMeasured(null);
    } catch (e) {
      if (controller.signal.reason === "timeout") setProblem("读取现场 TCP 超时");
      else if (!controller.signal.aborted) setProblem(e instanceof Error ? e.message : "读取 TCP 失败");
    } finally { clearTimeout(timeout); setFetching(false); }
  }
  return <section className="reference-measure">
    <h3>工位参考点校核</h3>
    <p>按住 Alt（⌥）单击模型上的取料点，或填写其模型局部坐标。参考点随模型移动。</p>
    <details><summary>输入参考点局部坐标（mm）</summary>
      <form onSubmit={e => {
        e.preventDefault();
        save({ point: local.map(v => Number(v) / 1000) as Vec3 });
      }}>
        <div className="axis-fields">{axes.map((axis, i) => <label key={axis}>{axis}
          <Input type="number" step="any" min="-250000" max="250000" required aria-label={"局部坐标 " + axis} value={local[i]}
            onChange={e => setLocal(local.map((v, j) => i === j ? e.target.value : v))} /></label>)}</div>
        <Button type="submit">采用局部坐标</Button>
      </form>
    </details>
    {coord && check && <>
      <p>局部取点（mm） {check.point.map(v => (v * 1000).toFixed(1)).join(" / ")}</p>
      <form onSubmit={e => {
        e.preventDefault();
        const values = actual.map(v => v.trim() ? Number(v) : null) as NonNullable<ReferenceCheck["actualMm"]>;
        if (values.every(v => v === null)) { setProblem("请至少填写一个实测轴坐标"); return; }
        save({ ...check, actualMm: values, source: "manual", readAt: new Date().toISOString() });
        setProblem(""); setMeasured(null);
      }}>
        <p>实测值使用同一场景坐标系（Y 向上），单位 mm。可只填写已测量的轴。</p>
        <table><thead><tr><th>轴</th><th>虚拟</th><th>实测</th><th>虚拟−实测</th></tr></thead>
          <tbody>{axes.map((axis, i) => <tr key={axis}><th>{axis}</th><td>{coord[i].toFixed(1)}</td><td>
            <Input type="number" min="-250000" max="250000" step="any" aria-label={"实测 " + axis} value={actual[i]}
              onChange={e => setMeasured(actual.map((v, j) => i === j ? e.target.value : v))} /></td>
            <td>{measured ? "—" : diff?.[i]?.toFixed(1) ?? "—"}</td></tr>)}</tbody>
        </table>
        <Button type="submit" disabled={fetching}>保存实测值</Button>
        <Button onClick={() => void readTcp()} disabled={fetching}>{fetching ? "读取中…" : "读取现场 TCP"}</Button>
      </form>
      {check.source && !measured && <p>{check.source === "abb" ? "ABB 实时 TCP" : "人工测量"} ·
        {check.readAt && new Date(check.readAt).toLocaleString("zh-CN")}
        {diff?.every(v => v !== null) && " · 空间偏差 " + Math.hypot(...diff as number[]).toFixed(2) + " mm"}</p>}
    </>}
    {problem && <Notice>{problem}</Notice>}
  </section>;
}
