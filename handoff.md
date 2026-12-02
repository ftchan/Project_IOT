# 智涂·PCB精密点胶数字智能平台交接

更新于 2026-11-26。工作站运行在真实作业模式；在开发者模式开启「IO调试」后，可在全景监控直接驱动单点动作并控制普通 / UV 传送带正反转。PLC、ABB 真机接入、自动采图触发与现场标定待现场联调。

## 页面入口

| 页面 | 路由 | 核心功能 |
| --- | --- | --- |
| 全景监控 | `/#monitor` | 三维工作台实时监控、工序与 ABB 六轴状态、视觉采图/历史与 RAPID 当前行；开启调试后右侧显示「I/O 调试」开关，左下角含「产线助手」（右上角下拉菜单配置语音）。 |
| 轨迹点云 | `/#replay` | 回放真实作业各工序 ABB TCP 轨迹与等高线地台，支持「产线助手」文字/语音诊断查询。 |
| **场景编辑与交付** | `/#editor` · `/#exchange` | 三维布局、上一发布版与作业蓝图持久化至本机 SQLite，导入 GLB 原文件存于 `var/workspace-models/`。旧浏览器数据首次访问原网址时迁移，保留布局版本升级、发布回退与 ZIP 导入导出。 |
| 后端通信 | `/#communication` | 查看 PLC、ABB、WebSocket 连接状态与点位原始读数。 |
| 开发者模式 | `/#developer` | 含真实作业（「IO调试」、「传送带方向」正/反切换与 11 项动作点位绑定）、USB 相机、测试样本、上传照片、质检历史与语音回复。`/#developer?tool=operation&section=io` 直达 IO 调试。 |

## 运行与维护

- **启动与构建**：`npm run dev` 同时启动 Vite（5173）和 FastAPI（8001）；生产使用 `npm run build` 后 `npm start`（默认 8000）。改动 [process.json](shared/process.json) 后需重启 FastAPI。 [本地启动](README.md#本地启动)
- **传送带与三维性能**：
  - 普通传送带默认流向 `+Z → -Z`，UV 传送带默认流向 `+X → -X`；在真实作业切换「传送带方向」（`PUT /api/v1/lines/cell-01/conveyor-directions`，持久化于 `var/workcell-mode.json`）会同步反转皮带滚动、PCB 移动与人字防滑纹箭头方向，触发 `infeed-sensor`、`uv-sensor` 或 `uv-lamp` 时 PCB 自动停位。 [传送带逻辑](src/scene/devices.ts) · [运行时控制](src/scene/Runtime.ts)
  - 全景前台渲染上限 60 FPS，空闲涟漪降频并于 4.5s 后休眠，切到后台标签页暂停绘制。监控轻量模型位于 `models/monitor/`，更新内置 GLB 后运行 `node scripts/build-monitor-models.mjs`。 [生成脚本](scripts/build-monitor-models.mjs) · [场景配置](src/scene/document.ts)
- **视觉质检与存储**　USB 单拍可绑定当前质检工序的 PLC 工件号，原图、标注和三态判定存入 `var/vision.sqlite3`。分流接收与到位反馈存入作业归档。「轨迹点云 → 双工件对照」可查看两块板对应的质检记录、工序和实际去向。[试验配方](server/vision_recipe.json) · [现场反馈接入](README.md#分流反馈与双板验收)

## 待现场联调

- 核对 S7-200 SMART 点表、RobotWare 版本、RAPID 权限与工具标定，将只读采集接入 `live/plc` 与 `live/abb`。 [真实作业接入](README.md#真实作业接入)
- 确认自动采图时序及工件号/照片/轨迹关联，完成现场工装照明标定、断线恢复与验收。 [实施里程碑与验收](PLAN.md#5-实施里程碑与验收)
