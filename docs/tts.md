---
title: TTS 语音合成接口
status: stable
audience: 调用方（端侧客户端 / 主 Agent）
---

# TTS 语音合成

`/v1/tools/tts` 提供文本转语音，有两条互补路径：

| 路径 | 端点 | 形态 | 适用场景 |
| --- | --- | --- | --- |
| 路径 A（整段合成） | `POST /v1/tools/tts` | 一次提交文本 → 一次返回完整 WAV | 离线批注、一次性朗读、下载音频 |
| 路径 B（实时流式） | `WebSocket /v1/tools/tts` | 增量喂文本 → 按句流式吐音频帧 | 对话播报、长文本边生成边播放 |

两条路径共享同一套音色、语速、语言与计费口径，但**格式语义不同**：路径 A 固定输出 WAV 快照；
路径 B 协商 `pcm` / `opus` 并按句流式下发。

## 1. 定位与边界

`/tts` 是**无状态**的语音合成服务：不记忆会话上下文，不做识别，不做对话编排。上一句与下一句之间
没有隐式韵律延续，跨句音色一致性由服务端的音色锚定机制保证（见 §7.3）。

- **路径 A**：一次 `text` 入，一整个 `wav` 出。无进度、无流式，拒绝 `format != wav`。
- **路径 B**：文本按句 / 段落切分，每段独立合成，音频按播放速率 1:1 匀速下发，段与段之间做
  交叉淡化拼接，减少「一段一断」的听感。

## 2. 认证

| 路径 | 携带方式 |
| --- | --- |
| HTTP | `Authorization: Bearer <key>` |
| WebSocket | `Authorization: Bearer <key>`，或子协议 `Sec-WebSocket-Protocol: tts, bearer.<key>` |

Key 校验失败：HTTP 返回 `401`，WebSocket 以 `4401` 关闭。

## 3. 音色列表

`GET /v1/tools/tts/voices` 返回可用音色（无需请求体）：

```json
{"voices": [{"voice_id": "vivian", "description": "Bright young female", "language": "zh"}]}
```

| voice_id | 说明 | 语言 |
| --- | --- | --- |
| `vivian` | 明亮年轻女声（默认） | zh |
| `serena` | 温柔柔和年轻女声 | zh |
| `uncle_fu` | 深沉成熟男声 | zh |
| `dylan` | 清晰北京男声 | zh-beijing |
| `eric` | 活泼成都男声 | zh-sichuan |
| `ryan` | 活力男声 | en |
| `aiden` | 美式男声 | en |
| `ono_anna` | 轻快日语女声 | ja |
| `sohee` | 表现力韩语女声 | ko |
| `stella` | `vivian` 的别名 | zh |
| `tide` | `uncle_fu` 的别名 | zh |

`voice_id` 缺省时使用 `vivian`；无法识别的字符串返回 `invalid_input`（HTTP 400 /
`finish(invalid_input)`）。

## 4. 路径 A —— `POST /v1/tools/tts`

一次性合成整段文本，返回完整 WAV。

### 4.1 请求

`Content-Type: application/json`：

| 字段 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `text` | string | 是 | — | 要合成的文本（也接受 `input` 作为别名） |
| `format` | string | 否 | `wav` | **仅支持 `wav`**；其他值 → `invalid_input` |
| `filter_markdown` | bool | 否 | `true` | 剥离 Markdown（代码块 / 加粗 / 链接 / 标题）再朗读 |
| `language` | string | 否 | `auto` | 见 §6.1 |
| `speed` | number | 否 | `1.0` | 语速，范围 `[0.25, 4.0]` |
| `voice_id` | string | 否 | `vivian` | 见 §3 |
| `instructions` | string | 否 | — | 语气 / 风格指令，透传后端 |

```json
{"text": "你好，欢迎使用语音服务。", "voice_id": "vivian", "speed": 1.0}
```

### 4.2 响应

- 成功：`200`，`Content-Type: audio/wav`，body 为完整 WAV（24 kHz / 16-bit / 单声道）。
- 响应头 `X-Request-Id`：本次请求 ID，用于对账排查。

### 4.3 错误

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `invalid_input` | body 非 JSON、`text` 缺失 / 非字符串、无有效文本、`format != wav`、`speed` 非法、`voice_id` 未知、文本超长 |
| 401 | `unauthorized` | Key 缺失或无效 |
| 503 | `busy` | 并发超限 |
| 504 | `service_error` | 后端不可达 / 返回空音频 / 超时 |

错误体统一为：

```json
{"error": {"code": "invalid_input", "message": "..."}, "request_id": "..."}
```

## 5. 路径 B —— `WebSocket /v1/tools/tts`

对话式流式合成。连接建立后可多次 `text` 增量喂入，服务端按句 / 段落切分后逐段合成、逐帧下发。

### 5.1 握手（query 参数）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `format` | `pcm` | `pcm` 或 `opus`；其他值 → 关闭连接 |
| `voice_id` | `vivian` | 见 §3 |
| `filter_markdown` | `true` | 同 §4.1 |
| `language` | `auto` | 见 §6.1 |
| `speed` | `1.0` | 范围 `[0.25, 4.0]` |

```text
wss://<host>/v1/tools/tts?format=pcm&voice_id=vivian
```

### 5.2 客户端 → 服务端

| 事件 | 载荷 | 说明 |
| --- | --- | --- |
| `text` | `{"event":"text","text":"..."}` | 追加一段文本，可多次发送 |
| `finish_text` | `{"event":"finish_text"}` | 结束输入，冲刷剩余缓冲并合成 |
| `cancel` | `{"event":"cancel"}` | 扩展事件：中断在途合成、清空缓冲，服务端回 `finish(code=success, message=cancelled)` |

`text` 只读 `payload.text`；空串或纯标点 / 纯空白片段会被丢弃（不计费、不触发合成）。

`finish_text` 只表示这轮最后一个文字包，不是「等它才开始出声」：服务端收到完整句就开始下发音频。

### 5.3 服务端 → 客户端

| 类型 | 说明 |
| --- | --- |
| 二进制帧 | 音频数据（格式见 §5.4） |
| `{"event":"finish","code":"...","message":"...","request_id":"..."}` | 会话终态（见 §5.5） |

### 5.4 音频帧格式

- `format=pcm`：**24 kHz / s16le / 单声道**，按 2880 字节（约 60 ms）一片下发。
- 下行按播放时钟 **1:1 匀速**：每秒约 48000 字节，端侧小缓冲不会被灌爆；合成快于播放时按片补发，
  落后过多时豁免追帧，避免突发。
- 段间拼接：每段开头约 80–90 ms 静音会被裁剪，段尾保留 40 ms 与下一段头做线性交叉淡化，
  消除「一段一断」。

### 5.5 finish 码

| code | 触发 |
| --- | --- |
| `success` | 正常结束（含 `cancel` 之后） |
| `invalid_input` | 事件非 JSON、无有效文本、`speed` 非法、`voice_id` 未知、文本超长 |
| `input_timeout` | 连接建立后空闲超时（默认 60 s）内无文本 |
| `service_error` | 后端不可达 / 合成失败 / 单段冲刷超时 / 会话超总时长 |
| `busy` | 连接建立时并发超限 |
| `rate_limited` | 限流 |

`service_error` / `rate_limited` / `busy` 会附带 `retry_after_ms`（默认 600），供调用方退避重试。

### 5.6 句子切分与合成启动时机

- **第一句立即合成**：收到第一个完整句子边界（`。！？!?．.` 或换行）即启动首段合成，逗号
  （`，,、`）不是边界，不会单独拆段。
- **后续按段落批量**：首段之后累计满 3 个句尾或 80 字才冲刷一段，减少韵律重置次数；末尾不完整
  的小句始终留在缓冲，不半句送合成。
- **空闲冲刷**：客户端停顿约 0.8 s 时仍只冲刷完整句，未完成小句继续缓冲。
- 每个分段独立合成一次，段与段之间靠 §5.4 的裁剪 + 交叉淡化拼接。

### 5.7 超时与限流

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 空闲超时 | 60 s | 无任何消息即关闭（`input_timeout`） |
| 单连接最长 | 1800 s | 超过后 `service_error` |
| 保活间隔 | 25 s | 服务端 ping |
| 全局并发 | 50 | 超出返回 `busy` |
| 单连接计费字符 | 10000 | 累计上限，超出 `invalid_input` |
| 单段冲刷超时 | 45 s | 随文本长度放大 |

## 6. 语言与计费

### 6.1 language 取值

`auto`（默认自动检测）、`zh`、`en`、`ja`、`ko`、`fr`、`de`、`it`、`pt`、`ru`、`es`、
`zh-beijing`（北京话）、`zh-sichuan`（四川话），以及对应英文名（`Chinese`、`English` 等）。

### 6.2 计费口径

按 DeepSeek 风格计费：**CJK 字符计 2，其余字符计 1**。CJK 覆盖基本区、扩展 A、兼容表意、
扩展 B–F（码点 `0x3400–0x4DBF`、`0x4E00–0x9FFF`、`0xF900–0xFAFF`、`0x20000–0x2FA1F`）。
累计超过单连接上限（默认 10000）返回 `invalid_input`。

## 7. 实现说明

### 7.1 音色与合成单元

`voice_id` 对应一套预置音色，服务端按「一次合成」为单位组织音频；多段合成时通过固定的音色锚点
保持跨段一致，而不是每段独立采样。

### 7.2 生成长度约束

服务端按文本长度限制单段生成的音频帧数，避免个别文本触发异常长静音；同时以墙钟超时作为兜底，
超时后按 `service_error` 结束。

### 7.3 跨段一致性

- 路径 B 第一段使用 `voice_id` 对应音色起头，后续段锚定第一段输出的固定长度音频作为参考，
  不做滚动链，避免逐段漂移。
- 第一段合成失败或产出空音频时不固化锚点，后续段回退到 `voice_id` 默认音色。

## 8. 已知约束

- 音色存在轻微偏差：预置音色的复现与原始录音会有少量差异，换来的是跨段一致与单模型服务。
- `voice_id` 语义是「选择一套预置音色」，不是任意说话人克隆；别名（`stella` / `tide`）映射不变。
- 长文本建议拆成段落分批发送（路径 B），既降低首音延迟，也避免单段触发冲刷超时。

## 9. 最小示例

### 9.1 整段合成（curl）

```bash
curl -fsS "$BASE_URL/v1/tools/tts" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"text":"你好，欢迎使用语音服务。","voice_id":"vivian"}' \
  --output speech.wav
```

### 9.2 Python（实时流式）

```python
import asyncio, json
import websockets

URL = "wss://<host>/v1/tools/tts?format=pcm&voice_id=vivian"
KEY = "<KEY>"

async def main():
    pcm = bytearray()
    async with websockets.connect(
        URL, subprotocols=[f"tts", f"bearer.{KEY}"], max_size=None
    ) as ws:
        await ws.send(json.dumps({"event": "text", "text": "你好，欢迎使用语音服务。"}))
        await ws.send(json.dumps({"event": "finish_text"}))
        while True:
            msg = await ws.recv()
            if isinstance(msg, bytes):
                pcm.extend(msg)          # 24 kHz / s16le / 单声道
                continue
            ev = json.loads(msg)
            if ev.get("event") == "finish":
                print("---", ev.get("code"), len(pcm))
                break

    # 直接存成裸 PCM；如需 WAV，自行加 24 kHz / 16-bit / 单声道头
    open("speech.pcm", "wb").write(pcm)

asyncio.run(main())
```

### 9.3 浏览器

```js
const ws = new WebSocket(
  `wss://${location.host}/v1/tools/tts?format=pcm&voice_id=vivian`,
  ["tts", `bearer.${apiKey}`]
);
ws.binaryType = "arraybuffer";
ws.onmessage = (ev) => {
  if (typeof ev.data === "string") {
    console.log(JSON.parse(ev.data));
  } else {
    playPcm24k(ev.data);             // 交给播放队列
  }
};
ws.onopen = () => {
  ws.send(JSON.stringify({ event: "text", text: "你好，欢迎使用语音服务。" }));
  ws.send(JSON.stringify({ event: "finish_text" }));
};
```
