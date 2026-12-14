// ==UserScript==
// @name         Gemini 自动语音朗读 (Fish Audio / 阿梓)
// @namespace    https://gemini.google.com/
// @version      1.0.2
// @description  Gemini 回复完成后自动调用 Fish Audio 免费 API (s3-pro-free) 朗读，支持后台队列播放与悬浮控制
// @match        https://gemini.google.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      api.fish.audio
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // =========================================================================
    // 集中配置区（接口、音色、参数、页面选择器全在这里修改）
    // =========================================================================
    const CONFIG = {
        // --- TTS 接口配置（默认 Fish Audio 官方免费模型 s3-pro-free）---
        API_URL: 'https://api.fish.audio/v1/tts',
        API_KEY: '请在这里填入你的_Fish_Audio_API_Key', // 在 fish.audio 控制台申请
        MODEL: 's3-pro-free',                           // 免费模型填 s3-pro-free；付费填 s3-pro
        REFERENCE_ID: 'fc0ebd9ee74b4ef4973125478340264a', // 阿梓从小就很可爱（备选: 7c54413806f14c04a5bd7adcd8975c2a）
        FORMAT: 'mp3',                                  // 音频格式: mp3 / wav / opus
        LATENCY: 'balanced',                            // s3-pro-free 不支持 low，保持 balanced 或 normal
        SPEED: 1.0,                                     // 语速倍率（0.5 ~ 2.0）
        TIMEOUT_MS: 30000,                              // 单次请求超时时间（毫秒）

        // --- 监听与防抖配置 ---
        DEBOUNCE_MS: 1500,                              // 文本停止变化后等待多少毫秒触发朗读
        STUCK_FALLBACK_MS: 5000,                        // 防卡死兜底：正文连续静止超过该时间后强制触发
        HISTORY_GUARD_MS: 2500,                         // 刚打开页面或切换历史对话时的静默保护期
        POLL_INTERVAL_MS: 500,                          // 检查 URL 切换与新回复的兜底间隔

        // --- 文本清洗与分句配置 ---
        FIRST_CHUNK_MAX_LEN: 45,                        // 第一句尽量短，加快首句出声速度
        MAX_CHUNK_LEN: 120,                             // 后续每段最大字数，避免单次请求太久
        CODE_BLOCK_REPLACEMENT: '此处省略代码。',       // 代码块替换成的提示语

        // --- Gemini 页面 CSS 选择器（若未来网页改版失效，改这里即可）---
        SELECTORS: {
            // 单条模型回复的外层节点
            MODEL_RESPONSE: 'model-response',
            // 单条回复内部包含正文的容器（按优先级匹配）
            MESSAGE_TEXT: 'message-content .markdown, message-content, .model-response-text',
            // 精准匹配“停止回答/停止生成”按钮（避免误匹配隐藏图标或其他按钮）
            STOP_BUTTON: [
                'button[aria-label*="Stop response"]',
                'button[aria-label*="Stop generating"]',
                'button[aria-label*="停止回答"]',
                'button[aria-label*="停止生成"]',
                'button[mattooltip*="Stop response"]',
                'button[mattooltip*="停止回答"]',
                'button[mattooltip*="停止生成"]'
            ].join(', '),
            // 需要替换成“此处省略代码”的代码块节点
            CODE_BLOCK: 'code-block, pre',
            // 需要直接过滤掉的节点（如模型思考过程、引用角标、按钮等）
            IGNORE_NODES: 'model-thoughts, .thoughts-container, .thinking-panel, button, sup, source-footnote, .citation'
        }
    };

    // =========================================================================
    // 运行时状态
    // =========================================================================
    const state = {
        autoRead: GM_getValue('gemini_tts_auto_read', true),
        volume: GM_getValue('gemini_tts_volume', 0.9),
        collapsed: GM_getValue('gemini_tts_collapsed', false),
        lastUrl: location.href,
        ignoreUntil: Date.now() + CONFIG.HISTORY_GUARD_MS,
        knownResponses: new WeakSet(), // 已朗读或历史遗留的回复节点
        pendingNode: null,             // 当前正在观察流式输出的回复节点
        pendingLastText: '',
        pendingLastChangeAt: 0,
        debounceTimer: null,
        observer: null
    };

    // =========================================================================
    // 1. 文本提取、清洗与智能分句
    // =========================================================================
    function extractSpokenText(responseNode) {
        if (!responseNode) return '';
        const textContainer = responseNode.querySelector(CONFIG.SELECTORS.MESSAGE_TEXT) || responseNode;
        const clone = textContainer.cloneNode(true);

        clone.querySelectorAll(CONFIG.SELECTORS.IGNORE_NODES).forEach((el) => el.remove());

        clone.querySelectorAll(CONFIG.SELECTORS.CODE_BLOCK).forEach((el) => {
            const placeholder = document.createTextNode(`\n${CONFIG.CODE_BLOCK_REPLACEMENT}\n`);
            el.replaceWith(placeholder);
        });

        let text = clone.innerText || clone.textContent || '';

        text = text
            .replace(/https?:\/\/[^\s)）\]】>]+/gi, '')
            .replace(/`+/g, '')
            .replace(/[*#~_>]+/g, '')
            .replace(/^\s*[-|:]+\s*$/gm, '')
            .replace(/\|/g, '，')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/\r\n/g, '\n')
            .replace(/\n{2,}/g, '\n')
            .replace(/[ \t]{2,}/g, ' ')
            .trim();

        return text;
    }

    function splitIntoChunks(text) {
        if (!text) return [];
        const rawParts = text
            .split(/(?<=[。！？!?；;\n])|(?<=\.)(?=\s|$)/)
            .map((s) => s.trim())
            .filter(Boolean);

        const fineParts = [];
        for (const part of rawParts) {
            if (part.length <= CONFIG.MAX_CHUNK_LEN) {
                fineParts.push(part);
            } else {
                const subParts = part
                    .split(/(?<=[，,、：:])/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                for (const sub of subParts) {
                    if (sub.length <= CONFIG.MAX_CHUNK_LEN) {
                        fineParts.push(sub);
                    } else {
                        for (let i = 0; i < sub.length; i += CONFIG.MAX_CHUNK_LEN) {
                            fineParts.push(sub.slice(i, i + CONFIG.MAX_CHUNK_LEN));
                        }
                    }
                }
            }
        }

        const chunks = [];
        let buffer = '';
        for (const part of fineParts) {
            const limit = chunks.length === 0 ? CONFIG.FIRST_CHUNK_MAX_LEN : CONFIG.MAX_CHUNK_LEN;
            if (!buffer) {
                buffer = part;
            } else if (buffer.length + part.length <= limit) {
                buffer += part;
            } else {
                chunks.push(buffer);
                buffer = part;
            }
        }
        if (buffer) chunks.push(buffer);

        return chunks;
    }

    // =========================================================================
    // 2. Fish Audio 请求与无缝队列播放器（带预取 & 内存释放）
    // =========================================================================
    class TTSPlayer {
        constructor() {
            this.sessionId = 0;
            this.queue = [];
            this.currentIndex = 0;
            this.isPlaying = false;
            this.currentAudio = null;
            this.currentBlobUrl = null;
            this.activeRequests = new Set();
        }

        enqueueText(fullText) {
            if (!CONFIG.API_KEY || CONFIG.API_KEY.includes('请在这里填入')) {
                ui.setStatus('请先在脚本顶部填入 API_KEY', true);
                return;
            }
            const chunks = splitIntoChunks(fullText);
            if (!chunks.length) {
                ui.setStatus('无可朗读正文');
                return;
            }

            this.stop();
            const mySession = this.sessionId;
            this.queue = chunks.map((text) => ({
                text,
                audioPromise: null,
                blobUrl: null
            }));
            this.currentIndex = 0;
            this.isPlaying = true;
            ui.setStatus(`准备朗读 (0/${this.queue.length})`);
            this._processNext(mySession);
        }

        stop() {
            this.sessionId += 1;
            this.isPlaying = false;

            for (const req of this.activeRequests) {
                try {
                    if (req && typeof req.abort === 'function') req.abort();
                } catch (_) {}
            }
            this.activeRequests.clear();

            if (this.currentAudio) {
                this.currentAudio.onended = null;
                this.currentAudio.onerror = null;
                this.currentAudio.pause();
                this.currentAudio.src = '';
                this.currentAudio = null;
            }
            if (this.currentBlobUrl) {
                URL.revokeObjectURL(this.currentBlobUrl);
                this.currentBlobUrl = null;
            }

            for (const item of this.queue) {
                if (item.blobUrl) {
                    URL.revokeObjectURL(item.blobUrl);
                    item.blobUrl = null;
                }
            }
            this.queue = [];
            this.currentIndex = 0;
            ui.setStatus('待机');
        }

        setVolume(vol) {
            state.volume = vol;
            GM_setValue('gemini_tts_volume', vol);
            if (this.currentAudio) {
                this.currentAudio.volume = vol;
            }
        }

        _prefetch(index, mySession) {
            if (mySession !== this.sessionId) return;
            const item = this.queue[index];
            if (!item || item.audioPromise) return;

            item.audioPromise = this._fetchTTSBlob(item.text, mySession)
                .then((blob) => {
                    if (mySession !== this.sessionId) return null;
                    item.blobUrl = URL.createObjectURL(blob);
                    return item.blobUrl;
                })
                .catch((err) => {
                    if (mySession === this.sessionId) {
                        console.error('[Gemini TTS] 请求失败:', err);
                    }
                    return null;
                });
        }

        _fetchTTSBlob(text, mySession) {
            return new Promise((resolve, reject) => {
                if (mySession !== this.sessionId) {
                    reject(new Error('cancelled'));
                    return;
                }

                const payload = {
                    text,
                    reference_id: CONFIG.REFERENCE_ID,
                    format: CONFIG.FORMAT,
                    latency: CONFIG.LATENCY,
                    prosody: {
                        speed: CONFIG.SPEED,
                        volume: 0
                    }
                };

                const req = GM_xmlhttpRequest({
                    method: 'POST',
                    url: CONFIG.API_URL,
                    headers: {
                        'Authorization': `Bearer ${CONFIG.API_KEY}`,
                        'Content-Type': 'application/json',
                        'model': CONFIG.MODEL
                    },
                    data: JSON.stringify(payload),
                    responseType: 'blob',
                    timeout: CONFIG.TIMEOUT_MS,
                    onload: (res) => {
                        this.activeRequests.delete(req);
                        if (mySession !== this.sessionId) {
                            reject(new Error('cancelled'));
                            return;
                        }
                        if (res.status >= 200 && res.status < 300 && res.response) {
                            resolve(res.response);
                        } else {
                            let errMsg = `HTTP ${res.status}`;
                            if (res.status === 401) errMsg = 'API Key 无效 (401)';
                            else if (res.status === 402) errMsg = '额度不足 (402)';
                            else if (res.status === 429) errMsg = '请求过快/限流 (429)';
                            ui.setStatus(errMsg, true);
                            reject(new Error(errMsg));
                        }
                    },
                    onerror: () => {
                        this.activeRequests.delete(req);
                        ui.setStatus('网络请求失败（请检查代理）', true);
                        reject(new Error('network_error'));
                    },
                    ontimeout: () => {
                        this.activeRequests.delete(req);
                        ui.setStatus('TTS 请求超时', true);
                        reject(new Error('timeout'));
                    }
                });

                this.activeRequests.add(req);
            });
        }

        async _processNext(mySession) {
            if (mySession !== this.sessionId) return;
            if (this.currentIndex >= this.queue.length) {
                this.stop();
                return;
            }

            const idx = this.currentIndex;
            const total = this.queue.length;

            this._prefetch(idx, mySession);
            if (idx + 1 < total) {
                this._prefetch(idx + 1, mySession);
            }

            ui.setStatus(`合成中 (${idx + 1}/${total})`);
            const blobUrl = await this.queue[idx].audioPromise;

            if (mySession !== this.sessionId) {
                if (blobUrl) URL.revokeObjectURL(blobUrl);
                return;
            }

            if (!blobUrl) {
                this.currentIndex += 1;
                this._processNext(mySession);
                return;
            }

            const audio = new Audio(blobUrl);
            audio.volume = state.volume;
            this.currentAudio = audio;
            this.currentBlobUrl = blobUrl;
            this.queue[idx].blobUrl = null;

            const cleanupAndNext = () => {
                if (this.currentBlobUrl === blobUrl) {
                    URL.revokeObjectURL(blobUrl);
                    this.currentBlobUrl = null;
                }
                if (this.currentAudio === audio) {
                    this.currentAudio = null;
                }
                if (mySession === this.sessionId) {
                    this.currentIndex += 1;
                    this._processNext(mySession);
                }
            };

            audio.onended = cleanupAndNext;
            audio.onerror = cleanupAndNext;

            try {
                ui.setStatus(`朗读中 (${idx + 1}/${total})`);
                await audio.play();
            } catch (err) {
                console.warn('[Gemini TTS] 播放被浏览器拦截:', err);
                ui.setStatus('播放被拦截，请先点击页面一次', true);
                cleanupAndNext();
            }
        }
    }

    const player = new TTSPlayer();

    // =========================================================================
    // 3. Gemini 回复精准监听与防抖控制（修复停止按钮误判 + 防卡死兜底）
    // =========================================================================
    function getAllResponseNodes() {
        return Array.from(document.querySelectorAll(CONFIG.SELECTORS.MODEL_RESPONSE));
    }

    function isTrulyVisible(el) {
        if (!el || !document.contains(el)) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const cs = window.getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.05;
    }

    function isGenerating() {
        const btns = document.querySelectorAll(CONFIG.SELECTORS.STOP_BUTTON);
        for (const btn of btns) {
            if (isTrulyVisible(btn)) return true;
        }
        return false;
    }

    function markExistingAsKnown() {
        getAllResponseNodes().forEach((node) => state.knownResponses.add(node));
    }

    function resetPendingWatcher() {
        if (state.debounceTimer) {
            clearTimeout(state.debounceTimer);
            state.debounceTimer = null;
        }
        state.pendingNode = null;
        state.pendingLastText = '';
        state.pendingLastChangeAt = 0;
    }

    function scheduleFinalizeCheck(node) {
        if (state.debounceTimer) clearTimeout(state.debounceTimer);

        state.debounceTimer = setTimeout(() => {
            state.debounceTimer = null;

            if (!document.contains(node)) {
                resetPendingWatcher();
                return;
            }

            const currentText = extractSpokenText(node);
            if (!currentText) {
                scheduleFinalizeCheck(node);
                return;
            }

            if (currentText !== state.pendingLastText) {
                state.pendingLastText = currentText;
                state.pendingLastChangeAt = Date.now();
                scheduleFinalizeCheck(node);
                return;
            }

            const idleMs = Date.now() - state.pendingLastChangeAt;
            if (isGenerating() && idleMs < CONFIG.STUCK_FALLBACK_MS) {
                ui.setStatus('等待回复完成...');
                scheduleFinalizeCheck(node);
                return;
            }

            // 确认生成完毕，触发朗读
            state.knownResponses.add(node);
            resetPendingWatcher();

            if (state.autoRead) {
                player.enqueueText(currentText);
            } else {
                ui.setStatus('新回复已完成（自动朗读已关）');
            }
        }, CONFIG.DEBOUNCE_MS);
    }

    function handleDomActivity() {
        const responses = getAllResponseNodes();
        if (!responses.length) return;

        const now = Date.now();
        const generating = isGenerating();

        if (now < state.ignoreUntil && !generating) {
            markExistingAsKnown();
            return;
        }

        const latest = responses[responses.length - 1];

        for (let i = 0; i < responses.length - 1; i++) {
            state.knownResponses.add(responses[i]);
        }

        if (state.knownResponses.has(latest)) return;

        const latestText = extractSpokenText(latest);

        if (state.pendingNode !== latest) {
            state.pendingNode = latest;
            state.pendingLastText = latestText;
            state.pendingLastChangeAt = now;
            if (state.autoRead) ui.setStatus('检测到新回复...');
            scheduleFinalizeCheck(latest);
        } else if (latestText !== state.pendingLastText) {
            state.pendingLastText = latestText;
            state.pendingLastChangeAt = now;
            scheduleFinalizeCheck(latest);
        }
    }

    function handleUrlChange() {
        if (location.href === state.lastUrl) return;
        const prevUrl = state.lastUrl;
        state.lastUrl = location.href;

        const isNewChatRedirect = /\/app\/?$/.test(prevUrl) && isGenerating();
        if (isNewChatRedirect) return;

        player.stop();
        resetPendingWatcher();
        state.ignoreUntil = Date.now() + CONFIG.HISTORY_GUARD_MS;
        markExistingAsKnown();
    }

    function startObserver() {
        markExistingAsKnown();

        let mutationScheduled = false;
        state.observer = new MutationObserver(() => {
            if (mutationScheduled) return;
            mutationScheduled = true;
            setTimeout(() => {
                mutationScheduled = false;
                handleDomActivity();
            }, 150);
        });
        state.observer.observe(document.body, {
            childList: true,
            subtree: true,
            characterData: true
        });

        const wrapHistory = (method) => {
            const original = history[method];
            history[method] = function (...args) {
                const res = original.apply(this, args);
                setTimeout(handleUrlChange, 50);
                return res;
            };
        };
        wrapHistory('pushState');
        wrapHistory('replaceState');
        window.addEventListener('popstate', () => setTimeout(handleUrlChange, 50));

        setInterval(() => {
            handleUrlChange();
            handleDomActivity();
        }, CONFIG.POLL_INTERVAL_MS);
    }

    // =========================================================================
    // 4. 迷你悬浮控制面板（纯 DOM 构建，兼容 Trusted Types，不挡字）
    // =========================================================================
    function createUI() {
        const style = document.createElement('style');
        style.textContent = `
            #gemini-tts-panel {
                position: fixed;
                right: 18px;
                bottom: 18px;
                z-index: 99999;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 12px;
                color: #e8eaed;
                background: rgba(30, 31, 34, 0.92);
                border: 1px solid rgba(255, 255, 255, 0.14);
                border-radius: 12px;
                box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
                backdrop-filter: blur(8px);
                width: 215px;
                user-select: none;
                transition: width 0.2s ease, opacity 0.2s ease;
            }
            #gemini-tts-panel.collapsed {
                width: auto;
                border-radius: 999px;
            }
            .gtts-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 8px 10px;
                cursor: pointer;
                gap: 8px;
            }
            .gtts-title {
                font-weight: 600;
                font-size: 12px;
                display: flex;
                align-items: center;
                gap: 6px;
                white-space: nowrap;
            }
            .gtts-dot {
                width: 8px;
                height: 8px;
                border-radius: 50%;
                background: #34a853;
                flex-shrink: 0;
            }
            .gtts-dot.off { background: #9aa0a6; }
            .gtts-dot.err { background: #ea4335; }
            .gtts-body {
                padding: 0 10px 10px 10px;
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            #gemini-tts-panel.collapsed .gtts-body {
                display: none;
            }
            .gtts-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
            }
            .gtts-btn {
                flex: 1;
                padding: 5px 8px;
                border: 1px solid rgba(255, 255, 255, 0.16);
                border-radius: 7px;
                background: rgba(255, 255, 255, 0.08);
                color: #e8eaed;
                cursor: pointer;
                font-size: 12px;
                transition: background 0.15s;
            }
            .gtts-btn:hover { background: rgba(255, 255, 255, 0.16); }
            .gtts-btn.danger:hover { background: rgba(234, 67, 53, 0.35); }
            .gtts-slider {
                flex: 1;
                accent-color: #8ab4f8;
                cursor: pointer;
            }
            .gtts-status {
                font-size: 11px;
                color: #9aa0a6;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .gtts-status.err { color: #f28b82; }
        `;
        document.head.appendChild(style);

        const panel = document.createElement('div');
        panel.id = 'gemini-tts-panel';
        if (state.collapsed) panel.classList.add('collapsed');

        const header = document.createElement('div');
        header.className = 'gtts-header';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'gtts-title';
        const dot = document.createElement('span');
        dot.className = 'gtts-dot' + (state.autoRead ? '' : ' off');
        const titleText = document.createElement('span');
        titleText.textContent = '阿梓 TTS';
        titleWrap.append(dot, titleText);

        const toggleIcon = document.createElement('span');
        toggleIcon.textContent = state.collapsed ? '▲' : '▼';
        header.append(titleWrap, toggleIcon);

        header.addEventListener('click', () => {
            state.collapsed = !state.collapsed;
            GM_setValue('gemini_tts_collapsed', state.collapsed);
            panel.classList.toggle('collapsed', state.collapsed);
            toggleIcon.textContent = state.collapsed ? '▲' : '▼';
        });

        const body = document.createElement('div');
        body.className = 'gtts-body';

        const autoRow = document.createElement('label');
        autoRow.className = 'gtts-row';
        autoRow.style.cursor = 'pointer';
        const autoLabel = document.createElement('span');
        autoLabel.textContent = '回复后自动朗读';
        const autoCheck = document.createElement('input');
        autoCheck.type = 'checkbox';
        autoCheck.checked = state.autoRead;
        autoCheck.addEventListener('change', () => {
            state.autoRead = autoCheck.checked;
            GM_setValue('gemini_tts_auto_read', state.autoRead);
            dot.classList.toggle('off', !state.autoRead);
            ui.setStatus(state.autoRead ? '自动朗读已开启' : '自动朗读已关闭');
        });
        autoRow.append(autoLabel, autoCheck);

        const btnRow = document.createElement('div');
        btnRow.className = 'gtts-row';

        const stopBtn = document.createElement('button');
        stopBtn.className = 'gtts-btn danger';
        stopBtn.textContent = '停止 / 清空';
        stopBtn.addEventListener('click', () => player.stop());

        const rereadBtn = document.createElement('button');
        rereadBtn.className = 'gtts-btn';
        rereadBtn.textContent = '重读最新';
        rereadBtn.addEventListener('click', () => {
            const responses = getAllResponseNodes();
            if (!responses.length) {
                ui.setStatus('当前页面没有可朗读的回复');
                return;
            }
            const text = extractSpokenText(responses[responses.length - 1]);
            player.enqueueText(text);
        });
        btnRow.append(stopBtn, rereadBtn);

        const volRow = document.createElement('div');
        volRow.className = 'gtts-row';
        const volLabel = document.createElement('span');
        volLabel.textContent = `音量 ${Math.round(state.volume * 100)}%`;
        const volSlider = document.createElement('input');
        volSlider.className = 'gtts-slider';
        volSlider.type = 'range';
        volSlider.min = '0';
        volSlider.max = '1';
        volSlider.step = '0.05';
        volSlider.value = String(state.volume);
        volSlider.addEventListener('input', () => {
            const v = parseFloat(volSlider.value);
            volLabel.textContent = `音量 ${Math.round(v * 100)}%`;
            player.setVolume(v);
        });
        volRow.append(volLabel, volSlider);

        const statusEl = document.createElement('div');
        statusEl.className = 'gtts-status';
        statusEl.textContent = '待机';

        body.append(autoRow, btnRow, volRow, statusEl);
        panel.append(header, body);
        document.body.appendChild(panel);

        return {
            setStatus(msg, isError = false) {
                statusEl.textContent = msg;
                statusEl.title = msg;
                statusEl.classList.toggle('err', isError);
                dot.classList.toggle('err', isError);
                if (!isError) dot.classList.toggle('off', !state.autoRead);
            }
        };
    }

    const ui = createUI();
    startObserver();
})();