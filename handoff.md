# 慧眼涂芯 · PCBA 数字孪生交接

更新于 **2026-12-03**，产线 `cell-01`。ABB IRB 120 与 Siemens S7-200 SMART 已完成只读连通验证。现场设备动作和安全联锁由 PLC 与机器人控制器执行。[现场联调](iot_program/现场联调.md)

## 本机预览

- Windows 统一使用 **PowerShell 7.7.0**（`C:\Program Files\PowerShell\7.7.0\pwsh.exe`）。在项目根目录运行 `node scripts/serve.mjs`，等同于 `npm run dev`。前端为 `http://127.0.0.1:5173/`，后端为 `127.0.0.1:8001`。[环境与依赖](README.md#安装与启动)
- 全景监控 `/#monitor`，场景与 Blockly `/#editor`，工件回放 `/#replay`，通信排查 `/#communication`。采集器配置在「开发者模式 → 真实作业」。
- 无硬件预览可将 `IOT_DISABLE_ABB_COLLECTOR` 和 `IOT_DISABLE_PLC_COLLECTOR` 设为 `1`。标准仿真由模拟 `I0.2` 上升沿启动，依次演示 NG 入废料区、OK 固化入成品盒。[演示步骤](README.md#无硬件演示)

## 现场采集与标定

- ABB 通过 `192.168.2.3` 的 RWS Digest 读取六轴、TCP、数字量、`go_shuchu` 和 RAPID。PLC 默认通过 S7comm 只读采集，读写模式复用 WebPLC HTTPS 会话。[真机接入](README.md#真机接入)
- 全景监控以已发布的场景姿态为机器人 Home。当前场景的 J1～J6 为 `[0, 0, 0, 0, 90, 0]°`，夹爪座水平、双夹指朝下。2026-12-03 18:26（北京时间）实机停在 Home 时，两次只读采样均为 `[0.4477646, 3.855492, -0.6856823, -1.475177, 90.10149, -122.0996]°`。各轴模型角度等于场景零点加上该轴从实机 Home 的角度变化量。场景编辑「动作」和全景监控「机器人六轴」均显示 ABB 原始读数。[Home 标定](shared/process.json) · [机器人轴与夹具](src/scene/devices.ts)
- 龙门两轴的实机行程均为 **630 mm**。位置和速度按行程比例换算到三维模型，断流时保留最后显示位置。[标定参数](shared/process.json) · [换算](src/sim/gantryFeedback.ts)

| 轴 | 位置（mm） | 速度（mm/s） | 零点与方向 |
| --- | --- | --- | --- |
| Y | `VD702` | `VD706` | 最右端为零，向左 0–630 mm，横移带动 Z 轴 |
| Z | `VD802` | `VD806` | 中间为零，−315～+315 mm，正值下降 |

内置 GLB 位于 `models/`，轻量版位于 `models/monitor/`。更换内置模型后运行 `node scripts/build-monitor-models.mjs`。[场景资产与轴绑定](src/scene/document.ts)

## 作业与质检

- 真实作业读取 PLC `M0.0` 和 `M0.1` 识别模式。自动由 `I0.2` 上升沿与 `M0.2` 运行反馈启动。手动可由进料、夹取、补光、UV 或滑台工序信号启动，`M0.2=0` 时也能跟踪。真实手动 I/O 调试只覆盖本机三维显示，同时采集 PLC 原值。仿真 I/O 调试暂停实机轮询。[作业判定](server/operation.py) · [点表与信号方向](shared/workcell-io.json)
- `go_shuchu` 的 0 至 6 分别表示原点、就绪、从普通带取 PCB、涂胶、视觉检查、成品托盘完工、废料托盘完工。`I3.6` 是 UV 区放料反馈。`I0.3=1` 强制结束真实作业。两种模式共用工件动画、质检、语音与归档。[作业归档](server/operation_archive.py)
- 普通带跟随 `Q8.6`，到料反馈 `I2.2`、`I1.7` 或任一既有联锁 `M4.7`、`M4.4` 可以停带。Blockly 使用自动模式点位，对应 `go_shuchu`、光源、输送带和滑台读数。[联锁判定](src/sim/conveyorFeedback.ts) · [PLC 点表](shared/workcell-io.json)
- 全景三维视图只显示当前作业步骤的标签，空闲时隐藏。[当前步骤标签](src/scene/MonitorLabels.ts)
- 在「开发者模式 → USB 相机」点「检测连接」并允许相机访问。真实质检由 `go_shuchu=4` 标识，采集到 `Q1.5` 时等补光输出打开再自动拍照。读写模式有写权限时，本机先写互斥的 `M10.5` OK 和 `M10.6` NG，再写 `M10.4` 完成位。[相机](src/vision/useUsbCamera.ts) · [视觉握手](iot_program/现场联调.md#plc-与-hmi-点位)

## 本地数据

- `var/workspace.sqlite3` 保存发布场景、上一版和蓝图。导入的 GLB 原文件按 SHA-256 存入 `var/workspace-models/`，停服后随数据库一起备份。旧 IndexedDB 只用于一次性迁移，需使用原浏览器和原网址（包含端口）。[迁移与备份](README.md#场景工作区与旧数据迁移)
- `var/operations.sqlite3` 保存作业与轨迹，`var/vision.sqlite3` 保存质检。蓝图 I/O、调试开关和作业设置保存在 `var/workcell-mode.json`，采集器与 AI 凭据保存在各自的本机配置中。[配置与数据库路径](README.md#环境变量与接口)

## 回归与现场验收

- 普通带按到料或联锁信号停转，Blockly 已覆盖停带与续跑。[回归用例](tests/conveyor-feedback.test.mjs) · [测试命令](README.md#项目结构与测试)
- 待现场用实板跑完自动模式 OK、NG 各一轮，核对相机画面、质检握手和分流回执。复核机器人基座、TCP 和龙门零点，连续采集超过 2 小时检查示教器稳定性。[现场验收步骤](iot_program/现场联调.md#两块板如何核对)

## Git 发布与接收

- 发布机已启用提交钩子。换新的发布目录时运行一次 `git config --local core.hooksPath .githooks`。普通 `git commit` 在已有暂存文件时会一并导出并暂存发布布局、工序绑定、关联模型、轨迹作业和删除记录。自动导出使用发布机本地数据库和项目虚拟环境。
- 只有布局或作业数据有变化时，运行 `npm run commit -- -m "更新场景和轨迹作业"`。这一条命令完成导出、暂存和提交，提交后照常推送。[发布步骤](README.md#场景工作区与旧数据迁移)
- 接收机拉取后运行新版后端并刷新页面，布局和往期作业按 Git 发布版本显示。当前发布为场景第 21 版，包含 11 条历史作业。在「轨迹点云 → 往期作业」确认删除后，删除结果会随下一次提交发布。已在隔离仓库验证普通提交、仅数据提交，以及接收机拉取后更新布局和删除记录。
