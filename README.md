# 慧眼涂芯 · PCBA 数字孪生工作站

面向 `cell-01` 点胶产线，提供 ABB／PLC 实时监控、三维孪生、Blockly 作业蓝图、OpenCV 红胶质检、轨迹回放和语音产线助手。核心功能和语音模型可离线运行。

[启动](#安装与启动) · [作业与质检](#作业与质检) · [真机接入](#真机接入) · [无硬件演示](#无硬件演示) · [现场交接](handoff.md)

## 工作站入口

| 页面 | 用途 |
| --- | --- |
| 全景监控 `/#monitor` | 查看机械臂、PLC I/O、RAPID 程序、网页 HMI 和视觉质检 |
| 作业蓝图 `/#blueprint` | 编排工序和 I/O，运行三维仿真 |
| 轨迹点云 `/#replay` | 按作业编号回放 ABB／PLC 数据、TCP 轨迹、质检照片和分流结果 |
| 场景编辑 `/#editor`、场景交换 `/#exchange` | 编辑三维布局和导入导出场景 ZIP |
| 开发者模式 `/#developer` | 配置真实作业、相机、质检预设和语音，运行单图质检及同图调参 |
| 后端通信 `/#communication` | 查看设备连接、延迟和断流恢复 |

标准工序为进料、抓取与点胶、固化前质检、UV 固化与输送、龙门取料。质检通过后走固化和成品流程，NG 进入废料区。[工序定义](shared/process.json) · [机台点位与作业规则](机台点位与作业规则.md)

## 安装与启动

需要 Node.js `≥ 22.12`、64 位 Python `3.11–3.13`（推荐 `3.13`），以及支持 WebGL 2 的 Chrome 或 Edge。在项目根目录安装依赖。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm ci
```

Windows 拉取项目后，联网双击 [`install-windows.cmd`](install-windows.cmd)。脚本会复用兼容的 Node.js 和 Python，缺少时用 WinGet 安装 Node.js LTS 和 64 位 Python 3.13。依赖安装完成后自动启动预览，在浏览器打开 `http://127.0.0.1:18872/`。首次安装可能需要确认 Windows 权限提示。以后直接运行 `start-preview.cmd`。

也可以先自行安装 Node.js 和 64 位 Python 3.13，再在项目根目录打开 PowerShell 执行以下命令。

```powershell
py -3.13 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm.cmd ci
.\start-preview.cmd
```

如需离线语音，用同一个虚拟环境另装 `requirements-speech.txt`，再执行 `python -m scripts.install_speech_models`。无外网时可复制 `var/speech-models/`，或指定 `--archives` 加载离线压缩包。

| 启动方式 | 命令 | 默认端口 |
| --- | --- | --- |
| 开发 | `npm run dev` | 前端 5173，后端 8001 |
| 开发预览 | `npm run dev:preview`，Windows 也可运行 `start-preview.cmd` | 前端 18872，后端 18871 |
| 正式运行 | 先 `npm run build`，再 `npm start` | 8000，由后端托管 `dist/` |

在工作站本机用 `127.0.0.1` 打开页面，由本机执行相机和真实作业操作。开发预览默认复用本机 `var/` 和采集器配置。隔离演示时分别配置运行数据路径，并将 `IOT_DISABLE_ABB_COLLECTOR` 和 `IOT_DISABLE_PLC_COLLECTOR` 设为 `1`。

首次启动时，从 `shared/workstation-defaults/` 加载仿真与现场作业蓝图、I/O 配置、ABB／PLC 连接参数、WebPLC 登录配置和播报规则。打开工作区时同步 `shared/scene-workspace.json` 中的发布场景。拉取后重启后端时，首次同步或仓库值变化会更新 ABB 密码及 ABB／PLC 采集开关。其它已有的本机连接参数优先；外部 AI 接口密钥在目标机单独配置。首次接入真机前，在「开发者模式 → 真实作业」关闭 I/O 调试并分别测试连接。

## 作业与质检

在「开发者模式 → 质检结果预设」分别批量追加 JPEG／PNG 格式的 OK 和 NG 照片。用每张照片的上移、下移按钮设定顺序，也可移除单张照片。OK 和 NG 各自从上到下循环，取到末尾后回到第一张。页面拍照和现场手动质检共用取图进度，真实自动作业单独记录进度。重新排序后，各模式都从该组第一张开始。

首次使用质检时，默认本机数据库会载入仓库里的 [OK 样图](server/vision_samples/inspection-preset-ok.jpg)、[NG 样图](server/vision_samples/inspection-preset-ng.png) 和内置 PCB 基准图。拉取更新并重启后端后，[随仓库发布的预设照片](server/vision_samples/inspection-gallery) 会追加到默认本机数据库的对应图库。本机原有照片按当前顺序保留，每张发布照片只导入一次。「真实作业使用质检预设」同步仓库发布值，目前为开启。每次发布值只应用一次，收发机器之后可继续在页面调整本机开关。

| 模式 | 作业与判定流程 | 开启质检预设 | 关闭质检预设 |
| --- | --- | --- | --- |
| **页面拍照及现场手动** | 在「全景监控 → 视觉质检」点击「拍照」后选择 OK 或 NG。ABB 处于手动模式时，PLC 发起的拍照也会打开人工质检，判定后进入 PLC 交接。 | 取对应组的下一张照片，配置 DeepSeek 后发送该图分析并播报。未取得实拍时，可选择已有预设的一项。 | 现场取图后由操作员判定，报告分析本次实拍。 |
| **真实自动** | ABB 处于 `AUTO`。补光、拍照、回传和 PLC 分流按现场流程执行。 | OK、NG 组各有至少一张照片时，收到有效相机回传后按 **NG → OK → NG → OK** 循环，每次取对应组的下一张照片。任一组为空时，OpenCV 分析实拍并判定。 | OpenCV 分析实拍并判定，报告和归档使用该实拍图。 |
| **仿真** | 开启 I/O 调试并运行作业蓝图。**OK、NG 和分流都按蓝图走。** | 依蓝图结果取对应组的下一张照片，仿真单独记录两组取图顺序。对应组为空时分析可用的实拍，两种图都没有时播报蓝图结果并提示缺图。 | 使用相同的蓝图和仿真取图顺序。 |

- 点击「清空预设循环」后，下一次真实自动质检从 NG 开始，OK、NG 两组的自动取图都从第一张开始。关闭预设后重新开启，也会重置手动取图进度。
- 同一次拍照重试会复用已保存的照片和判定。相机未回传时生成的独立图像报告不会推进轮播，PLC 继续等待有效回传。
- 预设槽位、人工选择或蓝图分支决定作业采用的结果时，报告会另列该图的 OpenCV 检测结论和可测指标。两者存在差异时，可在报告中区分作业判定和图像检测。
- 每次完成的拍照质检保存照片与判定。采用预设时，记录会保留当次使用的预设照片。取得的现场实拍可在「质检记录 → 查看现场原图」打开。
- 「全景监控 → 视觉质检」可按作业编号搜索往期记录，列表滚动加载。历史和产线助手的质检图片可点击放大。「开发者模式 → 质检历史」用于复核已保存的采图记录。
- 「质检结果预设」也可上传或恢复 PCB 基准图。基准图用于配准双电容板和定位胶路。OpenCV 分别测量蓝、绿电容前半圈的覆盖率、缺口和胶宽，并检查全板溢胶和区域外粘胶，尺寸按配准后的像素计量。[内置基准图](server/vision_samples/pcb-capacitors-reference.png) · [涂胶前样本](server/vision_samples/pcb-capacitors-before.jpg)

## 真机接入

关闭 I/O 调试。在「开发者模式 → 真实作业」配置并测试采集器，在「USB 相机」检测连接并允许浏览器采图。

| 设备 | 连接 | 本机配置 |
| --- | --- | --- |
| ABB IRB 120 | RWS 1.0。交换机 `http://192.168.2.3`，服务口 `http://192.168.125.1` | `var/abb-collector.json` |
| Siemens S7-200 SMART | 默认 S7comm 只读 `192.168.2.1:102`，TSAP `0100 → 0200`。WebPLC 读写 `https://192.168.2.1/Web_api` | `var/plc-collector.json` |

- **拍照和交接**。ABB 上报 `go_shuchu=4` 且 PLC `M10.7=1` 时触发拍照，`Q1.5` 控制补光。有 WebPLC 写权限时写入互斥的 OK 位 `M10.5` 或 NG 位 `M10.6`，1 秒后置完成位 `M10.4`。ABB 上报 `5` 或 `6` 时复位三个位。可在「PLC 质量交接核对」查看写入和 `M10.0` 回读。
- **实际去向**。`5→1` 记录成品，`6→1` 记录废料，`I3.6=1` 表示 UV 放料，`I0.0=0` 表示急停。工作站按控制器反馈归档。
- **网络和权限**。在「PLC 实时接入」保存并测试 WebPLC 凭据，按现场可信渠道核对设备证书指纹。网络地址、独立采集脚本、网页 HMI 和实板核对步骤见[现场联调](iot_program/现场联调.md)。

## 无硬件演示

1. 打开顶部「作业蓝图」，载入「标准仿真流程」并开启 I/O 调试。
2. 点击「保存并等待 go_shuchu」→「触发仿真」→「查看仿真」。标准蓝图先走 NG 废料，再走 OK 固化入盒。
3. 单独验证视觉算法时，进入「开发者模式 → 照片质检」，运行内置样本或上传一张 PCB 照片。用「同图调参」对比同一张图的测量结果。

## 产线助手

工作站本机页面默认开启语音唤醒监听。首次访问时允许浏览器使用麦克风，若浏览器暂停音频，点击页面即可继续。说「你好小智」唤醒或打断播报，可切换页面、聚焦设备、查询历史作业。用产线助手的麦克风按钮关闭监听后，同一浏览器会记住该设置。质检卡片保留检测依据和照片，可放大图片并重播。

「开发者模式 → 语音回复 → AI 接口」可配置 DeepSeek 或 OpenAI 兼容接口。选择「生产记录直接从本机查询」可离线核对本机作业库。现场质检照片展示时长可在「USB 相机」中设置，默认 5 秒。

### 查询关键词

关键词可以和时间、工序或工件编号组合，键入或说出整句均可。

| 查询内容 | 常用关键词 | 输入示例 |
|---|---|---|
| 质检记录 | 视觉质检、视觉检测、相机检测、拍照结果、拍照记录、胶路质检、质控、品控 | 查询最近一次视觉质检结果 |
| 对比和排名 | 分析、解读、对比、比较、比比、比对、差别、差异；最好、最佳、最优、最差、最不理想 | 解读前面两次的视觉检测；比比过去三次的相机检测；哪一期的质检结果最好 |
| 判定筛选 | 合格、通过、达标、OK；不合格、未通过、没有通过、未达标、NG | 最近一次 NG 是什么时候；前两张拍照记录里面哪些没有通过 |
| 质检统计 | 统计、汇总、盘点、数量、几条、多少次、合格率、不良率、良率 | 统计最近三次相机检测的合格率；今天有几次不合格 |
| 质检指标 | 胶宽、漏胶、断胶、胶路覆盖率、最长缺口 | 查最近一次视觉质检的胶路覆盖率 |
| 作业汇报 | 汇报、播报、总结、复盘、回顾、简报；作业情况、生产概况、作业报告、作业数据、作业记录 | 复盘刚结束的生产情况 |
| 工序和时长 | 进料、上料、点胶、涂胶、施胶、拍照、固化、UV、龙门、滑台；时长、耗时、用时、节拍、多久 | 上料工序花了多长时间 |
| 轨迹和机器人 | TCP、轨迹、点云、路径、坐标、采样；六轴、关节、角度、负载、夹爪、J1 至 J6 | 查询最近一次机械臂的 TCP 路径；查昨日的六轴角度记录 |
| PLC 和程序 | PLC、I/O、点位、位地址、红外；RAPID、程序、行号、第几行、语句 | 查 PLC 的 Q0.0；机器人程序走到第几行了 |
| 设备和诊断 | 在线、离线、掉线、连接、后端通信；异常、报警、故障、超时、原因、排查 | 后端通信掉线了吗 |
| 查询范围 | 最近、最新、前两次、上两次、前两张、过去三次、刚拍完、上一次、上上次、倒数第二次；今天、今日、昨天、昨日、前天、日期、过去 24 小时、工件编号 | 查询工件 LIVE-101 的视觉质检结果 |

对比、筛选和统计使用已完成的拍照质检记录。比较时先看 OK／NG，判定相同且照片来源、检测配方一致时再比较胶路覆盖率和最长缺口。质检占比按拍摄记录计算。可接着问「其中哪条通过了」或「这几次哪条更好」，沿用上一问的质检范围。

### 页面和操作口令

| 用途 | 口令示例 |
|---|---|
| 打开工作区 | 打开全景监控、打开轨迹回放、打开场景编辑、打开作业蓝图、打开后端通信、打开开发者模式、场景导入导出 |
| 打开监控页 | 打开产品监控、打开视觉质检、打开程序监控、打开 HMI 监控、打开 I/O 调试 |
| 打开开发者工具 | 打开真实作业、打开 USB 相机、打开测试样本、打开同图调参、打开照片质检、打开质检历史、打开语音回复 |
| 调整视图 | 聚焦机器人、复位视角、开启／隐藏／切换 TCP 轨迹、展开／收起监控面板、切换深色／浅色模式 |
| 控制作业蓝图 | 启动蓝图、暂停蓝图、停止蓝图 |
| 操作助手 | 打开／收起产线助手、新建对话、打开对话历史、分析当前工件、播报当前工件、结束对话 |

完整的固定口令保存在 [语音配置](server/speech_config.json)。手动启用预设后的图片分析使用 `deepseek-flash`。DeepSeek 未配置或请求失败时播报本地质检报告。

真实作业期间，ABB 采集器以 50 毫秒为目标间隔读取 TCP 位姿，实际频率取决于控制器和网络响应。在产线助手输入「分析最近一次作业的点胶轨迹」或指定工件编号，DeepSeek 会结合实测坐标、采样间隔、工序和可用的 RAPID 行号分析。单次最多传送 1024 个实测点，更长的轨迹按工序保留边界并提供本机全量统计。

## 镜头畸变校正

使用实际质检镜头和采集模式，拍摄至少 8 张不同位置和角度的棋盘格照片。示例棋盘格为 9 列、6 行内角点。

```sh
.venv/bin/python -m scripts.calibrate_vision_lens ./calibration-photos --corners 9 6
```

默认写入 `var/vision-lens.json`。分析现场照片时自动应用本机标定，上传单图和同图调参可选择是否应用。双电容基准图用于 PCB 配准，镜头标定用于校正成像畸变。

## 场景工作区与旧数据迁移

- 发布场景与工序绑定在 [shared/scene-workspace.json](shared/scene-workspace.json)，轨迹快照及质检证据在 [shared/trace-history/](shared/trace-history/)。发布机首次运行 `git config --local core.hooksPath .githooks`，之后提交时导出最新已发布数据。
- 只发布数据时运行 `npm run commit -- -m "更新场景和轨迹作业"`。接收机拉取后启动新版后端并刷新页面。轨迹作业的已确认删除随下次发布同步，独立质检记录仍可查询。
- 停服备份 `var/workspace.sqlite3` 时一并保存 `var/workspace-models/`。旧 IndexedDB 用原浏览器和原网址（含端口）打开新版一次即可迁移。被替换的本机布局保存在 `workspace_imports`，被替换的同编号轨迹保存在 `trace_release_backups`。

## 环境变量与接口

| 用途 | 环境变量 |
| --- | --- |
| 启动 | `IOT_PYTHON`、`IOT_HOST`、`IOT_PORT`、`IOT_DEV_HOST`、`IOT_DEV_PORT`、`IOT_DEV_BACKEND_PORT` |
| 采集 | `IOT_ABB_COLLECTOR_CONFIG`、`IOT_PLC_COLLECTOR_CONFIG`、`IOT_DISABLE_ABB_COLLECTOR`、`IOT_DISABLE_PLC_COLLECTOR` |
| WebPLC | `IOT_PLC_WEB_USERNAME`、`IOT_PLC_WEB_PASSWORD`、`IOT_PLC_WEB_CERT_SHA256` |
| 作业与质检 | `IOT_WORKCELL_MODE`、`IOT_OPERATION_DB`、`IOT_VISION_DB`、`IOT_U6_PROFILE`、`IOT_CAPACITORS_PROFILE`、`IOT_VISION_LENS_PROFILE` |
| 场景与语音 | `IOT_WORKSPACE_DB`、`IOT_WORKSPACE_MODELS`、`IOT_SPEECH_MODEL_DIR`、`IOT_SPEECH_CONFIG`、`IOT_SPEECH_REPLY_DIR` |

默认使用 `var/workcell-mode.json`、`var/operations.sqlite3`、`var/vision.sqlite3` 和本机工作区。完整 REST 接口见开发后端 `http://127.0.0.1:8001/docs`。实时遥测为 `WS /ws/v1/lines/cell-01`，语音识别为 `WS /ws/v1/speech`。

## 项目结构与测试

[src/](src/) 是 React、Three.js 和 Blockly 前端，[server/](server/) 是 FastAPI、采集器、视觉及语音后端，[shared/](shared/) 保存共享点表、工序与场景。[models/](models/) 保存设备 GLB，更换内置模型后用 `node scripts/build-monitor-models.mjs` 更新监控模型。

```sh
npm run build
node --test tests/*.test.mjs
IOT_DISABLE_ABB_COLLECTOR=1 IOT_DISABLE_PLC_COLLECTOR=1 .venv/bin/python -m unittest discover -s tests -v
```

Windows 在 PowerShell 中单独设置两个 `$env:` 变量，再用 `.\.venv\Scripts\python.exe` 执行后端测试。
