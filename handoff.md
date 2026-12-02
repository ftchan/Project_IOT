# 慧眼涂芯 · PCBA 数字孪生工作站交接文档

> 最后更新：**2026-12-02** · 当前运行分支已打通 **ABB IRB 120** 与 **Siemens S7-200 SMART** 双设备实机只读实时采集，前端 UI 遵循 Endfield 工业平面规范。

## 1. 当前实机联调状态

本机有线网卡（`以太网`，已配双 IP `192.168.2.121/24` + `192.168.125.100/24`）通过交换机直连产线设备，实测双端稳定在线：

| 现场设备 | 网络地址与协议 | 实测状态（2026-12-02） | 后端模块与持久化 |
| --- | --- | --- | --- |
| **ABB IRB 120** (`120-505146`, RobotWare `6.04.01.00`) | `http://192.168.2.3` (RWS 1.0 Digest, `Default User` / `robotics`) | **在线（~62 ms）**：六轴同步 3D 模型、81 路 DI/DO、运行模式/控制柜状态、完整 `T_ROB1/Module1` 145 行内存源码与当前行号精准高亮 | [server/abb_collector.py](server/abb_collector.py)<br>`var/abb-collector.json` |
| **Siemens S7-200 SMART PLC** | `192.168.2.1:102` (纯 Python 只读 S7comm, TSAP `0100→0200`, PDU 240) | 408 路 `I / Q / M / V` 位点与 58 个寄存器实时更新，含龙门 Y/Z 轴位置与速度 | [server/plc_collector.py](server/plc_collector.py)<br>`var/plc-collector.json` |
| **Siemens HMI 触摸屏** | `192.168.2.2` | 仅作 S7 客户端，不提供 S7 服务端监听（勿作为采集目标） | — |

### 已验证的现场协议细节（维护勿回退）

- **ABB RobotWare 6.04 程序指针与源码**：
  - 当前指针接口为 `GET /rw/rapid/tasks/{task}/execution`（`<li class="rap-pcp" title="pcp">` 中的 `module` / `routine` / `startline`）；`/pcp` 在 6.04 返回 404，仅保留作兜底。
  - 实时内存源码必须请求 `GET /rw/rapid/modules/{mod}?task={task}&startrow=1&startcol=1&endrow=9999&endcol=200`（未保存至磁盘的修改仅存在于控制器 RAM），且保留 `<span class="text">` 首行换行以与 `startline` 对齐。
  - RWS 1.0 Digest 认证必须携带 `HTTPCookieProcessor(CookieJar())` 且绕过系统代理（`ProxyHandler({})`），否则会超时或 401。
- **Siemens S7-200 SMART**：
  - 通过 `0x04` Read Var 读取 `I0..4 / Q0..12 / M0..20`，另按[存储区点表](shared/plc-memory-map.json)与 PDU 大小分批读取 V 区。遥测中的 `plcIO` 保存位值，`plcRegisters` 保存数值。
  - STEP 7 运动向导的轴 0/1 均以 `mm` 为工程单位。PLC 的 Y 轴（轴 0）以 `VD702` / `VD706` 驱动模型水平 X，零点在最右端。Z 轴（轴 1）以 `VD802` / `VD806` 驱动模型竖直 Y，零点在中间，正值下降、负值上升。两轴按 630 mm 全行程换算，模型端点见 `shared/process.json` 的 `gantry.plcFeedback`。

## 2. 页面入口与核心功能

| 页面 | 路由 | 核心能力 |
| --- | --- | --- |
| **全景监控** | `/#monitor` | 三维孪生主视图（60 FPS 限帧、切后台暂停绘制）；右侧含「产品监控」（ABB 运行态、六轴、DI/DO、PLC 点位和龙门轴反馈）、「视觉质检」、「程序监控」（完整 RAPID 源码 + 当前行居中高亮）、「生产数据」及调试模式的「I/O 调试」；左下角常驻 AI 语音助手。 |
| **轨迹点云** | `/#replay` | 按工件号回放归档工序与 ABB TCP 轨迹，「双工件对照」并排查看质检图与分流去向。 |
| **场景编辑与交付** | `/#editor` · `/#exchange` | 三维布局、上一发布版与作业蓝图持久化至本机 SQLite，导入 GLB 原文件存于 `var/workspace-models/`。旧浏览器数据首次访问原网址时迁移，保留布局版本升级、发布回退与 ZIP 导入导出。 |
| **后端通信** | `/#communication` | 集中查看 PLC、ABB、WebSocket 连通状态与原始点位读数。 |
| **开发者模式** | `/#developer` | **真实作业**（ABB / PLC 实时接入配置与测试、IO 调试开关、传送带正反转、`/#developer?tool=operation&section=io`）、USB 相机、测试样本、同图调参、照片上传、质检历史、语音回复配置。 |

## 3. 运行与维护要点

- **启停命令**：开发模式 `npm run dev`（Vite `5173` + FastAPI `8001`）；生产模式 `npm run build` 后 `npm start`（`8000`）。详见 [README.md](README.md#安装与启动)。
- **语音播报**：离线模型位于 `var/speech-models/`；自动播报开关由 `var/speech-replies/config.json`（`autoPlay: true`）及前端设置控制，页面首次加载需点击一次解锁浏览器音频策略。
- **三维模型与传送带**：
  - 传送带方向持久化于 `var/workcell-mode.json`（`PUT /api/v1/lines/cell-01/conveyor-directions`），同步驱动皮带滚动、PCB 移动与防滑纹箭头方向（[devices.ts](src/scene/devices.ts) · [Runtime.ts](src/scene/Runtime.ts)）。
  - `M4.7`（输送带1物料到达）或 `M4.4`（UV 传送带物料到达）为 1 时，普通传送带停止。全景和 Blockly 共用这一条件，两位清零后普通传送带跟随运行信号。
  - 更新 `models/` 下 GLB 后需运行 `node scripts/build-monitor-models.mjs` 重新生成监控轻量模型。
  - ABB 夹爪以 RAPID `Module1.home` 的六轴示教值为安装基准，记录于 `shared/process.json` 的 `robotHomeJointsDeg`。Home 时夹指与编辑器中的夹指方向在工具平面内对齐。实时监控、实机回放和 PLC 蓝图共用该安装角，六轴读数保持实测值。更换夹具或重新示教基准后应重新核对。
- **测试校验**：运行后端单测前建议设置 `IOT_DISABLE_ABB_COLLECTOR=1` 与 `IOT_DISABLE_PLC_COLLECTOR=1`，避免后台采集线程访问现场硬件。

## 4. 下一阶段待办

1. **自动模式全周期联调**：将现场切换至自动模式（`AUTO` + `M0.1=1` / `M0.2=1`），核验五道工序自动切换、蓝图步骤推进、工件周期归档（`var/operations.sqlite3`）及 `liveReady` / `liveRunning` 状态流转。
2. **机器人基座标定**：按现场实体安装位置校核 `abb_collector.py` / `collect_workcell.py` 中的 ABB 基座到场景坐标变换，确保三维机械臂 TCP 与传送带/点胶位严丝合缝。
3. **视觉自动采图与现场验收**：联调质检位 PLC 触发信号与 USB 工业相机自动抓拍、现场光源配方微调、分流反馈闭环及断线自恢复验收（参考 [PLAN.md](PLAN.md)）。
