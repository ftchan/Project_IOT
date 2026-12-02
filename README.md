# 慧眼涂芯. PCBA 数字孪生系统

面向 PCBA 精密点胶产线（`cell-01`）的三维数字孪生与智能质检工作站。系统集成了 **Three.js 实时三维孪生**、**Blockly 作业蓝图编排**、**OpenCV 红胶视觉质检**、**PLC / ABB RWS 现场数采** 以及 **离线语音 + DeepSeek 产线助手**，所有核心数据与语音模型均可本机离线运行。

[快速导航](#核心功能) · [Windows 详细部署](#windows-环境安装与部署指南) · [macOS / Linux 启动](#macos--linux-快速启动) · [无硬件演示](#无硬件快速演示) · [语音与 AI 助手](#全局-ai-产线助手) · [真实设备接入](#真实设备接入与视觉质检) · [环境变量与接口](#环境变量与核心接口) · [项目结构与测试](#项目结构与测试)

---

## 核心功能

- **全景监控**：三维实时追踪 PCBA 五道工序、ABB IRB 120 六轴姿态与 TCP 轨迹，支持浅色 / 深色主题与大屏高对比展示。
- **轨迹点云与双工件对照**：按工件编号（`cycleId`）回放归档的 PLC 工序、ABB 轨迹与 RAPID 程序行，并排对比两块板的质检原图、缺陷标注与分流去向。
- **场景编辑与作业蓝图**：可视化编辑工位设备模型（支持 ZIP 导入导出），通过 Blockly 编排五道工序与 PLC I/O 映射，支持无硬件 I/O 调试模拟。
- **视觉质检工作台**：内置 OpenCV 定位与红胶检测配方（支持样片双拍测试、同图调参、照片上传、USB 工业相机采图与质检历史复核）。
- **后端通信拓扑**：实时监测 PLC、ABB、相机与本机服务连通状态、延迟及 PLC 原始点位读数。
- **全局 AI 产线助手**：全页面左下角常驻星环 `AI` 入口；默认开启 **「你好小智」** 唤醒监听，支持唤醒语音应答、播报中随时打断、ASR 热词 + 近音纠偏、全项目语音/文字控制、多会话历史归档与 DeepSeek 作业数据汇报。

### 五道标准工序（[process.json](shared/process.json) · [plcMemoryMap.ts](src/blueprint/plcMemoryMap.ts)）

| 序号 | 工序名称 | 工序 ID（`stage`） | 动作说明 | 默认输入 / 输出 |
| --- | --- | --- | --- | --- |
| 1 | 普通传送带进料 | `infeed` | 进料带送板至红外位并停带等待取板 | `I2.2` / `Q8.6` |
| 2 | ABB 抓取与涂胶 | `dispense` | 机械臂抓板至胶针下方沿预设轨迹点胶 | `I1.3` / `Q1.6` |
| 3 | 固化前拍照质检 | `inspect` | 送至补光位双拍定位并检测胶路覆盖与缺口 | `I1.4` / `Q1.5` |
| 4 | UV 光固化与输送 | `cure` | UV 灯停留固化并送至末端红外取料位 | `I3.6` / `Q8.4` |
| 5 | 滑台取料与放置 | `gantry` | 龙门滑台抓取成品板横移放置至成品区 | `I1.7` / `Q1.7` |

---

## Windows 环境安装与部署指南

以下以 **Windows 10 / Windows 11（64 位）+ PowerShell** 为例，提供从零安装到正式部署的完整步骤。

### 1. 前置软件安装

| 软件 | 版本要求 | 安装注意事项 |
| --- | --- | --- |
| **Git** | 最新版 | 从 [git-scm.com](https://git-scm.com/download/win) 安装，一路默认即可 |
| **Node.js** | **22.12+（推荐 22 LTS）** | 从 [nodejs.org](https://nodejs.org/) 下载 `.msi` 安装包 |
| **Python** | **3.10 – 3.13（64 位）** | 从 [python.org](https://www.python.org/downloads/windows/) 下载，安装首屏**务必勾选 `Add python.exe to PATH`** |
| **浏览器** | Chrome / Edge 最新版 | 需开启硬件加速（支持 WebGL 2） |
| **FFmpeg**（可选） | 任意新版 | 仅在语音播报语速 > `1.25×` 时用于保持音色清晰，可用 `winget install Gyan.FFmpeg` 安装 |

安装完成后，重新打开 **PowerShell** 验证环境：

```powershell
git --version
node -v        # 需 >= v22.12.0
npm -v
py --version   # 需 Python 3.10 ~ 3.13（若无 py 命令可用 python --version）
```

### 2. 获取源码

```powershell
git clone https://github.com/ftchan/Project_IOT.git
cd Project_IOT
```

### 3. 创建 Python 虚拟环境并安装后端依赖

在项目根目录的 PowerShell 中执行：

```powershell
# 1. 创建独立的 Python 虚拟环境
py -m venv .venv

# 2. 升级 pip（可选，避免旧版 pip 找不到二进制轮子）
.\.venv\Scripts\python.exe -m pip install --upgrade pip

# 3. 安装后端与视觉质检核心依赖（FastAPI、Uvicorn、OpenCV、pypinyin 等）
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

> **国内网络加速**：若 pip 下载缓慢，可附加清华源：
> ```powershell
> .\.venv\Scripts\python.exe -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
> ```

### 4. 安装前端依赖

```powershell
npm ci
```

> 若 npm 下载缓慢，可临时指定国内镜像：`npm ci --registry=https://registry.npmmirror.com`

### 5. 安装本地离线语音依赖与模型（推荐，启用「你好小智」与 Kokoro 播报）

本系统采用 `sherpa-onnx` 本地 CPU 推理，Windows 上直接安装官方预编译轮子，**无需安装 C++ 编译器或 PortAudio**：

```powershell
# 1. 安装语音识别与麦克风采集依赖（sherpa-onnx + sounddevice）
.\.venv\Scripts\python.exe -m pip install -r requirements-speech.txt
```

随后下载 3 个离线语音模型（Zipformer 唤醒模型 + 中文流式 Zipformer INT8 识别模型 + Kokoro v1.1-zh INT8 播报模型，脚本会自动校验 SHA-256 并解压至 `var\speech-models\`）：

- **方式 A：联网在线安装（GitHub 下载，如本机开有代理请先设置 `HTTPS_PROXY`）**

```powershell
# 若使用本地代理，请改为您的实际代理端口；直连 GitHub 可跳过第一行
$env:HTTPS_PROXY = 'http://127.0.0.1:7897'
.\.venv\Scripts\python.exe -m scripts.install_speech_models
```

- **方式 B：全离线部署（推荐工控机 / 比赛现场无外网环境）**
  - **直接拷贝已安装目录**：将在开发机下好的 `var\speech-models\` 整个文件夹复制到目标 Windows 机器的 `Project_IOT\var\speech-models\` 下（或通过 `$env:IOT_SPEECH_MODEL_DIR` 指定路径）。
  - **或使用已下载的 `.tar.bz2` 官方压缩包目录安装**：
    ```powershell
    .\.venv\Scripts\python.exe -m scripts.install_speech_models --archives D:\speech-archives
    ```
  - 如需更高音质的 Kokoro 全精度播报模型，可追加：`--only tts --tts-quality full`。

- **开启 Windows 麦克风权限**：
  打开 **Windows 设置 → 隐私和安全性 → 麦克风**，确保开启 **「麦克风访问权限」** 与 **「允许桌面应用访问麦克风」**，并在 **系统 → 声音** 中确认默认输入设备有正常音量输入。

### 6. 启动运行

#### 开发模式（带热更新）

```powershell
npm run dev
```

会自动启动 Vite 前端（`5173` 端口）与 FastAPI 后端（`8001` 端口）：
- 工作站地址：`http://127.0.0.1:5173/`
- 后端 Swagger 接口文档：`http://127.0.0.1:8001/docs`

#### 生产部署模式（推荐现场运行与演示）

```powershell
# 1. 类型检查并打包前端静态产物至 dist/
npm run build

# 2. 启动生产服务（FastAPI 单进程在 8000 端口托管前端页面、三维模型与全部 API）
npm start
```

启动后在 Chrome / Edge 打开：`http://127.0.0.1:8000/`（按 `F11` 全屏展示效果最佳）。

#### 自定义端口与后台启动示例（可选）

```powershell
# 自定义端口（例如 8080）
$env:IOT_HOST = '127.0.0.1'
$env:IOT_PORT = '8080'
npm start
```

> **安全说明**：本机作业控制、视觉采图与麦克风语音接口（`WS /ws/v1/speech`）默认仅接受本机回环地址（`127.0.0.1`）访问，建议在部署主机本机直接打开浏览器使用。

可在项目根目录创建 `start.bat`，现场双击即可一键启动生产服务并自动打开浏览器：

```bat
@echo off
cd /d "%~dp0"
start "" http://127.0.0.1:8000/
npm start
```

### 7. Windows 常见问题排查

| 现象 | 原因与解决方法 |
| --- | --- |
| PowerShell 报错「无法加载文件……因为在此系统上禁止运行脚本」 | 使用本文中的 `.\.venv\Scripts\python.exe` 直接执行（无需 `Activate.ps1`），或执行 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` |
| `npm run dev` 提示「请先创建 `.venv`」 | 确认已在项目根目录创建 `.venv`，或通过 `$env:IOT_PYTHON = 'C:\path\to\python.exe'` 指定解释器 |
| 启动报端口被占用（`WinError 10048`） | 用 `netstat -ano \| findstr :8000` 查找占用进程 PID，执行 `taskkill /PID <PID> /F` 释放或修改 `IOT_PORT` |
| 语音助手提示「另一个窗口正在监听」 | 同一时间只允许一个浏览器标签页占用本机麦克风，请关闭多余的本系统标签页后刷新当前页 |
| 语音助手无声音或未播报 | 浏览器默认拦截未交互前的自动音频播放，页面加载后在任意空白处点击一次即可解锁 Kokoro 高清语音 |
| 模型下载超时或校验失败 | 检查代理端口 `HTTPS_PROXY` 是否正确，或改用「方式 B」离线复制 `var\speech-models\` 目录 |

---

## macOS / Linux 快速启动

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m pip install -r requirements-speech.txt
.venv/bin/python -m scripts.install_speech_models
npm ci

# 开发模式（5173 + 8001）
npm run dev

# 生产模式（8000）
npm run build && npm start
```

> Linux 启用麦克风语音需安装系统 PortAudio 库（例如 Debian / Ubuntu 执行 `sudo apt install libportaudio2`）。

---

### 场景工作区与旧数据迁移

当前发布场景、可回退的上一版和单独保存的作业蓝图位于 `var/workspace.sqlite3`。导入的 GLB 原文件按内容哈希保存在 `var/workspace-models/<SHA-256>.glb`，场景记录保存模型 ID 与哈希的对应关系。备份或搬迁工作区时，请在服务停止后一起复制数据库和模型目录。项目自带模型继续从 `models/` 加载。

升级后，用之前编辑场景的浏览器和原网址（包括端口）打开工作站，页面会一次性读取旧 IndexedDB，并在模型文件校验通过后提交迁移。之后的读取、保存、发布和回退均通过本地后端。各浏览器及网址独立迁移；已有工作区遇到不同版本时会保留当前内容，同时将来源数据保存在数据库的 `workspace_imports` 表中。迁移中断后可刷新重试。

---

## 无硬件快速演示

1. **三维蓝图作业模拟**：进入「场景编辑 → 作业蓝图」，加载「标准全流程」模板，开启右侧 **「IO 调试模式」** 后点击 **「同步并运行」**，系统自动切回「全景监控」演示完整五道工序。
2. **红胶视觉质检演示**：进入「开发者模式 → 测试样本」，点击 **「运行双拍测试」**，查看定位图、红胶分割标注、覆盖率、胶宽与缺口判定，并可在「质检历史」中回溯。

---

## 全局 AI 产线助手

产线助手固定显示于**所有页面左下角**（星环动效 + `AI` 徽标），支持语音与文字双通道交互：

- **默认唤醒与打断**：页面加载后自动进入待命状态，说出 **“你好小智”** 触发唤醒并语音回应 **“我在，请说”**；小智播报期间随时说 **“你好小智”** 可立即打断并重新聆听；未展开抽屉时，识别字幕与回复以浮动气泡呈现于图标上方。
- **双保险识别纠偏**：后端开启 `sherpa-onnx` 解码热词（46 个产线核心词），叠加领域错词表与拼音滑窗近音算法（如自动纠正 `国际点云 → 轨迹点云`、`长景编辑 → 场景编辑`、`后段通讯 → 后端通信`、`交路只检 → 胶路质检`）。可在 [server/speech_config.json](server/speech_config.json) 中自由增删 `hotwords`、`corrections`、`wakeWord`、`wakeReply` 与断句参数（`endpointSilenceMs`、`incompleteGraceMs`）。
- **多会话持久化**：点击抽屉顶部按钮可 **新增对话**（历史完整保留于 SQLite）或浏览/切换 **对话历史列表**。
- **常用语音 / 文字指令示例**：

| 场景 | 示例说法 |
| --- | --- |
| 页面切换 | `打开全景监控`、`打开轨迹点云`、`切到场景编辑`、`打开作业蓝图`、`打开后端通信`、`进入开发者模式`、`切到视觉对比` |
| 视图与控制 | `聚焦机械臂`、`复位视角`、`打开/关闭 TCP 轨迹`、`收起/展开监控面板`、`启动/暂停/停止蓝图`、`切到深色/浅色模式` |
| 作业数据汇报 | `汇报上一次的作业情况`、`查一下最新的作业数据`、`汇报上上次的作业情况`、`分析当前工件`、`今天点胶用了多久` |
| 对话管理 | `新增对话`、`打开对话历史`、`打开/关闭产线助手`、`结束对话` |

- **配置 DeepSeek / OpenAI 兼容接口**：进入「开发者模式 → 语音回复 → AI 接口」，填入 API 地址、模型名与 API Key（密钥仅保存在本机 `var/speech-replies/`，不写入代码库）。离线或未配置 AI 时仍可直接查询本机作业库并生成结构化生产汇报。

---

## 真实设备接入与视觉质检

- **PLC / ABB 实机接入**：在「场景编辑 → 作业蓝图」核对工序点位、关闭「IO 调试模式」并同步，然后运行 `iot_program.collect_workcell` 上报西门子 PLC 与 ABB RWS 实时遥测。详见 [现场联调说明](iot_program/现场联调.md)。
- **视觉质检与分流验收**：支持 U6 双拍样片、同图调参、照片上传（JPEG/PNG ≤ 12 MiB）与 USB 工业相机（macOS 原生 AVFoundation / Windows 浏览器 WebUSB 授权设备），检测结论与设备分流反馈分别归档于 `var/vision.sqlite3` 与 `var/operations.sqlite3`。

---

## 环境变量与核心接口

| 环境变量 | 说明 | 默认值 |
| --- | --- | --- |
| `IOT_PYTHON` | 指定后端 Python 解释器路径 | `.venv` 内 Python |
| `IOT_HOST` / `IOT_PORT` | 生产模式监听地址与端口 | `127.0.0.1` / `8000` |
| `IOT_SPEECH_MODEL_DIR` | 本地离线语音模型目录 | `var/speech-models` |
| `IOT_SPEECH_CONFIG` | 唤醒词、热词、指令与纠偏配置路径 | `server/speech_config.json` |
| `IOT_SPEECH_REPLY_DIR` | 语音回复规则、密钥与固定 WAV 目录 | `var/speech-replies` |
| `IOT_OPERATION_DB` | 作业采样与助手对话历史 SQLite 路径 | `var/operations.sqlite3` |
| `IOT_VISION_DB` | 视觉质检记录 SQLite 路径 | `var/vision.sqlite3` |
| `IOT_WORKSPACE_DB` / `IOT_WORKSPACE_MODELS` | 场景工作区 SQLite 路径与导入模型原文件目录 | `var/workspace.sqlite3` / `var/workspace-models/` |
| `IOT_WORKCELL_MODE` | 蓝图、点位绑定与 IO 调试配置路径 | `var/workcell-mode.json` |

完整 REST / WebSocket 接口文档在开发模式下可直接访问 `http://127.0.0.1:8001/docs`（或调用 `GET /api/v1/lines/cell-01/operations/catalog`）。主要端点包括：
- **实时与作业**：`WS /ws/v1/lines/cell-01`、`GET /api/v1/lines/cell-01/snapshot`、`GET /api/v1/lines/cell-01/cycles`、`POST /api/v1/lines/cell-01/operations/ask`
- **语音与助手**：`WS /ws/v1/speech`、`POST /api/v1/speech/synthesis`、`POST /api/v1/speech/replies/match`、`GET /api/v1/lines/cell-01/assistant/history/conversations`
- **视觉质检**：`POST /api/v1/vision/sample-pair`、`POST /api/v1/vision/camera-capture`、`GET /api/v1/vision/sessions`

---

## 项目结构与测试

| 目录 / 文件 | 说明 |
| --- | --- |
| [src/](src/) | React 19 + TypeScript + Three.js 前端（`ui/` 页面与助手、`scene/` 3D 孪生、`blueprint/` Blockly 蓝图、`vision/` 质检界面） |
| [server/](server/) | FastAPI 后端（遥测采集归档、作业查询与 AI 助手、OpenCV 视觉引擎、sherpa-onnx 语音唤醒/识别/热词纠偏/Kokoro 播报） |
| [shared/process.json](shared/process.json) | 前后端共享的五道工序、工位坐标与时间轴定义 |
| [models/](models/) | 产线设备 GLB 三维模型及监控轻量版（更新后可运行 `node scripts/build-monitor-models.mjs` 重新压缩） |
| [scripts/](scripts/) | 前后端一键启动脚本（`serve.mjs`）、语音模型安装器（`install_speech_models.py`） |
| [iot_program/](iot_program/) | 西门子 PLC 与 ABB RWS 现场采集程序及联调文档 |
| [tests/](tests/) | 后端单元测试（作业归档、查询问答、视觉质检、语音唤醒/打断/热词/纠偏、多会话历史） |
| `var/` | 本机运行时数据目录（SQLite 数据库、语音模型、API 密钥配置，已在 `.gitignore` 中忽略） |

运行校验与测试：

```powershell
# Windows PowerShell
npm run typecheck
npm run build
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

```sh
# macOS / Linux
npm run typecheck
npm run build
.venv/bin/python -m unittest discover -s tests -v
```
