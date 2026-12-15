# dsh-voice-to-text — 语音转逐字稿

[![DeepSeek Harness 0.3.x](https://img.shields.io/badge/DeepSeek%20Harness-0.3.x-111?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness) [![npm](https://img.shields.io/badge/npm-dsh--voice--to--text-CB3837?style=flat-square)](https://www.npmjs.com/package/dsh-voice-to-text) [![MIT](https://img.shields.io/badge/License-MIT-111?style=flat-square)](LICENSE)

**把会议、访谈、播客、通话录音变成带说话人分离、带时间戳的逐字稿。**

本地离线识别（Paraformer / SenseVoice / Whisper，纯 sherpa-onnx，无需 Python）· 云端 ASR（OpenAI 兼容接口、阿里云百炼、火山引擎、腾讯云、讯飞）· 说话人分离 · 播放器逐句跟读 · md / srt / txt / json 导出 · Agent 工具


dsh-voice-to-text 是一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件。拖入一个音频/视频文件，选一个识别引擎，得到一份可校对、可跳播、可导出的逐字稿；也可以让 Agent 直接用 `transcribe_audio` 处理本地路径或下载链接。所有本地识别都在你的电脑上完成，音频不出机器。

| 首页 · 转写编排 | 任务进度 · 阶段卡 |
| --- | --- |
| ![首页：拖入文件、选引擎、开始转写](https://raw.githubusercontent.com/iTraceur/dsh-voice-to-text/main/assets/home-light.png) | ![进行中：探测到导出的阶段进度](https://raw.githubusercontent.com/iTraceur/dsh-voice-to-text/main/assets/progress-light.png) |
| **阅读器 · 逐句跟读** | **设置 · 语音本地模型** |
| ![阅读器：播放器与说话人着色的逐句文本](https://raw.githubusercontent.com/iTraceur/dsh-voice-to-text/main/assets/reader-playing.png) | ![设置：模型清单与就地下载](https://raw.githubusercontent.com/iTraceur/dsh-voice-to-text/main/assets/settings-engines-light.png) |
| **设置 · 语音云端模型** | **暗色主题 · 首页** |
| ![设置：云端引擎与凭据](https://raw.githubusercontent.com/iTraceur/dsh-voice-to-text/main/assets/settings-engines-cloud-light.png) | ![暗色主题下的首页](https://raw.githubusercontent.com/iTraceur/dsh-voice-to-text/main/assets/home-dark.png) |

界面跟随 DSH 主题令牌（`--dsw-*` / `--ds-*`），自动适配明暗；只用宿主字体，不引入外部资源。

## 识别引擎

| 引擎 | 位置 | 特点 |
| --- | --- | --- |
| Whisper | 本地 | int8，tiny → large-v3（默认 small），多语言，模型首次使用时自动下载 |
| Paraformer 中文 | 本地 | 字级时间戳 + CT-Transformer 标点恢复，中文比 Whisper 快 2–3 倍，支持热词 |
| SenseVoice 多语 | 本地 | 中/英/日/韩/粤语，自带标点与数字规整（ITN），中文准确度接近 Paraformer，支持粤语 |
| 腾讯云 ASR | 云端 | 录音文件识别：大模型引擎（2.0 / 会议版）+ 通用引擎（每月有免费额度，默认 `16k_zh`），自带说话人分离，URL 输入走对象存储中转 |
| OpenAI 兼容接口 | 云端 | 任何实现 `/audio/transcriptions` 的服务（gpt-4o-transcribe 等） |
| 阿里云百炼 | 云端 | DashScope Paraformer / Fun-ASR / Qwen-ASR 录音文件识别；模型下拉支持从厂商获取——填业务空间 ID 后走百炼 MaaS 接口（服务端按语音识别能力筛选、带官方中文名），否则走兼容接口并过滤插件不支持的通道 |
| 火山引擎 | 云端 | 豆包语音 2.0 大模型录音文件识别：说话人分离、热词、25 语种自动映射（经对象存储中转提交文件链接） |
| 讯飞录音转写 | 云端 | 大模型录音文件识别：中英 + 方言、角色分离（经对象存储中转提交文件链接） |

说话人分离：云端引擎自带分离优先；本地引擎用 pyannote-segmentation 3.0 + 声纹嵌入（中文 ERes2Net / 英文 TitaNet）聚类，同样纯 sherpa-onnx、无需 Python。识别完成后按**句级声纹**二次纠偏——把跨说话人边界的聚类窗口拆开、边缘句归错人的自动改正，拿不准的句子标「低置信」提示复核。可指定人数，也可对已完成的任务只重跑分离。阅读器里逐句支持手动改判（仅此句 / 从这句起）与句子拆分（一句话混着两人时在句内选点拆开、逐段指定说话人，可撤销合并）。

## 快速开始

在 DeepSeek Harness 的「插件」→「添加插件」中输入 **`dsh-voice-to-text`** 安装，重启后从左侧边栏打开「语音转逐字稿」。也可以用命令行：

```bash
dsh plugin --profile desktop add dsh-voice-to-text   # 桌面版（安装前退出 DSH，安装后重新打开）
dsh plugin --profile web add dsh-voice-to-text       # 网页版（安装后重启 dsh web）
```

- **ffmpeg**：自动处理，无需配置——随包自带全平台预编译二进制（`@ffmpeg-installer/ffmpeg` 覆盖 macOS arm64/x64、Linux x64/arm/arm64、Windows x64/ia32），找不到时退回系统 PATH 里的 `ffmpeg`；两者都不可用时任务报 `env/ffmpeg-missing`，装一个 ffmpeg（macOS `brew install ffmpeg`、Windows `winget install ffmpeg`、Linux 用发行版包管理器）后重启 DSH 即可。
- **本地模型**（Paraformer / SenseVoice / Whisper / 标点 / 分离 / VAD）：首次使用时自动下载，按 ModelScope（国内最快）→ Hugging Face → hf-mirror.com 顺序探测，可在「设置 › 高级 › 模型下载源」调整。
- **云端引擎**：在「设置 › 语音模型」填凭据（存入 DSH 凭据库，不写配置、不进日志），提交前面板会要求你确认音频可以上传。

## 功能导览

面板入口在左侧边栏「语音转逐字稿」，分「工作台」与「设置」两个标签。

### 工作台

左栏是任务库（按今天/昨天/星期分组，可按 进行中/已完成/失败 筛选，行内可下载、重试、取消、删除）；右侧主区按状态切换：

- **首页**：「继续阅读」最近一份逐字稿、进行中任务条、转写编排区——拖入文件 → 选引擎 → 选项 → 开始。
- **进行中**：阶段卡（探测 → 解码 → 上传/模型下载 → 分离 → 识别 → 合并 → 导出），可随时取消；失败显示原因、修复提示与重试。
- **阅读器**：播放器（±5 s、倍速、跟随播放高亮、按说话人着色的时间带）、说话人图例（点击改名、重新分离）、逐句时间码 + 文本——点任意一句跳播，`Space` 播放/暂停，`←`/`→` 切句；句子旁的小按钮可改判说话人（仅此句 / 从这句起）或拆分句子（点击字词定位拆点，可撤销）；导出菜单（md/srt/txt/json）。

语言默认自动检测：Whisper 用首个可判定的单元钉住语言并对矛盾结果纠正一次，整段保持同一语言；也可在设置或提交时指定（zh、en、ja…）。

### 设置

左侧分区导航按 基本 / 识别 / 云端 / 其他 分组（基本、语音模型、说话人分离、对象存储中转、高级），底部统一保存（`⌘S`）；导航圆点提示未保存修改或所选云端引擎缺凭据。

- **语音模型**：只显示当前引擎自己的设置。Whisper 是模型清单（大小、是否已下载、可就地下载）与语言钉住；Paraformer 是热词与默认权重；云端厂商是接口地址、模型、专属项与凭据。模型框可直接填厂商的模型 ID，也可从下拉选常用模型（每个常用模型带一句用途说明）；OpenAI 兼容接口与阿里云百炼支持「从厂商获取模型列表」，并自动过滤插件通道不支持的模型（如实时识别通道）。每个本地模型都逐个说明用途、何时需要、缺失会怎样。
- **对象存储中转**：火山引擎只接受文件链接，必须经自有对象存储；阿里云百炼默认走内置临时存储，配置自有存储后优先自有存储、临时存储兜底；其他引擎直接上传。

### 云端上传须知

没有全局开关。选中云端引擎时，面板写明音频的去向（直接上传 / 经你的对象存储 / 经阿里云内置临时存储），勾选一次「我同意将这段音频上传到该服务」后按厂商记住；未勾选的提交会被拒绝（`provider/consent-required`）。Agent 调用云端引擎时需显式传 `confirmCloudUpload=true`。

## Agent 工具

| 工具 | 用途 |
| --- | --- |
| `transcribe_audio` | 提交转写任务（本地路径或下载链接），可指定引擎、语言、说话人数、导出格式 |
| `get_transcript` | 读取逐字稿（Markdown / 结构化 JSON） |
| `list_transcripts` | 列出历史任务 |
| `cancel_transcription` | 取消进行中的任务 |

对 Agent 可以直接说：

> 帮我把 ~/Recordings/周会-1208.m4a 转成逐字稿，分开说话人，导出一份 Markdown 和一份 SRT。

## 数据布局

```
<dataRoot>/                      默认 ~/.dsh/data/dsh-voice-to-text
├── models/<model-dir>/          已下载的 ONNX 模型
├── uploads/                     页面上传的临时文件（提交后即删除）
└── jobs/<jobId>/
    ├── job.json                 任务状态、进度、结果、错误
    ├── input.<ext>              上传文件的副本
    ├── audio-16k.wav            解码后的单声道 WAV（按 keepWav 策略保留）
    ├── transcript.json          结构化逐字稿（含逐句时间戳；md/srt/txt 由客户端现场渲染导出）
    ├── alignment.json           说话人区间 / VAD / 单元（用于重新分离）
    └── diarize-debug.json       句级声纹改判的诊断快照（成功与失败都记录）
```

## 安全与信任模型

- **数据边界**：音频文件与逐字稿只落在本机 `dataRoot` 与你配置的导出目录；插件无遥测、无任何回传。
- **本地识别**：whisper/paraformer 走本机 worker 进程（stdin/stdout NDJSON），不经过网络。
- **云端识别**：仅在你配置了对应 API Key 并勾选云服务同意后启用；音频与密钥只经 **HTTPS** 发往该厂商（baseUrl 强制 https，`http://` 会在运行时被拒绝）。
- **上传中继**（可选）：若配置了 relay，音频会经由中继转存到对象存储后再提交给厂商——请只配置你信任的中继地址。
- **模型下载**：所有模型文件固定来源修订号与 sha256 校验和，拒绝非 https 源；下载不匹配即报错，不落盘。
- **本地音频服务**：预览用的 HTTP 服务只绑定 `127.0.0.1`，URL 携带一次性 token，任务删除即失效。
- **凭据**：API Key 存于本机数据目录的 secrets 存储，不会出现在日志与任务记录中。

## 开发

```bash
npm install            # 安装 sherpa-onnx-node、@ffmpeg-installer/ffmpeg、esbuild
npm run build          # 生成 client.js（浏览器面板）
npm test               # node --test（对齐/切分/格式化等纯逻辑）
npm run check          # 语法检查全部 JS + i18n 键覆盖率
```

在 DSH 中从本地目录安装：设置 → 插件 → 从本地目录安装，选择本仓库目录。插件 id 为 `stt-transcriber`。修改源码后需要 `npm run build` 并重启 DSH。

脱离 DSH 的验证脚本：

```bash
npm run smoke:local -- <audio> [local|paraformer] [whisperModel]     # 直接跑本地流水线
npm run smoke:host -- [dataRoot] [whisperModel] [provider] [audio]   # 假 ctx 跑真实 Host 入口 + HTTP API
npm run smoke:client                                                 # vm 中加载 client.js 做静态渲染检查
npm run smoke:dom -- [dataRoot] [model] [audio]                      # jsdom 挂载真实 client.js 连真实 Host
npm run smoke:visual                                                 # 无头 Chromium 截图到 .shots/（明/暗）
node scripts/debug-vad.mjs <wav>                                     # 打印 VAD 与分离区间
node scripts/smoke-volcengine.mjs                                    # 真凭据冒烟火山引擎（读 ~/.dsh 凭据与 storage 配置）
```

macOS 可用 `say -v Tingting -o test.aiff "…"` 生成测试语音。

### 目录结构

```
index.js                 Host 入口（cordis 插件：Config、服务、路由、Agent 工具）
client.js                浏览器面板（由 scripts/build-client.mjs 生成）
src/host/                服务端：config、service、routes、tools、pipeline、engine、job-store、model-store、ffmpeg、uploaders、providers/
src/worker/main.js       sherpa-onnx 推理子进程（VAD / ASR / 分离 / 标点），loopback HTTP + Bearer
src/shared/              两端共用纯逻辑：常量、错误码、格式化、对齐、逐字稿模型、渲染、模型目录
src/client/              面板源码（React，esbuild 打包）
scripts/                 构建、语法检查、冒烟脚本
test/                    node --test 单元测试
```

### 错误码

任务失败时 `job.error.code` 为稳定错误码：`env/ffmpeg-missing`、`env/no-audio-stream`、`env/decode-failed`、`env/tar-missing`、`model/download-failed`、`model/checksum-mismatch`、`engine/start-failed`、`provider/credentials-missing`、`provider/consent-required`、`provider/auth-failed`、`provider/rate-limited`、`provider/quota`、`provider/request-failed`、`provider/unknown`、`input/unsupported`、`upload/too-large`、`upload/too-long`、`upload/invalid-file`、`upload/no-uploader`、`job/busy`、`job/not-found`、`job/invalid-state`、`job/cancelled`、`job/interrupted`、`job/wav-missing`、`internal`。`retryable` 为真时页面与工具会提示可重试。

---

## 反馈与交流

如使用中遇到问题或有更好的想法，欢迎提 [Issue](https://github.com/iTraceur/dsh-voice-to-text/issues) 或 PR，请附上 DSH 与插件版本、复现步骤；界面问题可附完整截图。

也欢迎加微信交流（备注「**语音逐字稿**」）：

<div align="center">
  <img src="https://raw.githubusercontent.com/iTraceur/dsh-voice-to-text/main/assets/wechat-author.png" width="172" alt="作者微信二维码"><br>
  <sub><b>iTraceur</b> · 加好友请备注「语音逐字稿」</sub>
</div>

---

## 许可证与致谢

本项目采用 [MIT 许可证](LICENSE) 开源。感谢 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供插件宿主能力，也感谢 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 与 Paraformer、SenseVoice、Whisper、pyannote 等开源语音模型与工具，让「音频不出本机」的本地识别成为可能。
