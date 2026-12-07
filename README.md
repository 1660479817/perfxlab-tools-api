# PerfXLab Tools API

面向端侧与非对话场景的多能力工具接口集合。ASR / RTC 等工具接口路径与 DeepSeek `/v1/tools`
对齐；TTS 采用模型原生的 `/v1/audio` 路径。客户端只需替换 `base_url` 即可调用。

接口按「一种能力一个文档」组织，文档描述的是**对外契约**（路径、字段、事件、错误码、时延行为），
不包含具体部署信息。

## 接口一览

| 能力 | 方法 | 路径 | 状态 | 文档 |
| --- | --- | --- | --- | --- |
| 语音识别（整段） | `POST` | `/v1/tools/asr` | 已发布 | [docs/asr.md](docs/asr.md) |
| 语音识别（实时流式） | `WebSocket` | `/v1/tools/asr` | 已发布 | [docs/asr.md](docs/asr.md) |
| 语音合成（非流式 / 流式 / SSE） | `POST` | `/v1/audio/speech` | 已发布 | [docs/tts.md](docs/tts.md) |
| 语音合成（批量） | `POST` | `/v1/audio/speech/batch` | 已发布 | [docs/tts.md](docs/tts.md) |
| 音色列表 / 上传 / 删除 | `GET` `POST` `DELETE` | `/v1/audio/voices` | 已发布 | [docs/tts.md](docs/tts.md) |
| 实时语音对话（ASR→LLM→TTS） | `WebSocket` | `/v1/tools/rtc` | 实现中 | 文档整理中 |
| 文字识别 | `POST` | `/v1/tools/ocr` | 规划中 | — |
| 网页搜索 | `POST` | `/v1/tools/search` | 规划中 | — |
| 网页抓取 | `POST` | `/v1/tools/fetch` | 规划中 | — |
| 定位与天气 | `POST` | `/v1/tools/geo` | 规划中 | — |
| 企业查询 | `POST` | `/v1/tools/companyinfo` | 规划中 | — |
| 图片生成 | `POST` | `/v1/tools/genImage` | 规划中 | — |

各接口共享同一套错误体格式；鉴权方式见下节。

## 认证

ASR、RTC 等工具接口要求 API Key，HTTP 与 WebSocket 的携带方式一致：

| 场景 | 方式 |
| --- | --- |
| HTTP | `Authorization: Bearer <KEY>` |
| WebSocket（非浏览器） | `Authorization: Bearer <KEY>` |
| WebSocket（浏览器） | 子协议 `bearer.<KEY>`（浏览器无法设置请求头） |

鉴权失败：HTTP 返回 `401`，WebSocket 以 `4401` 关闭。

TTS（CustomVoice）是模型服务原生接口，默认无鉴权；对外暴露时必须由部署方在反向代理层
增加鉴权与限流，或仅在内网使用。

## 快速开始

以下示例把 `$BASE_URL` 换成部署方提供的基础地址（HTTPS 对应 WSS）。

```bash
# 整段合成：返回完整 WAV
curl -fsS "$BASE_URL/v1/audio/speech" \
  -H "Content-Type: application/json" \
  -d '{"voice":"vivian","input":"你好，欢迎使用 PerfXLab Tools API。"}' \
  --output speech.wav

# 整段识别：上传音频文件，返回文本
curl -fsS "$BASE_URL/v1/tools/asr" \
  -H "Authorization: Bearer $API_KEY" \
  -F "file=@speech.wav" \
  -F "language=zh"

# 音色列表
curl -fsS "$BASE_URL/v1/audio/voices"
```

ASR 实时流式（WebSocket）示例见 [docs/asr.md](docs/asr.md)；TTS 的流式与 SSE 示例见
[docs/tts.md](docs/tts.md)。

## 目录结构

```text
.
├── README.md
├── LICENSE
├── docs/
│   ├── asr.md          # 语音识别：整段 + 实时流式
│   └── tts.md          # 语音合成：CustomVoice（非流式 / 流式 / SSE / 批量 / 音色）
└── demos/
    └── voice-demo/     # 浏览器实时语音演示（会议记录 / 实时转翻 / 快问快答）
```

## 演示

[demos/voice-demo](demos/voice-demo) 是一套零依赖的浏览器演示页面，覆盖三个场景：

- **会议记录**：实时转写，按句定稿、按分钟聚合；
- **实时转翻**：边说边转写，按句翻译成目标语言，显示双语字幕；
- **快问快答**：语音/文字提问，带知识库提示词与语音播报。

页面通过同源 nginx 反代到后端 `/v1/tools`，不直接暴露后端端口。运行方式见
[demos/voice-demo/README.md](demos/voice-demo/README.md)。

## 兼容性

- 已发布的路径、字段名、事件名、状态码保持稳定；新增能力以扩展字段/扩展事件的方式引入。
- 未知字段按接口约定处理（多数接口忽略，流式会话中可能回 `unsupported`），客户端不应依赖
  服务端对未知字段的宽容度。
- 音频格式固定：TTS 下行 `24 kHz / 16-bit / 单声道 PCM`，ASR 上行默认 `16 kHz / 16-bit / 单声道 PCM`，
  两者不要混用。

## 贡献

- 文档改动请与实现同步，新增接口请同时补充 `README` 的接口一览与 `docs/` 下的独立文档；
- 提交信息使用中文，动词开头，说明「改了什么、影响哪个接口」；
- 不要提交任何密钥、内网地址、部署拓扑或私有配置。

## 许可证

[Apache License 2.0](LICENSE)
