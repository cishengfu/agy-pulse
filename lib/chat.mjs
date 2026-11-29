import { appendMessage, listMessages, readConfig, readSecrets } from './store.mjs';
import { buildReadOnlyContextSummary } from './context-bridge.mjs';

const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

/**
 * 构建哈基信使直聊系统提示词。
 * @param {string} [contextSummary]
 * @returns {string}
 */
export function buildPulseSystemPrompt(contextSummary = '') {
  const base = [
    '你是「哈基信使（AGY Pulse）」，用户的个人情报与轻量助手（类似主动型私人助理）。',
    '请始终遵守以下原则：',
    '1. 默认使用简体中文、克制清晰、有重点地回答。',
    '2. 严格区分「已核实的信息（来自当前推送的情报正文/链接）」与「未在本机实测或无法确认的细节」；绝不捏造版本号、API 用法或源码内容。',
    '3. 当用户需要修改本地代码、运行测试、排查本地文件或深入分析代码仓库时，主动建议用户点击「展开深聊」把这条消息转交 Antigravity 主会话处理。',
  ];
  if (contextSummary && contextSummary.trim()) {
    base.push('', contextSummary.trim());
  }
  return base.join('\n');
}

/**
 * 组装发送给外部模型的精简对话历史与当前引用情报上下文。
 * @param {string} dataDir
 * @param {string} replyToId
 * @param {string} userText
 * @param {number} maxHistoryMessages
 * @param {string} currentUserMsgId
 */
function buildChatTurns(dataDir, replyToId, userText, maxHistoryMessages, currentUserMsgId) {
  const { messages } = listMessages(dataDir, { includeArchived: false, limit: 80 });
  const targetMsg = replyToId ? messages.find((m) => m.id === replyToId) : null;

  const recentChat = messages
    .filter((m) => m.id !== currentUserMsgId && (m.role === 'user' || m.role === 'assistant'))
    .slice(-Math.max(2, maxHistoryMessages - 2));

  const turns = [];
  if (targetMsg) {
    turns.push({
      role: 'user',
      text: [
        `[引用情报上下文 | id: ${targetMsg.id} | source: ${targetMsg.source}]`,
        targetMsg.title ? `标题：${targetMsg.title}` : '',
        targetMsg.url ? `链接：${targetMsg.url}` : '',
        targetMsg.body ? `正文：\n${targetMsg.body}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    });
    turns.push({
      role: 'assistant',
      text: '已收到这条情报上下文，请告诉我你想了解或确认什么。',
    });
  }

  for (const m of recentChat) {
    const role = m.role === 'user' ? 'user' : 'assistant';
    const text = m.title ? `${m.title}\n${m.body}` : m.body;
    if (text && text.trim()) {
      turns.push({ role, text: text.trim() });
    }
  }

  turns.push({ role: 'user', text: userText });
  return turns;
}

/**
 * 调用 Gemini generateContent API（密钥放 Header x-goog-api-key）。
 */
async function callGeminiApi({ baseUrl, model, apiKey, systemPrompt, turns, maxOutputTokens = 1024, fetchImpl }) {
  const cleanModel = (model || DEFAULT_GEMINI_MODEL).trim();
  const root = (baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const endpoint = root.includes(':generateContent')
    ? root
    : `${root}/models/${encodeURIComponent(cleanModel)}:generateContent`;

  const contents = turns.map((t) => ({
    role: t.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: t.text }],
  }));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: {
          maxOutputTokens,
        },
      }),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let json = null;
    try {
      json = rawText ? JSON.parse(rawText) : null;
    } catch {
      json = null;
    }

    if (!res.ok) {
      const errMsg = json?.error?.message || rawText.slice(0, 200) || `HTTP ${res.status}`;
      throw new Error(`Gemini API 请求失败 (${res.status})：${errMsg}`);
    }

    const parts = json?.candidates?.[0]?.content?.parts;
    const replyText = Array.isArray(parts)
      ? parts.map((p) => p?.text || '').join('').trim()
      : '';
    if (!replyText) {
      throw new Error('Gemini API 返回内容为空。');
    }
    return { replyText, model: cleanModel };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 调用 OpenAI 兼容 /chat/completions API。
 */
async function callOpenAiApi({ baseUrl, model, apiKey, systemPrompt, turns, maxTokens = 1024, fetchImpl }) {
  const cleanModel = (model || DEFAULT_OPENAI_MODEL).trim();
  const root = (baseUrl || DEFAULT_OPENAI_BASE).replace(/\/+$/, '');
  const endpoint = root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;

  const messages = [
    { role: 'system', content: systemPrompt },
    ...turns.map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: t.text })),
  ];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: cleanModel,
        messages,
        max_tokens: maxTokens,
      }),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let json = null;
    try {
      json = rawText ? JSON.parse(rawText) : null;
    } catch {
      json = null;
    }

    if (!res.ok) {
      const errMsg = json?.error?.message || rawText.slice(0, 200) || `HTTP ${res.status}`;
      throw new Error(`OpenAI 兼容 API 请求失败 (${res.status})：${errMsg}`);
    }

    const content = json?.choices?.[0]?.message?.content;
    const replyText = typeof content === 'string' ? content.trim() : '';
    if (!replyText) {
      throw new Error('OpenAI 兼容 API 返回内容为空。');
    }
    return { replyText, model: cleanModel };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 在哈基信使永久时间线发送一条对话：
 * - 未配置 provider 或密钥时，落盘用户消息并平滑降级为备忘提示
 * - 已配置 Gemini / OpenAI 兼容协议时，请求模型回复并将双气泡写入 messages.jsonl
 */
export async function sendPulseChat({
  dataDir,
  userText,
  replyToId = '',
  fetchImpl = globalThis.fetch,
  memoryDir,
  scratchpadDir,
}) {
  const cleanText = typeof userText === 'string' ? userText.trim() : '';
  if (!cleanText) {
    throw new Error('请输入要发送的消息内容。');
  }

  const config = readConfig(dataDir);
  const { apiKey } = readSecrets(dataDir);
  const { message: userMessage } = appendMessage(dataDir, {
    role: 'user',
    kind: 'chat',
    source: 'user',
    title: '',
    body: cleanText,
    replyToId: typeof replyToId === 'string' ? replyToId.trim() : '',
    read: true,
  });

  const provider = config.chat?.provider || 'none';
  if (provider === 'none' || !apiKey) {
    return {
      mode: 'note-only',
      userMessage,
      assistantMessage: null,
      hint: '当前未配置直聊 API，已记录你的消息；可在「设置」填入 Gemini 或 OpenAI 兼容 Key 开启原地直聊，或在右侧分屏点击「展开深聊」转交主会话。',
    };
  }

  if (typeof fetchImpl !== 'function') {
    throw new Error('当前 Node 环境不支持 fetch。');
  }

  const contextSummary = config.chat?.includeMemoryContext
    ? buildReadOnlyContextSummary({ memoryDir, scratchpadDir })
    : '';
  const systemPrompt = buildPulseSystemPrompt(contextSummary);
  const turns = buildChatTurns(
    dataDir,
    userMessage.replyToId,
    cleanText,
    config.chat?.maxHistoryMessages || 16,
    userMessage.id
  );

  const apiRes =
    provider === 'gemini'
      ? await callGeminiApi({
          baseUrl: config.chat.baseUrl,
          model: config.chat.model,
          apiKey,
          systemPrompt,
          turns,
          fetchImpl,
        })
      : await callOpenAiApi({
          baseUrl: config.chat.baseUrl,
          model: config.chat.model,
          apiKey,
          systemPrompt,
          turns,
          fetchImpl,
        });

  const { message: assistantMessage } = appendMessage(dataDir, {
    role: 'assistant',
    kind: 'chat',
    source: `chat-${provider}`,
    title: '',
    body: apiRes.replyText,
    replyToId: userMessage.replyToId || userMessage.id,
    meta: {
      provider,
      model: apiRes.model,
    },
    read: true,
  });

  return {
    mode: 'api',
    userMessage,
    assistantMessage,
    hint: '',
  };
}

/**
 * 测试外部直聊 API 连通性（绝不返回或打印 apiKey）。
 */
export async function testChatConnection({
  provider,
  baseUrl = '',
  model = '',
  apiKey = '',
  dataDir,
  fetchImpl = globalThis.fetch,
}) {
  const cleanProvider = typeof provider === 'string' ? provider.trim().toLowerCase() : 'none';
  if (cleanProvider !== 'gemini' && cleanProvider !== 'openai') {
    return { ok: false, message: '请先选择 Gemini 或 OpenAI 兼容协议。' };
  }

  const effectiveKey = typeof apiKey === 'string' && apiKey.trim()
    ? apiKey.trim()
    : dataDir
      ? readSecrets(dataDir).apiKey
      : '';
  if (!effectiveKey) {
    return { ok: false, message: '尚未填写 API Key。' };
  }

  const turns = [{ role: 'user', text: '请只回复“OK”两个字母。' }];
  const systemPrompt = '你是一个连通性测试助手，请简短回复。';

  const startedAt = Date.now();
  const res =
    cleanProvider === 'gemini'
      ? await callGeminiApi({
          baseUrl,
          model,
          apiKey: effectiveKey,
          systemPrompt,
          turns,
          maxOutputTokens: 16,
          fetchImpl,
        })
      : await callOpenAiApi({
          baseUrl,
          model,
          apiKey: effectiveKey,
          systemPrompt,
          turns,
          maxTokens: 16,
          fetchImpl,
        });

  return {
    ok: true,
    provider: cleanProvider,
    model: res.model,
    latencyMs: Date.now() - startedAt,
    preview: res.replyText.slice(0, 60),
    message: `连通成功（${res.model}，耗时 ${Date.now() - startedAt} ms）`,
  };
}
