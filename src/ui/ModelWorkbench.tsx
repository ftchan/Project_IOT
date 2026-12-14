import {
  Box, Camera, CircuitBoard, Container, Copy, Eye, EyeOff, Focus, Frame,
  Grip, Hand, Lamp, Lock, Magnet, Move, Play, Plus, RotateCcw, Scale,
  Syringe, Table2, RobotArm, Trash2, Unlock, type LucideIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { Euler, MathUtils, Quaternion, Vector3 } from "three";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PROCESS, type JointAngles, type Vec3 } from "../sim/types";
import { ASSETS, MAX_EDITOR_JOINT_ANGLE, sceneRobotJoints, usesRobotTool, type AssetKind, type Instance, type SceneDocument } from "../scene/document";
import type { Transform } from "../scene/Runtime";
import { copyInstances, moveToParent, removeInstances } from "../scene/edits";
import type { SceneEditorProps } from "./Editor";
import { Button, formatJointAngle, Panel } from "./common";
import { ReferenceMeasurement } from "./ReferenceMeasurement";

function NumberField({ axis, label, value, step, update }: {
  axis: string; label: string; value: number | null; step: number; update(value: number): void;
}) {
  const digits = step === 0.1 ? 1 : 2;
  const shown = value?.toFixed(digits) ?? "";
  const [edited, setEdited] = useState<string | null>(null);
  function apply(text: string) {
    const number = Number(text);
    if (text.trim() && Number.isFinite(number) && (value === null || number !== Number(shown))) update(number);
    setEdited(null);
  }
  return <Label className="number-field">
    <span>{axis}</span><Input type="number" step={step} aria-label={label + " " + axis}
      placeholder={value === null ? "—" : undefined} value={edited ?? shown} onChange={event => setEdited(event.target.value)}
      onBlur={event => apply(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          event.currentTarget.value = shown;
          event.currentTarget.blur();
        }
      }} />
  </Label>;
}

function parentCandidates(doc: SceneDocument, selected: Instance) {
  const blocked = new Set<string>([selected.id]);
  function addDescendants(parentId: string) {
    for (const child of doc.instances) if (child.parentId === parentId) {
      blocked.add(child.id);
      addDescendants(child.id);
    }
  }
  addDescendants(selected.id);
  return doc.instances.filter(instance => !blocked.has(instance.id));
}

const axes = ["X", "Y", "Z"] as const;
const robotAxes = ["J1", "J2", "J3", "J4", "J5", "J6"] as const;

function RobotFeedback({ feed }: Pick<SceneEditorProps, "feed">) {
  const abb = useSyncExternalStore(feed.subscribe, feed.getAbbLive);
  return <section className="mb-4">
    <div className="transform-heading"><h3>ABB 实时读数</h3></div>
    <dl className="axis-fields robot-feedback">{robotAxes.map((axis, index) =>
      <div key={axis}><dt>{axis}</dt><dd>{formatJointAngle(abb?.joints[index])}</dd></div>)}</dl>
  </section>;
}

const robotZero = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), PROCESS.robotBase.yaw);
const inverseRobotZero = robotZero.clone().invert();
const noMount = ":none"; // Scene IDs cannot contain a colon.
const fields = [
  { key: "position", label: "位置", unit: "mm", step: 0.1 },
  { key: "rotation", label: "旋转", unit: "°", step: 0.1 },
  { key: "scale", label: "缩放", unit: "", step: 0.01 },
] as const;

function angles(instance: Instance, robot: boolean) {
  const rotation = new Quaternion().fromArray(instance.rotation);
  if (robot) rotation.multiply(inverseRobotZero);
  const euler = new Euler().setFromQuaternion(rotation, robot ? "YXZ" : "XYZ");
  return [euler.x, euler.y, euler.z].map(MathUtils.radToDeg) as Vec3;
}

function transformField(item: Instance, field: keyof Transform, index: number, value: number, uniform: boolean, robot: boolean): Partial<Instance> {
  if (field === "rotation") {
    const adjusted = angles(item, robot);
    adjusted[index] = MathUtils.euclideanModulo(value + 180, 360) - 180;
    const rad = adjusted.map(MathUtils.degToRad) as Vec3;
    const rotation = new Quaternion().setFromEuler(new Euler(...rad, robot ? "YXZ" : "XYZ"));
    if (robot) rotation.multiply(robotZero);
    return { rotation: rotation.normalize().toArray() };
  }
  if (field === "scale") {
    const next = MathUtils.clamp(value, 0.005, 100);
    const adjusted: Vec3 = uniform ? [next, next, next] : [...item.scale];
    adjusted[index] = next;
    return { scale: adjusted };
  }
  const next = [...item.position] as Vec3;
  next[index] = MathUtils.clamp(value / 1000, -250, 250);
  return { position: next };
}

function Properties({ props, selected }: { props: SceneEditorProps; selected: Instance[] }) {
  const { document: doc } = props.scene;
  const [uniform, setUniform] = useState(true);
  const first = selected[0];
  const single = selected.length === 1 ? first : undefined;
  const kind = doc.assets.find(asset => asset.id === single?.assetId)?.kind;
  const builtInRobot = (instance: Instance) => doc.assets.some(asset => asset.id === instance.assetId && usesRobotTool(asset));
  const turns = selected.map(instance => angles(instance, builtInRobot(instance)));
  const bindings = selected.flatMap(instance => Object.entries(props.motionBindings(instance.id) ??
    doc.assets.find(asset => asset.id === instance.assetId)?.nodeBindings ?? {})
    .map(([role, name]) => ({ id: instance.id + ":" + role, label: instance.label, role, name })));
  const byId = new Map(doc.instances.map(item => [item.id, item]));
  const anchors = doc.anchors.filter(item => item.ownerId === single?.parentId);
  const parentId = selected.every(item => item.parentId === first.parentId) ? first.parentId : undefined;
  const anchorId = selected.every(item => item.anchorId === first.anchorId) ? first.anchorId : undefined;

  function axisValue(field: keyof Transform, index: number, step: number) {
    const get = (instance: Instance, itemIndex: number) => field === "rotation" ? turns[itemIndex][index]
      : field === "position" ? instance.position[index] * 1000 : instance.scale[index];
    const firstValue = get(first, 0);
    const digits = step === 0.1 ? 1 : 2;
    return selected.every((item, itemIndex) => get(item, itemIndex).toFixed(digits) === firstValue.toFixed(digits)) ? firstValue : null;
  }

  return <Panel className="editor-side editor-inspector" role="region" aria-label="模型属性">
    <header className="editor-panel-header">
      <h2>模型属性</h2>
      <p className="inspector-title" title={selected.map(item => item.label).join("、")}>
        {single?.label ?? `已选 ${selected.length} 个对象`}
      </p>
    </header>
    <Tabs className="editor-panel-tabs" defaultValue="transform">
      <TabsList variant="line" className="editor-panel-tablist" aria-label="属性分类">
        <TabsTrigger value="transform">变换</TabsTrigger>
        <TabsTrigger value="mount">安装</TabsTrigger>
        <TabsTrigger value="motion">动作</TabsTrigger>
        {single && <TabsTrigger value="reference">校核</TabsTrigger>}
      </TabsList>
      <TabsContent value="transform" className="editor-panel-content inspector-transforms">
        {fields.map(({ key, label, unit, step }) => <section className="transform-block" key={key}>
          <div className="transform-heading"><h3>{label}{unit && <small> {unit}</small>}</h3>
            {key === "scale" && <Button tone="plain" aria-pressed={uniform} onClick={() => setUniform(value => !value)}
              icon={uniform ? <Lock size={13} /> : <Unlock size={13} />}>等比缩放</Button>}
          </div>
          <div className="axis-fields">{axes.map((axis, index) =>
            <NumberField key={axis} axis={axis} label={label} step={step} value={axisValue(key, index, step)}
              update={value => props.patchSelection(item => transformField(item, key, index, value, uniform, builtInRobot(item)))} />)}</div>
        </section>)}
      </TabsContent>
      <TabsContent value="mount" className="editor-panel-content mount-fields">
        {single ? <>
          <div>
            <Label htmlFor="model-parent">父级对象</Label>
            <Select value={single.parentId ?? noMount}
              onValueChange={value => props.patch(single.id, moveToParent(byId, single, byId.get(value)))}>
              <SelectTrigger id="model-parent"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={noMount}>场景根节点</SelectItem>
                {parentCandidates(doc, single).map(item => <SelectItem value={item.id} key={item.id}>{item.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label htmlFor="model-anchor">台面锚点</Label>
            <Select value={single.anchorId ?? noMount} onValueChange={value => {
              const anchor = anchors.find(item => item.id === value);
              const next = [...single.position] as Vec3;
              if (anchor) next[1] = anchor.position[1];
              props.patch(single.id, { anchorId: anchor?.id ?? null, position: next });
            }}>
              <SelectTrigger id="model-anchor"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={noMount}>自由放置</SelectItem>
                {anchors.map(anchor => <SelectItem value={anchor.id} key={anchor.id}>{anchor.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </> : <>
          <div><span>父级对象</span><strong>{parentId === undefined ? "多个父级" : parentId ? byId.get(parentId)?.label : "场景根节点"}</strong></div>
          <div><span>台面锚点</span><strong>{anchorId === undefined ? "多个锚点" : doc.anchors.find(item => item.id === anchorId)?.label ?? "自由放置"}</strong></div>
        </>}
        <div className="editor-snap-step"><span>网格步进</span><strong>{props.snap ? "10 mm" : "关闭"}</strong></div>
      </TabsContent>
      {single && <TabsContent value="reference" className="editor-panel-content">
        <ReferenceMeasurement key={single.referenceCheck?.point.join(",") ?? single.id}
          doc={doc} item={single} save={referenceCheck => props.patch(single.id, { referenceCheck })} />
      </TabsContent>}
      <TabsContent value="motion" className="editor-panel-content node-list">
        {single && kind === "robot" && <section className="mb-4">
          <div className="transform-heading"><h3>场景零点姿态 <small>°</small></h3></div>
          <div className="axis-fields">{robotAxes.map((axis, index) =>
            <NumberField key={axis} axis={axis} label="轴角度" step={.1} value={sceneRobotJoints(single, builtInRobot(single))[index]}
              update={value => props.patchSelection(item => {
                const robotJoints: JointAngles = [...sceneRobotJoints(item, builtInRobot(item))];
                robotJoints[index] = MathUtils.clamp(value, -MAX_EDITOR_JOINT_ANGLE, MAX_EDITOR_JOINT_ANGLE);
                return { robotJoints };
              })} />)}</div>
        </section>}
        {single?.driven && kind === "robot" && <RobotFeedback feed={props.feed} />}
        {single && kind === "gantry" && <section className="mb-4">
          <div className="transform-heading"><h3>龙门架夹爪</h3></div>
          <div className="flex gap-2" role="group" aria-label="龙门架夹爪">
            <Button tone="plain" aria-pressed={single.gantryGripperOpen !== false}
              onClick={() => props.patch(single.id, { gantryGripperOpen: true })}>张开</Button>
            <Button tone="plain" aria-pressed={single.gantryGripperOpen === false}
              onClick={() => props.patch(single.id, { gantryGripperOpen: false })}>闭合</Button>
          </div>
        </section>}
        <div className="node-list-heading"><h3>可动节点绑定</h3>
          <Button icon={<Play size={14} />} disabled={!bindings.length} onClick={props.preview}>预览动作</Button>
        </div>
        {bindings.length ? <dl>{bindings.map(binding => <div key={binding.id}>
          <dt>{single ? binding.role : `${binding.label} · ${binding.role}`}</dt><dd>{binding.name}</dd>
        </div>)}</dl> : <p className="editor-empty">所选模型没有可动节点。</p>}
      </TabsContent>
    </Tabs>
  </Panel>;
}

const tools = [
  { mode: "translate", label: "移动", Icon: Move },
  { mode: "rotate", label: "旋转", Icon: RotateCcw },
  { mode: "scale", label: "缩放", Icon: Scale },
] as const;

const assetIcons: Record<AssetKind, LucideIcon> = {
  table: Table2, robot: RobotArm, camera: Camera, glue: Syringe, uv: Lamp,
  belt: Grip, gantry: Frame, pcb: CircuitBoard, tray: Container, gripper: Hand,
};

function AssetIcon({ kind }: { kind?: AssetKind }) {
  const Icon = kind ? assetIcons[kind] : Box;
  return <Icon size={15} aria-hidden />;
}

const libraryGroups: { label: string; kinds: readonly AssetKind[] }[] = [
  { label: "工位与输送", kinds: ["table", "belt", "uv", "gantry", "tray"] },
  { label: "工艺设备", kinds: ["robot", "camera", "glue"] },
  { label: "工件", kinds: ["pcb"] },
];

export function ModelWorkbench({ props }: { props: SceneEditorProps }) {
  const doc = props.scene.document;
  const checked = new Set(props.selected);
  const selected = doc.instances.filter(item => checked.has(item.id));
  const choices = [...new Map([...ASSETS, ...doc.assets].map(asset => [asset.id, asset])).values()];
  const children = new Map<string | null, Instance[]>();
  for (const instance of doc.instances) {
    const branch = children.get(instance.parentId);
    if (branch) branch.push(instance);
    else children.set(instance.parentId, [instance]);
  }

  function render(branch: string | null = null, depth = 0) {
    return children.get(branch)?.map(instance => {
      const active = checked.has(instance.id);
      return <div key={instance.id}>
        <div className={"object-row" + (active ? " object-active" : "")} style={{ paddingInlineStart: Math.min(depth, 4) * 6 + 6 }}>
          <input className="object-check" type="checkbox" checked={active} aria-label={"选择 " + instance.label}
            onChange={() => props.select(instance.id, true)} />
          <Button className="object-name" tone="plain"
            icon={<AssetIcon kind={choices.find(asset => asset.id === instance.assetId)?.kind} />}
            onClick={event => props.select(instance.id, event.shiftKey || event.ctrlKey || event.metaKey)}>
            {instance.label}
          </Button>
          <Button className="object-eye" tone="plain" title={(instance.visible ? "隐藏 " : "显示 ") + instance.label}
            aria-label={(instance.visible ? "隐藏 " : "显示 ") + instance.label}
            onClick={() => props.patch(instance.id, { visible: !instance.visible })}
            icon={instance.visible ? <Eye size={15} /> : <EyeOff size={15} />} />
        </div>
        {render(instance.id, depth + 1)}
      </div>;
    });
  }

  return <div className="editor-grid model-grid">
    <div className="editor-viewport" role="region" aria-label="三维视口">
      <div className="editor-transform-toolbar" role="group" aria-label="视口工具">
        <div className="editor-transform-actions" role="group" aria-label="变换模式">
          {tools.map(({ mode, label, Icon }) => <Button key={mode} tone="plain" icon={<Icon size={15} />} aria-pressed={props.tool === mode}
            onClick={() => props.setTool(mode)}>{label}</Button>)}
        </div>
        <div className="editor-viewport-actions">
          <Button tone="plain" icon={<Magnet size={15} />} aria-pressed={props.snap} onClick={props.toggleSnap}>吸附</Button>
          <Button tone="plain" icon={<Focus size={16} />} aria-label="复位视角" title="复位视角" onClick={props.reset} />
        </div>
      </div>
      <div className="editor-canvas">{props.viewport}</div>
    </div>
    <Panel className="editor-side editor-library" role="region" aria-label="场景对象">
      <header className="editor-panel-header">
        <h2>场景对象</h2><p className="inspector-title" aria-live="polite">已选 {selected.length} / {doc.instances.length}</p>
      </header>
      <Tabs className="editor-panel-tabs" defaultValue="hierarchy">
        <TabsList variant="line" className="editor-panel-tablist" aria-label="对象来源">
          <TabsTrigger value="hierarchy">场景层级</TabsTrigger>
          <TabsTrigger value="library">模型库</TabsTrigger>
        </TabsList>
        <TabsContent value="hierarchy" className="editor-panel-content editor-hierarchy">
          <div className="editor-selection-actions" role="group" aria-label="对象操作">
            <Button tone="plain" disabled={!doc.instances.length} onClick={props.selectAll}>全选</Button>
            <Button tone="plain" icon={<Copy size={14} />} disabled={!selected.length} onClick={() => props.editSelection(copyInstances)}>复制</Button>
            <Button tone="plain" icon={<Trash2 size={14} />} className="editor-delete" disabled={!selected.length}
              onClick={() => props.editSelection((doc, ids) => ({ document: removeInstances(doc, ids), selection: [] }))}>删除</Button>
          </div>
          <div className="object-list">{render() ?? <p className="editor-empty">从模型库添加模型。</p>}</div>
        </TabsContent>
        <TabsContent value="library" className="editor-panel-content editor-assets">
          <p className="editor-empty">点击添加，或拖入视口放置。</p>
          {libraryGroups.map(({ label, kinds }) => <section key={label}>
            <h3>{label}</h3>
            <div className="asset-list">{choices.filter(asset => kinds.includes(asset.kind)).map(asset =>
              <Button tone="plain" draggable key={asset.id} title={"添加 " + asset.label}
                icon={<AssetIcon kind={asset.kind} />}
                onDragStart={event => { event.dataTransfer.effectAllowed = "copy"; event.dataTransfer.setData("application/x-workcell-asset", asset.id); }}
                onClick={() => props.add(asset.id)}>{asset.label}<Plus className="asset-add-icon" size={14} aria-hidden="true" /></Button>)}</div>
          </section>)}
        </TabsContent>
      </Tabs>
    </Panel>
    {selected.length ? <Properties key={selected.map(item => item.id).join(",")} props={props} selected={selected} /> :
      <Panel className="editor-side editor-inspector" role="region" aria-label="模型属性">
        <header className="editor-panel-header"><h2>模型属性</h2></header>
        <p className="editor-empty editor-panel-content">选择一个场景对象以查看属性。</p>
      </Panel>}
  </div>;
}

