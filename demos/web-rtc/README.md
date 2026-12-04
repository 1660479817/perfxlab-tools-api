# Web RTC 语音演示

一个零依赖的浏览器演示页面，用一条 WebSocket 串起 `ASR → LLM → TTS`，覆盖三个场景：

| 场景 | 说明 | 关键配置 |
| --- | --- | --- |
| 会议记录 | 实时转写，按句定稿、按分钟聚合，可导出 Markdown | `input=audio` + `output=text` + `bypass_llm=true`（纯 ASR） |
| 实时转翻 | 边说边转写，按句翻译成目标语言，单栏双语字幕 | `input=both` + `output=text`，提示词由源/目标语言生成 |
| 快问快答 | 语音/文字提问，可带预置知识提示词与语音播报 | `input=text` + `output=text`，`history=true` |

> 页面调用的是组合虚拟模型 `/v1/tools/rtc`（ASR→LLM→TTS 级联，详见仓库后续发布的 RTC 接口文档）。
> 单独使用 ASR / TTS 的接入方式见 [docs/asr.md](../../docs/asr.md) 与 [docs/tts.md](../../docs/tts.md)。

## 运行

页面必须通过 HTTP(S) 访问，浏览器才允许使用麦克风；同时需要把 `/v1/tools` 反代到后端，
浏览器不直接连后端端口。

### Docker Compose（推荐）

```bash
cd demos/web-rtc
docker compose up -d --build
```

- 页面：<http://localhost:8098/>
- 麦克风可用：<https://localhost:8443/>（自签证书，浏览器需手动信任一次）

容器使用 `host` 网络，nginx 把 `/v1/tools` 反代到后端回环地址。默认后端为
`127.0.0.1:8088`，如不一致请修改 [deploy/nginx.conf](deploy/nginx.conf) 的 `upstream`。

### 本地静态服务器

只想看页面、已有可用的后端反代时：

```bash
cd demos/web-rtc/web
python3 -m http.server 8098
```

此时页面里的 WebSocket 会打到 `ws://localhost:8098/v1/tools/rtc`，需要在前面自行挂反代。

## 使用

1. 打开页面，点左下角「设置」，填入部署方提供的 API Key（保存在 `localStorage`，不上传）；
2. 选择场景：
   - 会议记录：点「开始记录」，说话内容实时出现；「示例音频」可不用麦克风直接演示；
   - 实时转翻：选择源/目标语言后点「开始」，也可在底部文本框直接输入一句翻译；
   - 快问快答：输入问题回车，或点「语音提问」；可展开「预置知识 / 提示词」调整问答背景；
3. 录屏演示：按 `H` 收起控制台、按 `C` 进入录屏模式，`Esc` 退出。

## 文件结构

```text
web-rtc/
├── Dockerfile            # nginx + 自签证书 + 静态页面
├── docker-compose.yml    # host 网络，便于反代回环地址上的后端
├── deploy/nginx.conf     # 静态页 + /v1/tools 反代（含 WebSocket upgrade）
└── web/
    ├── index.html        # 三个场景的页面骨架
    ├── styles.css        # 深色墨蓝 + 薄荷绿主题
    ├── app.js            # 麦克风采集、VAD、断句、WebSocket 客户端、场景逻辑
    ├── sample.wav        # 会议记录 / 实时转翻 示例音频
    └── qa-sample.wav     # 快问快答示例语音提问
```

## 说明

- 上行音频：16 kHz / 16-bit / 单声道 PCM，100 ms 一包；静音检测在前端完成。
- 下行音频：24 kHz / 16-bit / 单声道 PCM，按播放速率匀速到达，页面侧做播放队列。
- 「实时转翻」在前端做静音 0.5 s 或最长 4 s 的主动切分，翻译期间缓存后续音频，避免丢字。
- 页面不内置任何密钥；所有连接参数以页面同源地址为准。
