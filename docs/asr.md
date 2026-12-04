---
title: ASR 语音识别接口
status: stable
audience: 调用方（端侧客户端 / 主 Agent）
---

# ASR 语音识别

`/v1/tools/asr` 提供语音转文字，有两条互补路径，按场景二选一：

| 路径 | 端点 | 形态 | 适用场景 |
| --- | --- | --- | --- |
| 路径 A（整段转写） | `POST /v1/tools/asr` | 一次提交音频文件 → 一次返回完整文本 | 上传录音、离线转写 |
| 路径 B（实时流式） | `WebSocket /v1/tools/asr` | 边推音频帧 → 边吐草稿 / 定稿文本 | 实时字幕、语音输入、会议转写 |

两条路径共享同一套语言与识别能力，但**格式语义不同**：路径 A 一次性返回定稿文本；路径 B 通过
`text`（可回写的草稿）+ `finish_text`（不可回写的定稿）流式下发。

## 1. 定位与边界

`/asr` 是**无状态**的语音识别服务：不记忆会话上下文，不做对话编排，不发声。需要「听—想—说」
完整链路的场景，请使用组合虚拟模型 `/v1/tools/rtc`。

- **路径 A**：一次 `file` 入，一个完整 `text` 出。无进度、无流式；请求为
  `multipart/form-data`（`file` + 可选 `language` / `prompt`）。
- **路径 B**：音频帧以 16 kHz PCM（或 Opus）持续推入，服务端边识别边下发草稿 `text`，句边界
  稳定后下发定稿 `finish_text`。

路径 B 是本项目的扩展能力；路径 A 与 DeepSeek 风格的 `/asr` 保持一致。

## 2. 认证

| 路径 | 携带方式 |
| --- | --- |
| HTTP | `Authorization: Bearer <key>` |
| WebSocket | `Authorization: Bearer <key>`，或子协议 `Sec-WebSocket-Protocol: bearer.<key>` |

Key 校验失败：HTTP 返回 `401`，WebSocket 以 `4401` 关闭。

## 3. 路径 A —— `POST /v1/tools/asr`

一次性转写整个音频文件。

### 3.1 请求

`Content-Type: multipart/form-data`：

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `file` | file | 是 | — | 音频文件（WAV / 裸 PCM 等） |
| `language` | string | 否 | `auto` | 语言提示，归一化为 ISO 639-1（见 §6） |
| `prompt` | string | 否 | — | 术语表 / 上下文注入，纠正同音字（见 §8） |
| `model` | string | 否 | — | 兼容字段，服务端忽略 |

```bash
curl -X POST "$BASE_URL/v1/tools/asr" \
  -H "Authorization: Bearer $API_KEY" \
  -F "file=@audio.wav" \
  -F "language=zh" \
  -F "prompt=术语表：流式=流式，非流式=非流式"
```

### 3.2 响应

成功返回 `200` 与 JSON：

```json
{"request_id": "asr-...", "text": "你好，欢迎使用。", "duration_ms": 1234, "language": "zh"}
```

| 字段 | 说明 |
| --- | --- |
| `text` | 完整转写文本 |
| `duration_ms` | 音频时长（优先取后端用量，否则从 WAV 头解析） |
| `language` | 后端报告的语言；不关心时可忽略 |

### 3.3 音频输入与大小

- 上传按「带头的 WAV 或裸 PCM」处理；`duration_ms` 从 WAV 头解析，实际识别由后端自动判断格式。
- 大小上限默认 8 MiB，超出返回 `too_large`。

### 3.4 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `invalid_input` | `file` 缺失 / 空文件 |
| 413 | `too_large` | 文件超过大小上限 |
| 401 | `unauthorized` | Key 缺失或无效 |
| 503 | `busy` | 并发超限 |
| 504 | `service_error` | 后端不可达 / 非 200 / 非 JSON 响应 |

错误体统一为：

```json
{"error": {"code": "invalid_input", "message": "..."}, "request_id": "..."}
```

## 4. 路径 B —— `WebSocket /v1/tools/asr`

实时流式转写。连接建立后可连续推音频帧，服务端边识别边下发草稿 / 定稿。

### 4.1 握手（query 参数）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `format` | `pcm` | `pcm` 或 `opus`；其他值 → `finish(invalid_input)` |
| `rate` | `16000` | 上行 PCM 采样率，取值 `8000/16000/22050/24000/32000/44100/48000`；`opus` 时忽略 |
| `language` | `auto` | 语言提示（见 §6） |
| `prompt` | 空 | 术语表 / 上下文注入（见 §8） |

```text
wss://<host>/v1/tools/asr?format=pcm&rate=16000&language=zh
```

### 4.2 客户端 → 服务端

| 事件 | 载荷 | 说明 |
| --- | --- | --- |
| 二进制帧 | 原始音频字节 | PCM `s16le` / Opus，持续推入，无需补静音 |
| `commit` | `{"event":"commit"}` | 冲刷当前缓冲但不结束本轮（扩展事件） |
| `finish_audio` | `{"event":"finish_audio"}` | 结束输入：冲刷剩余音频 → 定稿 → `finish(success)` |

其他文本事件会被忽略并记录日志，不会报错。

### 4.3 服务端 → 客户端

| 事件 | 说明 |
| --- | --- |
| `{"event":"session.created","session_id":"...","request_id":"..."}` | 会话建立 |
| `{"event":"text","text":"..."}` | 草稿，**整段替换**上一包，不是追加 |
| `{"event":"finish_text","text":"...","language":"..."}` | 定稿，**不可回写**，一段话内可多次出现 |
| `{"event":"finish","code":"...","message":"...","request_id":"..."}` | 会话终态（见 §4.5） |

端侧维护两段文本：已定稿 + 当前草稿。收到 `text` 只更新草稿；收到 `finish_text` 把它接到已定稿
之后并清空草稿。服务端在停顿约 2 秒时也会下发 `finish_text`，连接不断，后续语音继续识别。

### 4.4 音频格式与处理

- `format=pcm`：`s16le` 单声道，采样率由 `rate` 指定；服务端统一重采样到 16 kHz 后识别。
- `format=opus`：Opus 帧，解码后按同一路径重采样到 16 kHz。
- 重采样使用多相滤波（降采样前先低通），避免高频折叠进带内造成混叠；16 kHz 输入原样透传。

### 4.5 finish 码

| code | 触发 |
| --- | --- |
| `success` | `finish_audio` 正常冲刷并定稿结束 |
| `invalid_input` | `format` / `rate` 非法、文本事件非 JSON |
| `input_timeout` | 连接建立后空闲超时（默认 60 s）无音频 |
| `service_error` | 后端不可达 / 会话超总时长 / 未捕获异常 |
| `busy` | 连接建立时并发超限 |

## 5. 超时与限流

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 空闲超时 | 60 s | 无任何消息即关闭（`input_timeout`） |
| 单连接最长 | 1800 s | 超过后 `service_error` |
| 保活间隔 | 25 s | 服务端 ping |
| 全局并发 | 50 | 超出返回 `busy` |
| 上传大小 | 8 MiB | 仅路径 A |

## 6. 语言归一化

服务端把语言归一化为 ISO 639-1 两字母码，`auto` / 空值交给后端自动检测：

`chinese` / `mandarin` / `zh-cn` / `zh-hans` / `cn` → `zh`；`english` / `en-us` / `en-gb` → `en`；
`japanese` / `jp` → `ja`；`korean` / `kr` → `ko`；`french` → `fr`、`german` → `de`、
`italian` → `it`、`portuguese` → `pt`、`russian` → `ru`、`spanish` → `es`；未知值按 `auto` 处理。

## 7. 文本清洗

实时流在返回给客户端前会剥离后端的过程标记（语言头、对话模板特殊 token 等），并缓存未完成
前缀，避免把被截断的半个标记泄露给客户端。客户端拿到的 `text` / `finish_text` 可直接展示。

## 8. prompt 上下文注入（热词偏置 / 同音字纠正）

`prompt` 会作为识别上下文注入后端，用于术语表、人名、专有名词纠错，例如：

```text
术语表：离线转写=离线转写，实时字幕=实时字幕，WebSocket=WebSocket
```

注入前会做净化处理，剥离对话模板风格的标记，防止额外轮次或前缀定界符被注入。实测注入术语表后
同音词可被纠正。路径 A 与路径 B 的 `prompt` 语义一致。

## 9. 客户端接入建议

- 上行 PCM 建议每 100 ms 一包（16 kHz 对应 1600 样本），避免更大的发送缓冲带来额外延迟。
- 纯转写场景可在检测到约 0.8 s 静音时主动发 `commit` / `finish_audio` 提前定稿，比等服务端
  约 2 s 的自动切句更快。
- `text` 只更新草稿节点，`finish_text` 再追加正式行，避免整页重绘。
- 只关闭 WebSocket 而不发 `finish_audio`，尾包不会被冲刷。

## 10. 最小示例

### 10.1 Python（实时流式）

```python
import asyncio, json, wave
import websockets

URL = "wss://<host>/v1/tools/asr?format=pcm&rate=16000&language=zh"
KEY = "<KEY>"

async def main(path: str):
    with wave.open(path, "rb") as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1
        pcm = w.readframes(w.getnframes())

    async with websockets.connect(
        URL, subprotocols=[f"bearer.{KEY}"], max_size=None
    ) as ws:
        for i in range(0, len(pcm), 3200):          # 100 ms 一包
            await ws.send(pcm[i:i + 3200])
            await asyncio.sleep(0.1)
        await ws.send(json.dumps({"event": "finish_audio"}))

        while True:
            msg = await ws.recv()
            if isinstance(msg, bytes):
                continue
            ev = json.loads(msg)
            if ev.get("event") == "finish_text":
                print(ev["text"])
            if ev.get("event") == "finish":
                print("---", ev.get("code"))
                break

asyncio.run(main("sample.wav"))
```

### 10.2 浏览器

```js
const ws = new WebSocket(
  `wss://${location.host}/v1/tools/asr?format=pcm&rate=16000`,
  [`bearer.${apiKey}`]
);
ws.binaryType = "arraybuffer";
ws.onmessage = (ev) => {
  if (typeof ev.data !== "string") return;
  const msg = JSON.parse(ev.data);
  if (msg.event === "text") renderDraft(msg.text);
  if (msg.event === "finish_text") appendFinal(msg.text);
};
```

> 浏览器只在 **HTTPS 或 localhost** 下允许使用麦克风。
