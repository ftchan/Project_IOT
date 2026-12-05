# 慧眼涂芯 · PCBA 数字孪生工作站

面向 PCBA 精密点胶产线（`cell-01`）的三维数字孪生与智能质检工作站，集成 **Three.js 实时三维孪生**、**机器人 RWS / 西门子 S7-200 SMART 实机只读数采**、**Blockly 作业蓝图**、**OpenCV 红胶视觉质检** 以及 **离线语音 + DeepSeek 产线助手**，核心运行与语音模型均可离线部署。

[核心功能](#核心功能) · [安装与启动](#安装与启动) · [真机接入](#真机接入) · [无硬件演示](#无硬件演示) · [AI 产线助手](#ai-产线助手) · [环境变量与接口](#环境变量与接口) · [项目结构与测试](#项目结构与测试)

---

## 核心功能

- **全景监控（`/#monitor`）**：
  - **机器人实机三维孪生**：内置 RWS 1.0 采集器，60 FPS 平滑同步 IRB 120 六轴姿态与 TCP 轨迹；展示运行模式（`AUTO` / `MANR` / `MANF`）、控制柜状态、速度倍率、全部 **DI / DO 变量**（支持筛选与搜索）以及 **完整 RAPID 内存源码与当前执行行高亮**（支持自动跟随）。
  - **Siemens PLC 实时数据**：内置只读 S7comm 采集器，按[存储区点表](shared/plc-memory-map.json)监测 `I / Q / M / V` 位点和寄存器。全景监控显示龙门 Y/Z 轴的实测位置、速度和回零状态，三维滑台随实测数据移动。
- **轨迹点云（`/#replay`）**。按工件号（`cycleId`）回放整套产线场景。机械臂、输送带、夹爪、滑台、补光和 UV 固化按已归档的 ABB 和 PLC 数据联动。可叠加 TCP 点云并查看 RAPID 行号、质检照片和分流去向。
- **场景编辑与作业蓝图（`/#editor` · `/#exchange`）**：可视化编辑三维工位布局（ZIP 导入导出），通过 Blockly 编排五道工序与 PLC I/O 映射，支持无硬件 I/O 调试模拟。
- **视觉质检工作台（`/#developer`）**：OpenCV 定位与红胶覆盖/缺口检测，支持双拍样片测试、同图调参、照片上传、USB 工业相机采图与质检历史复核。
- **后端通信拓扑（`/#communication`）**：集中监测 PLC、机器人、相机及 WebSocket 连通状态、延迟与点位读数。
- **全局 AI 产线助手**：全页面左下角常驻入口，默认本地唤醒词 **「你好小智」**，支持随时打断、热词近音纠偏、语音/文字页面操控、多会话归档与 DeepSeek 作业汇报。

### 五道标准工序（[process.json](shared/process.json) · [plcMemoryMap.ts](src/blueprint/plcMemoryMap.ts)）

| 序号 | 工序名称 | `stage` | 动作说明 | 默认输入 / 输出 |
| --- | --- | --- | --- | --- |
| 1 | 普通传送带进料 | `infeed` | 进料带送板至红外位并停带等待取板 | `I2.2` / `Q8.6` |
| 2 | 机器人抓取与涂胶 | `dispense` | 机械臂抓板至胶针下方沿预设轨迹点胶 | PLC `I1.3` / 机器人 `DO10_3` |
| 3 | 固化前拍照质检 | `inspect` | 送至补光位双拍定位并检测胶路覆盖与缺口 | `M10.7` / `Q1.5` |
| 4 | UV 光固化与输送 | `cure` | UV 灯停留固化并送至末端红外取料位 | `I3.6` / `Q8.4` |
| 5 | 滑台取料与放置 | `gantry` | 龙门滑台抓取成品板横移放置至成品区 | `M4.4` / `Q1.7` |

`M4.7` 表示输送带1物料到达，`M4.4` 表示 UV 传送带物料到达。任一到达位为 1 时，全景和 Blockly 都停止普通传送带。两位均为 0 时，普通传送带跟随运行信号。

---

## 安装与启动

### 环境要求

- **Node.js** `>= 22.12`（推荐 22 LTS）、**Python** `3.10 – 3.13`（64 位）、Chrome / Edge（开启 WebGL 2 硬件加速）。
- 可选：**FFmpeg**（仅语音播报语速 > `1.25×` 时保持音色清晰）；Linux 启用麦克风需安装 `libportaudio2`。

### 1. 安装依赖与离线语音模型

```powershell
# Windows PowerShell（macOS / Linux 将 .\.venv\Scripts\python.exe 替换为 .venv/bin/python）
git clone https://github.com/ftchan/Project_IOT.git
cd Project_IOT

# 后端核心依赖（OpenCV、FastAPI、Uvicorn 等）
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# 离线语音依赖与模型（Zipformer 唤醒 + 中文识别 + Kokoro 播报，自动 SHA-256 校验至 var/speech-models/）
.\.venv\Scripts\python.exe -m pip install -r requirements-speech.txt
# 如需代理可先设置：$env:HTTPS_PROXY = 'http://127.0.0.1:7897'
.\.venv\Scripts\python.exe -m scripts.install_speech_models
# 无外网现场可直接拷贝 var/speech-models/ 目录，或使用 --archives <压缩包目录>

# 前端依赖（Windows 若因可选包锁文件报错，改用 npm install --no-package-lock）
npm ci
```

### 2. 启动工作站

Windows 安装好依赖后，双击项目根目录的 [`start-preview.cmd`](start-preview.cmd) 即可启动预览。等 Vite 显示访问地址后，在本机浏览器打开 `http://127.0.0.1:18872/`。使用时保持窗口运行，按 `Ctrl+C` 停止。

```powershell
# 开发模式（热更新：前端 5173 + FastAPI 后端 8001）
npm run dev
# 访问 http://127.0.0.1:5173/   后端文档 http://127.0.0.1:8001/docs

# 开发预览和正式页面共用实机后端
npm run dev:preview
# 开发预览 http://127.0.0.1:18872/ 或 http://<工作站内网 IP>:18872/
# 本机正式页面 http://127.0.0.1:18871/

# 生产模式（推荐现场演示：构建 dist/ 并由 FastAPI 在 8000 端口托管）
npm run build
npm start
# 访问 http://127.0.0.1:8000/（可用 $env:IOT_PORT = '8080' 自定义端口）
```

> **安全与排查提示**：
> - 本机控制、相机采图、采集器配置与麦克风接口默认仅允许回环地址（`127.0.0.1`）访问。
> - 语音无声时：在页面任意空白处点击一次解锁浏览器音频策略，并在「开发者模式 → 语音回复」确认已开启自动播报。
> - 端口冲突（`WinError 10048`）：用 `netstat -ano | findstr :8000` 排查占用或改设 `IOT_PORT`。

### 场景工作区与旧数据迁移

Git 共用场景保存在 [`shared/scene-workspace.json`](shared/scene-workspace.json)，包含当前发布、上一版和已保存的工序绑定。新机器打开页面，已有机器拉取共享发布后刷新页面，均以仓库版本为准。被替换的本机布局和工序绑定保存在 `workspace_imports` 表。工作区请求失败时，前端使用构建时包含的仓库场景。生产模式修改代码后照常重新构建并启动新版后端。

在负责发布数据的检出目录启用一次 Git 钩子。之后正常暂存代码并执行 `git commit`，钩子会使用项目虚拟环境导出并暂存已发布的布局、已保存的工序绑定、轨迹作业、删除清单和关联模型。接收数据的机器照常拉取提交。

```bash
git config --local core.hooksPath .githooks
```

如果这次只更新了布局或作业数据，直接运行以下命令。它先生成并暂存数据，再提交。

```bash
npm run commit -- -m "更新场景和轨迹作业"
```

[`shared/trace-history/`](shared/trace-history/) 按工件保存 TCP 点云、用于回放的 ABB／PLC 采样、工序计时、作业结果及关联质检证据。另一台机器拉取发布后，打开「轨迹点云」会采用仓库清单。清单外的本机旧作业保存在本机，发布时替换的同编号轨迹保存在 `trace_release_backups` 表。发版以后新增的本机作业可继续正常回放。

在「轨迹点云 → 往期作业」选中记录，点击「删除作业」并确认即可删除轨迹和回放。下次提交会移除作业快照并发布删除清单，其他机器拉取后会同步删除。关联质检照片可继续在质检工作台查询。

本机发布、上一版和独立蓝图草稿位于 `var/workspace.sqlite3`。本机导入的 GLB 按内容哈希保存在 `var/workspace-models/<SHA-256>.glb`。备份本机数据时在停服后一起复制数据库和模型目录。项目自带模型继续从 `models/` 加载。

升级后，用之前编辑场景的浏览器和原网址（包括端口）打开工作站，页面会一次性读取旧 IndexedDB，并在模型文件校验通过后提交迁移。之后的读取、保存、发布和回退均通过本地后端。各浏览器及网址独立迁移；已有工作区遇到不同版本时会保留当前内容，同时将来源数据保存在数据库的 `workspace_imports` 表中。迁移中断后可刷新重试。

---

## 真机接入

工作站后端已内置**只读**实时采集器，支持在 **「开发者模式 → 真实作业」** 页面直接配置参数、启停与一键测试连接（配置持久化于 `var/`），无需额外部署外部脚本：

| 设备 | 协议与默认地址 | 采集内容 | 配置持久化文件 |
| --- | --- | --- | --- |
| **六轴机器人**（RobotWare 6.04+） | RWS 1.0 Digest 认证<br>交换机 `http://192.168.2.3` 或服务口 `http://192.168.125.1`（默认 `Default User` / `robotics`） | 六轴角度、TCP 坐标、运行模式、控制柜状态、速度倍率、全部 DI/DO 变量、实时程序指针（`/rw/rapid/tasks/{task}/execution`）及内存完整 RAPID 源码 | `var/abb-collector.json` |
| **Siemens S7-200 SMART** | 「只读」使用 S7comm `192.168.2.1:102`，TSAP `0100 → 0200`<br>「读写」使用 WebPLC `https://192.168.2.1/Web_api` | 408 路位点、58 个寄存器，覆盖现场 I/O、设备状态、运动控制及点表中单独标出的通信寄存器 | `var/plc-collector.json` |

- **PLC 接入模式**。「只读」是默认模式。选择「读写」后，采集器通过 WebPLC 复用登录会话和 HTTPS 连接。I/O 与龙门反馈默认每 0.5 秒采样，其他 V 区寄存器约每 3 秒刷新。真实相机质检得到 OK 或 NG 时，通过有写权限的会话先写 `M10.5/M10.6`，再写 `M10.4`。写入状态与实际回读见「PLC 质量交接核对」。
- **点位与完成条件**。「真实作业点表与手动调试」显示各部件适用模式及信号方向。PLC 在线且处于手动模式时可临时覆盖本机三维调试读数。PLC 的 `I3.6` 表示 UV 放料，机器人 `go_shuchu=5/6` 分别确认成品和废料结局，`I0.3=1` 强制结束作业。
- **WebPLC 凭据**。后端可从环境变量读取账号，Windows 也可使用与 `plc-collector.json` 同目录的 `plc-web-credentials.json`。文件字段为 `host`、`username`、`protectedPassword` 和 `certificateSha256`。`protectedPassword` 由运行后端的 Windows 用户通过 `Read-Host -AsSecureString | ConvertFrom-SecureString` 生成。设备证书指纹应通过现场可信渠道核对。
- **有线网卡建议**：通过产线交换机同时访问 `192.168.2.1`（PLC）与 `192.168.2.3`（机器人）时，将本机以太网配置为 `192.168.2.121/24`；如需直连机器人 X2 Service 口，可在 IPv4 高级设置中附加 `192.168.125.100/24`。
- **独立 CLI 采集脚本**：仍保留 [iot_program/collect_workcell.py](iot_program/collect_workcell.py) 供外部工控机远程推送，详见 [现场联调说明](iot_program/现场联调.md)。
- **龙门同步**：PLC 的 Y 轴位置/速度为 `VD702` / `VD706`，Z 轴为 `VD802` / `VD806`，单位为 `mm` / `mm/s`。Y 轴从最右端零点按距零点的 0–630 mm 横移，Z 轴从中间零点按 −315～+315 mm 升降，正值下降、负值上升。断线时三维视图停在最后显示的位置，I/O 调试使用本地模拟。[模型轴限和方向](shared/process.json)

---

## 无硬件演示

1. **三维蓝图作业模拟**：进入「场景编辑 → 作业蓝图」，载入「标准仿真流程」并开启 I/O 调试。点击「保存并等待 I0.2」，将画布底部的模拟 I0.2 从关拨到开，再点击「查看仿真」。第一块 PCB 用涂胶后实拍样本判为 NG 并放入废料区，第二块用合格示意图判为 OK 后固化入盒。
2. **红胶视觉质检演示**：进入「开发者模式 → 测试样本」，点击 **「运行双拍测试」** 查看定位、红胶分割、覆盖率与缺口判定，结果归档于「质检历史」。

---

## AI 产线助手

- **唤醒与打断**：说 **“你好小智”** 唤醒（回应“我在，请说”），播报中再次说出唤醒词可立即打断；内置 46 个产线解码热词与拼音近音纠偏（配置见 [server/speech_config.json](server/speech_config.json)）。
- **常用指令**：`打开全景监控`、`打开程序监控`、`打开轨迹点云`、`聚焦机械臂`、`复位视角`、`打开/关闭 TCP 轨迹`、`汇报上一次的作业情况`、`切到深色/浅色模式`、`新增对话`。
- **接入 DeepSeek / OpenAI 兼容模型**：在「开发者模式 → 语音回复 → AI 接口」填入 Base URL、模型名与 API Key（仅存本机 `var/speech-replies/`，离线未配置时仍可查询本地 SQLite 作业库）。
- **拍照质检播报**：保持工作站页面打开并允许相机和语音播放。现场拍照或仿真拍照后，页面显示照片并播报结果和建议，同时写入当前对话。配置官方 DeepSeek 接口后，系统发送 OpenCV 指标及当次可用的机器人轨迹。API 未配置或不可用时播报本地结果和建议。

---

## 环境变量与接口

| 环境变量 | 说明 | 默认值 |
| --- | --- | --- |
| `IOT_PYTHON` | 指定后端 Python 解释器路径 | `.venv` 内 Python |
| `IOT_HOST` / `IOT_PORT` | 生产模式监听地址与端口 | `127.0.0.1` / `8000` |
| `IOT_ABB_COLLECTOR_CONFIG` | 机器人采集器配置路径 | `var/abb-collector.json` |
| `IOT_PLC_COLLECTOR_CONFIG` | PLC 采集器配置路径 | `var/plc-collector.json` |
| `IOT_PLC_WEB_USERNAME` / `IOT_PLC_WEB_PASSWORD` | WebPLC 账号和密码，同一后端进程中同时设置 | Windows 本机加密凭据 |
| `IOT_PLC_WEB_CERT_SHA256` | 使用环境变量配置账号时，可指定 PLC 的 HTTPS 证书 SHA-256 指纹 | 使用系统信任库验证证书 |
| `IOT_DISABLE_ABB_COLLECTOR` / `IOT_DISABLE_PLC_COLLECTOR` | 设为 `1` 时禁用对应后台采集线程（单元测试推荐） | `0` |
| `IOT_WORKCELL_MODE` | 蓝图、点位绑定与 IO 调试配置路径 | `var/workcell-mode.json` |
| `IOT_OPERATION_DB` / `IOT_VISION_DB` | 作业归档与视觉质检 SQLite 路径 | `var/operations.sqlite3` / `var/vision.sqlite3` |
| `IOT_WORKSPACE_DB` / `IOT_WORKSPACE_MODELS` | 场景工作区 SQLite 路径与导入模型原文件目录 | `var/workspace.sqlite3` / `var/workspace-models/` |
| `IOT_SPEECH_MODEL_DIR` / `IOT_SPEECH_CONFIG` / `IOT_SPEECH_REPLY_DIR` | 离线语音模型、热词规则与回复目录 | `var/speech-models` / `server/speech_config.json` / `var/speech-replies` |

核心端点（完整 OpenAPI 见开发模式 `http://127.0.0.1:8001/docs`）：
- **实时遥测**：`WS /ws/v1/lines/cell-01`、`GET /api/v1/lines/cell-01/snapshot`、`GET /api/v1/lines/cell-01/cycles`
- **真机采集器**：`GET|PUT /api/v1/lines/cell-01/abb/collector`、`POST .../abb/collector/test`、`GET .../abb/program`、`GET|PUT .../plc/collector`、`POST .../plc/collector/test`
- **视觉与语音**：`POST /api/v1/vision/sample-pair`、`POST /api/v1/vision/camera-capture`、`WS /ws/v1/speech`、`POST /api/v1/speech/synthesis`

---

## 项目结构与测试

| 路径 | 说明 |
| --- | --- |
| [src/](src/) | React 19 + TypeScript + Three.js 前端（`ui/` Endfield 风格界面与助手、`scene/` 3D 孪生、`blueprint/` Blockly、`vision/` 质检） |
| [server/](server/) | FastAPI 后端（`abb_collector.py` 机器人采集、`plc_collector.py` S7comm 采集、`operation.py` 工位状态、OpenCV 视觉与 sherpa-onnx 语音） |
| [shared/](shared/) | 前后端共享的工序与工位坐标、PLC 存储区点表、龙门映射（修改后需重启后端） |
| [models/](models/) | 设备 GLB 模型及 `models/monitor/` 轻量版（更新后运行 `node scripts/build-monitor-models.mjs`） |
| [scripts/](scripts/) | 前后端一键启动脚本（`serve.mjs`）、语音模型安装器（`install_speech_models.py`） |
| [iot_program/](iot_program/) | 独立 CLI 采集脚本与现场联调文档 |
| [tests/](tests/) | 后端单元测试（作业归档、机器人/PLC 采集协议、视觉质检、语音唤醒与对话历史） |
| `var/` | 本机运行时配置、SQLite 数据库与语音模型（已加入 `.gitignore`） |

```powershell
# 前端类型检查与构建
npm run typecheck
node --test tests/robot-gripper.test.mjs
node --test tests/gantry-feedback.test.mjs
npm run build

# 后端单元测试（禁用后台硬件轮询以防干扰）
$env:IOT_DISABLE_ABB_COLLECTOR = '1'
$env:IOT_DISABLE_PLC_COLLECTOR = '1'
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```
