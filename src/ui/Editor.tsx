import { Check, ChevronDown, Download, FolderOpen, Redo2, Undo2, Upload } from "lucide-react";
import { lazy, Suspense, useEffect, type ReactNode } from "react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Instance, Operation, SceneBundle, SceneDocument } from "../scene/document";
import type { Tool } from "../scene/Runtime";
import type { TelemetryFeed } from "../sim/useTelemetry";
import { Button } from "./common";
import { LoadingPanel } from "./Loading";

const ModelWorkbench = lazy(() => import("./ModelWorkbench").then(module => ({ default: module.ModelWorkbench })));
const Blueprint = lazy(() => import("./Blueprint").then(module => ({ default: module.Blueprint })));

export interface SceneEditorProps {
  feed: TelemetryFeed;
  scene: SceneBundle;
  viewport: ReactNode;
  selected: readonly string[];
  view: "scene" | "blueprint";
  setView(view: "scene" | "blueprint"): void;
  workPlan: Operation[];
  setWorkPlan(plan: Operation[]): void;
  savePlan(): void;
  onOpenSimulation(): void;
  planSaved: boolean;
  savingPlan: boolean;
  ready: boolean;
  tool: Tool;
  snap: boolean;
  loading: boolean;
  canUndo: boolean;
  canRedo: boolean;
  select(id: string | null, multiple?: boolean): void;
  selectAll(): void;
  editSelection(update: (doc: SceneDocument, selected: Set<string>) => { document: SceneDocument; selection: string[] }): void;
  patchSelection(update: (item: Instance) => Partial<Instance>): void;
  setTool(tool: Tool): void;
  toggleSnap(): void;
  patch(id: string, value: Partial<Instance>): void;
  add(assetId: string): void;
  undo(): void;
  redo(): void;
  reset(): void;
  preview(): void;
  motionBindings(id: string): Record<string, string> | undefined;
  exchange(action: "import" | "export"): void;
  publish(): void;
}

export function SceneEditor(props: SceneEditorProps) {
  const { undo, redo } = props;
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key.toLowerCase() !== "z" || (!event.ctrlKey && !event.metaKey) ||
          (event.target instanceof HTMLElement && (event.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName)))) return;
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [undo, redo]);

  return <Tabs activationMode="manual" className="scene-editor" value={props.view} onValueChange={value => {
    if (value === "scene" || value === "blueprint") props.setView(value);
  }}>
    <h1 className="sr-only">场景编辑</h1>
    <div className="editor-topline">
      <TabsList className="editor-view-tabs" aria-label="编辑视图">
        <TabsTrigger value="scene">三维场景</TabsTrigger>
        <TabsTrigger value="blueprint">作业蓝图</TabsTrigger>
      </TabsList>
      <div className="editor-top-actions">
        {props.view === "scene" && <div className="editor-history" role="group" aria-label="编辑历史">
          <Button tone="plain" icon={<Undo2 size={17} />} title="撤销" aria-label="撤销" disabled={!props.canUndo} onClick={props.undo} />
          <Button tone="plain" icon={<Redo2 size={17} />} title="重做" aria-label="重做" disabled={!props.canRedo} onClick={props.redo} />
        </div>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button icon={<FolderOpen size={16} />}>场景文件 <ChevronDown size={13} aria-hidden="true" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="editor-file-menu">
            <DropdownMenuItem onSelect={() => props.exchange("import")}><Upload size={15} />导入场景</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => props.exchange("export")}><Download size={15} />导出场景</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {props.view === "scene" ? <Button tone="accent" icon={<Check size={15} />} disabled={props.loading || !props.ready}
          onClick={props.publish}>{props.loading ? "正在发布…" : "发布到监控"}</Button>
          : <Button tone="accent" type="submit" form="work-plan-form" disabled={props.savingPlan || !props.ready}>
            {props.savingPlan ? "正在保存…" : "保存蓝图"}
          </Button>}
      </div>
    </div>
    <TabsContent value="scene" className="editor-view">
      <Suspense fallback={<LoadingPanel message="正在加载模型工具…" />}><ModelWorkbench props={props} /></Suspense>
    </TabsContent>
    <TabsContent value="blueprint" className="editor-view">
      <Suspense fallback={<LoadingPanel message="正在加载可视化蓝图编辑器…" />}>
        <Blueprint
          feed={props.feed}
          plan={props.workPlan}
          update={props.setWorkPlan}
          saved={props.planSaved}
          onSave={props.savePlan}
          onOpenSimulation={props.onOpenSimulation}
        />
      </Suspense>
    </TabsContent>
  </Tabs>;
}
