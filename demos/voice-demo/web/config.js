/**
 * 实时语音演示运行时配置
 *
 * 部署方只需修改本文件，即可把页面指向自己的语音服务，无需改动 app.js。
 * 注意：这里只配置「浏览器如何连接语音服务」；ASR / LLM / TTS 的模型路径、
 * 模型名称由语音服务端部署时配置，前端不感知，也不要在页面里硬编码模型名。
 */
window.RTC_DEMO_CONFIG = {
  // 语音服务地址，可带协议与端口，例如：
  //   'wss://rtc.example.com'、'ws://192.168.1.10:8088'
  // 留空表示与页面同源，由 nginx 把 /v1/tools 反代到后端（推荐）。
  backendBaseUrl: '',

  // RTC 接口路径，一般无需修改
  rtcPath: '/v1/tools/rtc',

  // 预置 API Key。建议留空，由用户在页面「设置」中填写；
  // 不要把真实 Key 提交到仓库。
  apiKey: '',

  // 默认 TTS 音色，需与 RTC 服务端支持的音色一致
  voiceId: 'vivian',
};
