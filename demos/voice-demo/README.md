# 实时语音演示 Demo

一个零依赖的浏览器演示页面，用一条 WebSocket 串起 `ASR → LLM → TTS`，覆盖三个场景：

| 场景 | 说明 | 关键配置 |
| --- | --- | --- |
| 会议记录 | 实时转写，按句定稿、按分钟聚合，可导出 Markdown | `input=audio` + `output=text` + `bypass_llm=true`（纯 ASR） |
| 实时转翻 | 边说边转写，按句翻译成目标语言，单栏双语字幕 | `input=both` + `output=text`，提示词由源/目标语言生成 |
| 快问快答 | 语音/文字提问，可带预置知识提示词与语音播报 | `input=text` + `output=text`，`history=true` |

页面调用的是组合虚拟模型 `/v1/tools/rtc`（ASR → LLM → TTS 级联）。单独使用 ASR / TTS 的接入方式见
[docs/asr.md](../../docs/asr.md) 与 [docs/tts.md](../../docs/tts.md)。

## 架构

```text
浏览器 ──ws(s)──> 同源 nginx ──ws──> 语音服务 ──HTTP──> ASR / LLM / TTS 模型服务
         静态页面 + /v1/tools 反代               （模型由服务端配置）
```

- 浏览器只访问页面同源地址，不直接连接后端端口，也不需要知道 ASR / LLM / TTS 的模型路径或名称。
- nginx 负责静态页面和 `/v1/tools` 反向代理（含 WebSocket upgrade）。
- 语音服务负责编排三个模型；模型路径、模型名称、推理服务地址都在服务端配置。

## 快速开始

### 1. 准备

- Docker 与 Docker Compose
- 一个可访问的 语音服务（默认 `127.0.0.1:8088`）
- 部署方提供的 API Key

### 2. 配置

```bash
cd demos/voice-demo
cp .env.example .env
```

按实际情况修改 `.env`：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RTC_BACKEND` | `127.0.0.1:8088` | 语音服务地址（`host:port`），容器用 host 网络访问 |
| `RTC_HTTP_PORT` | `8098` | 页面 HTTP 端口 |
| `RTC_HTTPS_PORT` | `8443` | 页面 HTTPS 端口（麦克风必需） |

### 3. 启动

```bash
docker compose up -d --build
```

- 页面：<http://localhost:8098/>
- 麦克风可用：<https://localhost:8443/>（自签证书，浏览器需手动信任一次）

### 4. 常用运维命令

```bash
docker compose logs -f              # 查看日志
docker compose restart              # 重启页面容器
docker compose up -d --build        # 修改配置或代码后重建
docker compose down                 # 停止并移除容器
curl -fsS http://127.0.0.1:8098/healthz   # 健康检查，返回 ok
```

## 配置说明

### 部署配置（`.env`）

`.env` 只影响 nginx 与端口，不涉及任何模型配置。修改后执行 `docker compose up -d --build`。

### 页面运行配置（`web/config.js`）

`web/config.js` 在页面加载时注入，用来指定浏览器如何连接 语音服务：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `backendBaseUrl` | 空 | 语音服务地址，如 `wss://voice.example.com` 或 `ws://192.168.1.10:8088`；留空表示走同源 nginx 反代（推荐） |
| `rtcPath` | `/v1/tools/rtc` | 语音接口路径，一般无需修改 |
| `apiKey` | 空 | 预置 API Key；建议留空，由用户在页面「设置」中填写，避免密钥进入仓库 |
| `voiceId` | `vivian` | 默认 TTS 音色，需与 语音服务端支持的音色一致 |

> 使用 Docker 部署时 `config.js` 会被打进镜像，修改后需要重新构建：
> `docker compose up -d --build`。静态托管时直接替换文件即可。

### 模型路径与模型名称怎么配

本 demo **不配置物理模型**，也不向服务端传递模型名称。`/v1/tools/rtc` 是组合虚拟模型，
ASR / LLM / TTS 的模型路径、模型名称与推理服务地址统一在 **语音服务端部署时配置**：

| 配置项 | 配置位置 | 说明 |
| --- | --- | --- |
| 语音服务地址 | `.env` 的 `RTC_BACKEND` 或 `config.js` 的 `backendBaseUrl` | demo 需要改的唯一定位信息 |
| API Key | 页面「设置」或 `config.js` 的 `apiKey` | 建议运行时填写 |
| ASR 模型（路径 / 名称） | 语音服务端 | 指向你的语音识别服务，demo 不感知 |
| LLM 模型（路径 / 名称） | 语音服务端 | 指向你的大模型服务，demo 不感知 |
| TTS 模型 / 音色 | 语音服务端 + 前端 `voiceId` | 前端只选音色，模型由服务端决定 |

这样更换模型只需改服务端配置，页面与镜像无需变更。

## 使用

1. 打开页面，点左下角「设置」，填入部署方提供的 API Key（保存在 `localStorage`，不上传）；
2. 选择场景：
   - 会议记录：点「开始记录」，说话内容实时出现；「示例音频」可不用麦克风直接演示；
   - 实时转翻：选择源/目标语言后点「开始」，也可在底部文本框直接输入一句翻译；
   - 快问快答：输入问题回车，或点「语音提问」；可展开「预置知识 / 提示词」调整问答背景；
3. 录屏演示：按 `H` 收起控制台、按 `C` 进入录屏模式，`Esc` 退出。

## 不使用 Docker

已有 HTTPS 站点或反向代理时，可以直接静态托管 `web/`：

```bash
cd demos/voice-demo/web
python3 -m http.server 8098
```

此时需要在前面自行把 `/v1/tools` 反代到 语音服务；如果页面与 语音服务不同源，请把
`config.js` 的 `backendBaseUrl` 指到可访问的 `ws(s)://` 地址（跨域时服务端需允许对应来源）。

## 文件结构

```text
voice-demo/
├── Dockerfile                 # nginx + 自签证书 + 静态页面
├── docker-compose.yml         # host 网络，环境变量渲染 nginx 配置
├── .env.example               # 部署配置模板（复制为 .env）
├── deploy/nginx.conf.template # 静态页 + /v1/tools 反代（含 WebSocket upgrade）
└── web/
    ├── index.html             # 三个场景的页面骨架
    ├── config.js              # 运行时配置（服务地址 / Key / 音色）
    ├── styles.css             # 深色墨蓝 + 薄荷绿主题
    ├── app.js                 # 麦克风采集、VAD、断句、WebSocket 客户端、场景逻辑
    ├── sample.wav             # 会议记录 / 实时转翻 示例音频
    └── qa-sample.wav          # 快问快答示例语音提问
```

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 页面打不开麦克风 | 浏览器只在 HTTPS 或 localhost 下允许麦克风，改用 `https://<host>:8443/` 并信任自签证书 |
| 连接后立即断开（4401） | API Key 缺失或无效，检查页面「设置」 |
| 连接失败 / 502 | 语音服务未启动或 `RTC_BACKEND` 地址、端口不对；先 `curl` 后端健康接口确认 |
| 页面正常但没有转写 / 回答 | 语音服务可用但模型后端未就绪，查看 语音服务端日志 |
| 修改 `config.js` 不生效 | Docker 部署时文件已打进镜像，执行 `docker compose up -d --build`；浏览器再强制刷新 |
| 端口被占用 | 修改 `.env` 的 `RTC_HTTP_PORT` / `RTC_HTTPS_PORT` 后重建 |

## 说明

- 上行音频：16 kHz / 16-bit / 单声道 PCM，100 ms 一包；静音检测在前端完成。
- 下行音频：24 kHz / 16-bit / 单声道 PCM，按播放速率匀速到达，页面侧做播放队列。
- 「实时转翻」在前端做静音 0.5 s 或最长 4 s 的主动切分，翻译期间缓存后续音频，避免丢字。
- 页面不内置任何密钥；所有连接参数以 `config.js` 与页面同源地址为准。
