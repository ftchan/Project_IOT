# 慧眼涂芯 · PCBA 数字孪生交接

更新于 **2026-12-03**，产线 `cell-01`。2026-12-02 已联通六轴机器人与 Siemens S7-200 SMART 的只读采集。现场设备动作和安全联锁由 PLC 与机器人控制器执行。[安装与启动](README.md#安装与启动) · [现场联调](iot_program/现场联调.md)

## 启动与入口

- `npm run dev` 启动前端 `5173` 和后端 `8001`，现场部署用 `npm run build` 后执行 `npm start`（默认 `8000`）。无硬件预览可设置 `IOT_DISABLE_ABB_COLLECTOR=1` 和 `IOT_DISABLE_PLC_COLLECTOR=1`。
- 全景与关键 I/O 在 `/#monitor`，按工件回放与对照在 `/#replay`，场景和蓝图在 `/#editor`，ZIP 导入导出在 `/#exchange`，连接排查在 `/#communication`，采集与质检设置在「开发者模式 → 真实作业」。
- 无硬件演示时载入「标准仿真流程」，打开 I/O 调试，点「保存并等待 I0.2」，再将模拟 `I0.2` 从关拨到开，进入「查看仿真」。[演示步骤](README.md#无硬件演示)

## 作业与归档

- **模式隔离**　I/O 调试开启后暂停实机轮询和连接测试，开关持久化。蓝图 I/O 与真实作业 I/O 分开保存，仿真由本地 `I0.2` 上升沿触发。[作业状态和配置](server/operation.py) · [蓝图预设](src/blueprint/compiler.ts)
- **真实作业**　机器人处于 `AUTO` 时收到实测 `I0.2` 上升沿，且 PLC 在线并上报运行（内置采集器取 `M0.2`），才启用孪生自动抓放和生产归档。手动模式仍同步设备动作与 I/O。切回自动后须重新触发启动，系统生成新的作业令牌并新开轨迹段，同一 `cycleId` 下可有多段轨迹。手动样本不会补写，外部工序事件和分流回执须通过 `X-Production-Run` 请求头携带当前令牌。[作业门槛](server/operation.py) · [事件和分流接口](server/cycle_history.py)
- **标准流程**　两条传送带上的 PCB 到各自红外位置即停，到料位为 0 时也会停。普通带到料时点亮红外指示灯。机器人闭爪取板，点胶动画沿绿色电容底座与 PCB 的交界涂一圈，再到相机质检。OK 由机器人直接放到 UV 灯下，固化时皮带静止，固化后才输送至末端红外。滑台取板、横移、下降并松爪，成品板左转 90°，板面与盒子槽口齐平，每盒两块。NG 由机器人在废料托盘上方转腕对齐，下降至承托面后松爪。废板在下一片进料时保留。[动作编排](src/scene/BlueprintChoreography.ts) · [实时孪生](src/scene/Runtime.ts) · [胶路](src/scene/Board.ts) · [落板](src/scene/workpiecePlacement.ts)
- **关键 I/O**　启动 `I0.2`、停止 `I0.3`、急停 `I0.0`，普通带和 UV 到料分别看 `I2.2/M4.7`、`I1.7/M4.4`，喷胶看机器人 `DO10_3`，夹爪闭合看 `DO10_4` 和 PLC 到位回读，质检完成/OK/NG 看 `M10.4/M10.5/M10.6`。产品监控优先显示这些业务点，其余折叠。[PLC 点表](shared/plc-memory-map.json) · [机器人点表](shared/robot-io-map.json)
- **回放与播报**　轨迹按工件和工序归档。实机自动、手动和仿真拍照后均显示质检照片，同步播报结果和建议，在左下角显示文字并写入产线助手当前对话。DeepSeek 读取 OpenCV 结果及当次可用的作业轨迹。标准仿真第一块用涂胶后实拍照片走 NG，第二块用合格示意照片走 OK。[轨迹归档](server/operation_archive.py) · [播报](server/quality_announcement.py)

## 采集与标定

- **机器人**　现场交换机地址 `192.168.2.3`，RobotWare 6.04 使用 RWS Digest、Cookie 和本地直连。程序指针优先读 `/rw/rapid/tasks/{task}/execution`，内存源码按行范围读取，保留首行换行以对齐行号。运动轮询运行时至少间隔 0.4 秒、空闲至少 1.2 秒，DI/DO、面板和程序状态分频缓存。[采集器](server/abb_collector.py)
- **PLC 与龙门**　`192.168.2.1:102`，S7comm 只读，TSAP `0100 → 0200`，按协商 PDU 分批读取。龙门 Y 轴 `VD702/VD706` 对应横移，右端零点，行程 0–630 mm，横移带着 Z 轴。Z 轴 `VD802/VD806` 对应升降，中间零点，−315～+315 mm，正值下降。[采集器](server/plc_collector.py) · [标定参数](shared/process.json)
- **场景资产**　源模型在 `models/`，轻量模型在 `models/monitor/`。更新内置 GLB 后运行 `node scripts/build-monitor-models.mjs`。当前龙门为 `龙门架_新2.glb`，机器人底座 Y 轴 −90° 对应编辑器 0°，模型回零时 J5 平齐、双夹指垂直朝下。[场景资产和轴绑定](src/scene/document.ts) · [设备动作](src/scene/devices.ts)

## 本地数据与待验收

- `var/` 下，`workspace.sqlite3` 与 `workspace-models/` 应停服后一起备份，`operations.sqlite3` 存作业与轨迹，`vision.sqlite3` 存质检。蓝图 I/O、调试开关和作业设置在 `workcell-mode.json`，采集器和 AI 凭据存各自的本机配置。[工作区与迁移](README.md#场景工作区与旧数据迁移) · [配置路径](README.md#环境变量与接口)
- 最近验证通过 `npm run typecheck` 和 `node --test tests/scene-models.test.mjs` 的 12 项用例。扩大回归时，`tests/conveyor-feedback.test.mjs` 中两项普通带冻结与续跑用例在涂胶改动前后均失败。后端离线测试命令及 Windows 写法见 [项目结构与测试](README.md#项目结构与测试)。
- 待现场验收自动模式的 OK/NG 全周期、相机视觉握手与分流回执，复核机器人基座和 TCP 标定，并连续采集超过 2 小时确认示教器稳定性。[现场验收要求](PLAN.md#5-实施里程碑与验收) · [现场联调步骤](iot_program/现场联调.md)
