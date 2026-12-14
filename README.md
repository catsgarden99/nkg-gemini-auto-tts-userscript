# Gemini Auto TTS (Tampermonkey Userscript)

一个适用于 Chrome / Edge（Tampermonkey）的油猴脚本，在 [Gemini](https://gemini.google.com/) 回复完成后自动调用外部 TTS API 进行朗读，支持后台标签页无缝队列播放。

适合在玩全屏游戏、看文档或切到其他窗口时，不占本地显卡资源、把 Gemini 当作后台语音助手使用。

## 功能特性

- **精准监听与防误读**：基于 `MutationObserver` + 防抖机制，等待流式输出完全结束后触发；打开页面或切换历史对话时不会误读旧消息。
- **零显卡占用 & 免费可用**：默认对接 Fish Audio 官方免费模型 `s3-pro-free`（支持自定义任意公开或自建音色 ID）。
- **正文清洗与分段预取**：自动过滤思考过程、URL、Markdown 符号，将代码块替换为“此处省略代码”；长回复自动按句切分并预加载下一句，实现无缝衔接播放。
- **后台播放与内存释放**：通过 `GM_xmlhttpRequest` 绕过跨域限制，播放完毕自动调用 `URL.revokeObjectURL` 释放内存。
- **可折叠悬浮控制条**：右下角迷你面板，支持自动朗读开关、停止/清空队列、重读最新回复和实时音量调节（兼容 Gemini 的 Trusted Types 策略）。

## 安装与配置

1. 安装浏览器扩展 [Tampermonkey](https://www.tampermonkey.net/)。
2. 前往 [Fish Audio](https://fish.audio/) 注册账号，在控制台生成并复制你的 **API Key**（`s3-pro-free` 免费模型无需绑卡）。
3. 在 Tampermonkey 中新建脚本，粘贴仓库中的 `gemini-auto-tts.user.js`。
4. 修改脚本顶部 `CONFIG` 中的 `API_KEY`（如需更换其他音色，把 Fish Audio 音色页 URL 末尾的 ID 填入 `REFERENCE_ID` 即可），保存。
5. 刷新 `https://gemini.google.com/`，首次触发请求时在油猴弹窗中选择 **“总是允许此域名”** 放行 `api.fish.audio`。

## 核心配置说明

脚本顶部的 `CONFIG` 对象集中管理所有参数：

| 配置项 | 说明 | 默认值 |
| --- | --- | --- |
| `API_KEY` | Fish Audio API 密钥 | 需自行填写 |
| `MODEL` | TTS 模型（免费用 `s3-pro-free`，付费可用 `s3-pro`） | `s3-pro-free` |
| `REFERENCE_ID` | Fish Audio 音色模型 ID | 默认预设（可自由替换） |
| `SPEED` | 语速倍率（`0.5` ~ `2.0`） | `1.0` |
| `DEBOUNCE_MS` | 回复停止变化后的防抖等待时间（毫秒） | `1500` |
| `CODE_BLOCK_REPLACEMENT` | 遇到代码块时的朗读替代文本 | `此处省略代码。` |

## 网页改版排查指南

如果未来 Gemini 前端改版导致无法自动触发或抓不到正文：

1. 按 `F12` 打开开发者工具，使用元素选择工具（`Ctrl + Shift + C`）点选 Gemini 的回复内容。
2. 在 `CONFIG.SELECTORS` 中更新对应的 CSS 选择器：
   - `MODEL_RESPONSE`：包裹单条模型回复的最外层标签。
   - `MESSAGE_TEXT`：包裹回复正文的内部容器。
   - `STOP_BUTTON`：输出过程中出现的“停止回答”按钮。

## 声明

- 本项目仅作为浏览器端自动化辅助工具，不提供、不存储任何语音模型权重或数据集。
- 音色模型调用自第三方平台公开接口，请遵守相关平台的服务条款与声音版权规范，仅限个人学习与非商业娱乐使用。

## License

[MIT](./LICENSE)