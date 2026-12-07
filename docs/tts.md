---
title: TTS 语音合成接口（CustomVoice）
status: stable
audience: 调用方（端侧客户端 / 主 Agent）
---

# TTS 语音合成（CustomVoice）

`/v1/audio/speech` 基于 `Qwen3-TTS-12Hz-1.7B-CustomVoice` 提供预置音色的文本转语音，
支持非流式、HTTP 流式与 SSE 三种返回方式，另有批量合成与音色管理接口。

> 本接口是模型服务原生接口，默认**无鉴权**。对外部署时应经带鉴权的反向代理暴露，
> 或仅在内网使用。需要「ASR → LLM → TTS」完整语音链路时，请使用组合虚拟模型
> `/v1/tools/rtc`。

## 1. 基本约定

| 项 | 说明 |
| --- | --- |
| 请求体 | `application/json`（上传音色为 `multipart/form-data`） |
| 下行音频 | 默认 24 kHz、单声道、16 bit（`s16le`） |
| 最大上下文 | `max_model_len = 4096`（含提示与音频 token） |
| 音色 | 9 个预置说话人，见 §2 |
| 情感 / 风格 | `instructions` 自然语言指令，上限 500 字符 |
| 流式 | 支持原始音频分块（`pcm` / `wav`）与 SSE 事件两种 |
| 语速 | 非流式 0.25–4.0；**流式必须为 1.0** |
| 模型名 | 请求里 `model` 可省略；填写时用 `Qwen3-TTS-12Hz-1.7B-CustomVoice` |

## 2. 预置音色

`GET /v1/audio/voices` 返回：

```json
{"voices":["aiden","dylan","eric","ono_anna","ryan","serena","sohee","uncle_fu","vivian"],"uploaded_voices":[]}
```

| key | 音色描述 | 语言 |
| --- | --- | --- |
| `vivian` | 明亮、微沙哑的年轻女声 | 中文 |
| `serena` | 温暖、温柔的年轻女声 | 中文 |
| `uncle_fu` | 低沉醇厚的中年男声 | 中文 |
| `dylan` | 清亮自然的年轻男声 | 北京话 |
| `eric` | 略带沙哑、活泼的男声 | 四川话 |
| `ryan` | 节奏感强的男声 | 英文 |
| `aiden` | 阳光美式男声 | 英文 |
| `ono_anna` | 轻快俏皮的日本女声 | 日语 |
| `sohee` | 温柔、富情感的韩国女声 | 韩语 |

音色与语言匹配时效果最好；跨语言也能合成，但口音会受音色原生语言影响。

## 3. 端点清单

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/v1/models` | 模型列表 |
| POST | `/v1/audio/speech` | 单条语音合成（非流式 / 流式 / SSE） |
| POST | `/v1/audio/speech/batch` | 批量合成（一次多句） |
| GET | `/v1/audio/voices` | 音色列表 |
| POST | `/v1/audio/voices` | 上传自定义音色（multipart） |
| DELETE | `/v1/audio/voices/{name}` | 删除已上传音色 |

## 4. POST /v1/audio/speech

### 4.1 请求参数

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `input` | string | 必填 | 要朗读的文本 |
| `model` | string | 可省 | 建议 `Qwen3-TTS-12Hz-1.7B-CustomVoice` |
| `voice` | string | `vivian` | 预置音色 key（见 §2） |
| `instructions` | string | 无 | 情感 / 风格指令，如「用特别开心的语气说」；≤ 500 字符 |
| `task_type` | enum | `CustomVoice` | `CustomVoice` / `VoiceDesign` / `Base`；本服务使用 `CustomVoice` |
| `language` | string | `Auto` | 如 `Chinese` / `English` / `Auto` |
| `response_format` | enum | `wav` | `wav` / `pcm` / `flac` / `mp3` / `opus` |
| `speed` | number | `1.0` | 0.25–4.0；**流式时必须为 1.0 或省略** |
| `stream` | bool | `false` | 是否流式返回 |
| `stream_format` | enum | 见说明 | `sse`（默认，`stream=true` 时）或 `audio`（原始 pcm/wav 字节流） |
| `seed` | int | 无 | 随机种子 |
| `max_new_tokens` | int | 无 | 生成 token 上限 |
| `initial_codec_chunk_frames` | int | 无 | 首包 codec 帧数（降低首包延迟） |
| `non_streaming_mode` | bool | 模型默认 | CustomVoice 默认 `true`；改为 `false` 可走流式 prompt 构造 |
| `word_timestamps` | bool | `false` | 是否返回词级时间戳（需强制对齐，开销更大） |
| `extra_params` | object | 无 | 透传参数 |

> 参考音频克隆（`ref_audio` / `ref_text` / `x_vector_only_mode` 等）仅 `task_type=Base`
> 支持；本 CustomVoice 服务不接受这些字段。本接口也不支持 `ambient_sound`、
> `duration_seconds` 等环境音生成参数。

### 4.2 非流式响应

- `response_format=wav` → `Content-Type: audio/wav`，返回完整 WAV（44 字节头 + 24 kHz s16le）
- `response_format=pcm` → `Content-Type: audio/pcm`，裸 `s16le` 字节
- 失败返回 JSON：`{"error":{"message":"...","type":"BadRequestError","param":null,"code":400}}`

### 4.3 流式响应（`stream=true` + `stream_format=audio`）

- `Content-Type` 为 `audio/pcm`（或 `audio/wav`，WAV 头里长度为占位值 `0xFFFFFFFF`）
- `Transfer-Encoding: chunked`，按生成进度下发；客户端应按奇数字节边界容错拼接
- `speed` 必须为 1.0；`response_format` 只能是 `pcm` 或 `wav`

### 4.4 SSE 响应（`stream=true` 且不指定 `stream_format`）

```text
event: speech.audio.delta
data: {"type":"speech.audio.delta","audio":"<base64>","response_format":"wav"}

event: speech.audio.done
data: {"type":"speech.audio.done","usage":{"input_tokens":3,"output_tokens":13,"total_tokens":16,"input_token_details":{"text_tokens":3,"audio_tokens":0}}}
```

`speech.audio.delta` 中的 `audio` 是 base64 音频分片，`response_format` 指明分片格式。

## 5. 调用示例

以下示例把 `$BASE_URL` 换成部署方提供的基础地址。

### 5.1 基本合成（WAV）

```bash
curl -s -o out.wav -X POST "$BASE_URL/v1/audio/speech" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "Qwen3-TTS-12Hz-1.7B-CustomVoice",
    "voice": "vivian",
    "input": "今天下午三点，我们在大会议室开产品评审会。"
  }'
```

### 5.2 指定情感

```bash
curl -s -o happy.wav -X POST "$BASE_URL/v1/audio/speech" \
  -H 'Content-Type: application/json' \
  -d '{
    "voice": "vivian",
    "instructions": "用特别开心的语气说",
    "input": "太好了，我们成功啦！"
  }'
```

### 5.3 流式 PCM（边合成边播）

```bash
curl -sN -o out.pcm -w 'ttfb=%{time_starttransfer}s total=%{time_total}s\n' \
  -X POST "$BASE_URL/v1/audio/speech" \
  -H 'Content-Type: application/json' \
  -d '{
    "voice": "serena",
    "input": "这是一段用于验证流式播放的测试文字。",
    "stream": true,
    "stream_format": "audio",
    "response_format": "pcm"
  }'
```

前端拿到 PCM 后按 24 kHz s16le 转 Float32，用 Web Audio 排队播放即可。

### 5.4 SSE

```bash
curl -sN -X POST "$BASE_URL/v1/audio/speech" \
  -H 'Content-Type: application/json' \
  -d '{"voice":"vivian","input":"测试 SSE 事件。","stream":true}'
```

### 5.5 英文音色

```bash
curl -s -o en.wav -X POST "$BASE_URL/v1/audio/speech" \
  -H 'Content-Type: application/json' \
  -d '{"voice":"ryan","input":"Good morning everyone, welcome to the product launch!"}'
```

### 5.6 Python（requests）

```python
import requests

r = requests.post(
    "$BASE_URL/v1/audio/speech",
    json={"voice": "vivian", "input": "你好，这是接口测试。", "instructions": "用温柔亲切的语气说"},
    timeout=120,
)
r.raise_for_status()
open("out.wav", "wb").write(r.content)
```

### 5.7 流式 Python

```python
import requests

with requests.post(
    "$BASE_URL/v1/audio/speech",
    json={
        "voice": "vivian",
        "input": "边合成边播放测试。" * 10,
        "stream": True,
        "stream_format": "audio",
        "response_format": "pcm",
    },
    stream=True,
    timeout=300,
) as r:
    r.raise_for_status()
    for chunk in r.iter_content(8192):
        if chunk:
            pass  # 24 kHz s16le，交给播放队列
```

## 6. POST /v1/audio/speech/batch

一次请求合成多句，逐条覆盖可选参数。

### 请求

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `model` | string | 可省 |
| `items` | array | 必填，≥1 项；每项结构同 `speech` 参数（`input` 必填，可覆盖 `voice` / `instructions` / `response_format` / `speed` / `task_type` / `language` / `max_new_tokens` / `initial_codec_chunk_frames` / `non_streaming_mode`） |
| `voice` / `instructions` / `response_format` / `speed` / `task_type` / `language` | 同 speech | 作为各项默认值 |

```bash
curl -s -X POST "$BASE_URL/v1/audio/speech/batch" \
  -H 'Content-Type: application/json' \
  -d '{
    "voice": "vivian",
    "items": [
      {"input": "第一句。"},
      {"input": "第二句。", "voice": "serena"}
    ]
  }'
```

### 响应

```json
{
  "id": "speech-batch-xxxxxxxx",
  "results": [
    {"index": 0, "status": "success", "audio_data": "<base64>"},
    {"index": 1, "status": "success", "audio_data": "<base64>"}
  ]
}
```

`audio_data` 按各项 `response_format` 编码（默认 WAV 的 base64）。批量接口为**非流式**。

## 7. 音色管理接口

### GET /v1/audio/voices

返回预置音色与已上传音色：

```json
{"voices":["aiden","dylan","eric","ono_anna","ryan","serena","sohee","uncle_fu","vivian"],"uploaded_voices":[]}
```

### POST /v1/audio/voices（multipart）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `name` | string | 音色名（必填） |
| `audio_sample` | file | 参考音频文件 |
| `ref_text` | string | 参考音频文本（可选） |
| `speaker_embedding` | string | 说话人向量（可选，替代音频） |
| `speaker_description` | string | 音色描述（可选） |
| `consent` | string | 授权声明（必填） |

```bash
curl -s -X POST "$BASE_URL/v1/audio/voices" \
  -F 'name=myvoice' -F 'consent=authorized' \
  -F 'audio_sample=@ref.wav'
```

> 本接口为 CustomVoice 服务，预置音色固定为 9 个；上传音色主要用于 `task_type=Base`
> 的克隆场景。

### DELETE /v1/audio/voices/{name}

删除已上传音色及其缓存。

## 8. 错误与限制

### 8.1 常见错误

| HTTP | 报错样例 | 原因 |
| --- | --- | --- |
| 400 | `Instructions too long (max 500 characters)` | `instructions` 超 500 字符 |
| 400 | `Speed adjustment is not supported when streaming. Set speed=1.0 or omit it.` | 流式时改了语速 |
| 400 | `This model does not support CustomVoice task (no speakers configured)` | 请求打到了 Base 任务服务 |
| 400 | `Base task requires non-empty 'ref_text' ... unless 'x_vector_only_mode' is enabled` | Base 任务缺参考文本 |
| 400 | `ref_audio must be a URL (http/https), base64 data URL (data:...), or file URI (file://...)` | 参考音频格式不对 |
| 400 | `Invalid or unsupported audio file` | 参考音频不可解码 |
| 404 | `Not Found` | 路径错误 |
| 500 | `service_error` 类信息 | 引擎 / 显存异常，查服务日志 |

错误体统一为：

```json
{"error":{"message":"...","type":"BadRequestError","param":null,"code":400}}
```

### 8.2 资源与限制

| 项 | 值 |
| --- | --- |
| max_model_len | 4096 |
| instructions 上限 | 500 字符 |
| 流式语速 | 固定 1.0 |
| 下行采样率 | 24 kHz 单声道 s16le |
| 并发 | 受部署规格限制，实际并发请以部署方说明为准 |

## 9. 与 Base 任务的差异

| 项 | CustomVoice（本文） | Base |
| --- | --- | --- |
| 音色 | 9 个预置 `voice` | 参考音频克隆 `ref_audio` |
| `task_type` | `CustomVoice` | `Base` |
| 情感控制 | `instructions` 效果好 | 以参考音频语气为主 |
| 适合场景 | 多音色、带情绪朗读、演示 | 特定说话人克隆 |

## 10. FAQ

**Q：为什么传 `voice=vivian` 报 no speakers configured？**
A：说明请求打到了 Base 任务服务。CustomVoice 服务才支持预置音色。

**Q：为什么流式时听不到调整语速的效果？**
A：流式不支持 `speed`，传非 1.0 会直接 400。

**Q：为什么英文用中文音色读起来口音重？**
A：音色有原生语言，英文建议 `ryan` / `aiden`，日文 `ono_anna`，韩文 `sohee`。

**Q：能克隆自己的声音吗？**
A：需要 Base 任务类型的 `ref_audio` 克隆能力；CustomVoice 只能用 9 个预置音色。

**Q：返回的 WAV 是多大采样率？**
A：固定 24 kHz、单声道、16 bit。
