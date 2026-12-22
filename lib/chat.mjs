import { appendMessage, listMessages, readChatCredentials, readSecrets } from './store.mjs';
import { buildReadOnlyContextSummary } from './context-bridge.mjs';
import { chatBaseUrl, validateChatSettings } from './chat-settings.mjs';
import { PublicError, redactPulseData, redactSecrets } from './redact.mjs';
export { chatCredentialOrigin, validateChatSettings } from './chat-settings.mjs';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';
export const DEFAULT_OPENAI_MODEL = 'gpt-5.4-mini';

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
  const { messages } = listMessages(dataDir, { includeArchived: false, includeDeals: true, limit: 80 });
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

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 35000;

async function readReplyJson(response, signal) {
  if (Number(response.headers?.get?.('content-length')) > MAX_RESPONSE_BYTES) {
    response.body?.cancel().catch(() => {});
    throw new PublicError('直聊 API 响应超过 1 MiB。');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new PublicError('直聊 API 未返回有效的响应正文。');
  const chunks = [];
  let size = 0;
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new PublicError('直聊 API 响应超过 1 MiB。');
      chunks.push(Buffer.from(value));
    }
    try {
      return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    } catch {
      throw new PublicError('直聊 API 返回的 JSON 无效。');
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export async function callChatApi({ provider, baseUrl = '', model = '', apiKey, systemPrompt, turns,
  maxTokens = 1024, fetchImpl = globalThis.fetch }) {
  validateChatSettings({ provider, baseUrl, model });
  if (/[\u0000-\u001f\u007f]/u.test(apiKey) || baseUrl.includes(apiKey) || model.includes(apiKey)) {
    throw new PublicError('请检查 API Key、Base URL 和模型设置，密钥只应填写在密钥栏。');
  }
  const gemini = provider === 'gemini';
  const cleanModel = model.trim() || (gemini ? DEFAULT_GEMINI_MODEL : DEFAULT_OPENAI_MODEL);
  const root = chatBaseUrl({ provider, baseUrl });
  const endpoint = gemini
    ? (root.endsWith(':generateContent') ? root : `${root}/models/${encodeURIComponent(cleanModel)}:generateContent`)
    : (root.endsWith('/chat/completions') ? root : `${root}/chat/completions`);
  const headers = gemini ? { 'x-goog-api-key': apiKey } : { Authorization: `Bearer ${apiKey}` };
  const body = gemini
    ? {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: turns.map(t => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: [{ text: t.text }] })),
        generationConfig: { maxOutputTokens: maxTokens },
      }
    : {
        model: cleanModel,
        messages: [{ role: 'system', content: systemPrompt },
          ...turns.map(t => ({ role: t.role, content: t.text }))],
        max_tokens: maxTokens,
      };
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new PublicError('直聊 API 请求超时。'));
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
  });
  async function request() {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      const status = Number.isInteger(res.status) && res.status >= 100 && res.status <= 599
        ? `（HTTP ${res.status}）` : '';
      // A gateway can echo request headers in its error, including the key.
      throw new PublicError(`直聊 API 请求失败${status}。`);
    }
    const json = await readReplyJson(res, controller.signal);
    const parts = json?.candidates?.[0]?.content?.parts;
    const content = gemini
      ? (Array.isArray(parts) ? parts.map(p => typeof p?.text === 'string' ? p.text : '').join('') : '')
      : json?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new PublicError('直聊 API 返回内容为空。');
    return { replyText: redactSecrets(content.trim(), apiKey), model: cleanModel };
  }
  try {
    return await Promise.race([request(), deadline]);
  } catch (error) {
    if (error instanceof PublicError) throw error;
    throw new PublicError('直聊 API 请求失败，请检查连接和服务配置。');
  } finally {
    clearTimeout(timer);
    controller.abort();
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
  if (typeof userText !== 'string' || !userText.trim()) throw new PublicError('请输入要发送的消息内容。');
  const { config, apiKey } = readChatCredentials(dataDir);
  // Notes still need masking while chat is disabled or the saved key is bound
  // to a different origin. Only the scoped apiKey above may enter a header.
  const keyForRedaction = apiKey || readSecrets(dataDir).apiKey;
  const cleanText = redactSecrets(userText.trim(), keyForRedaction);
  const reference = typeof replyToId === 'string' ? replyToId.trim() : '';
  const masked = redactSecrets(reference, keyForRedaction);
  // Preserve an existing timeline relationship. Unknown free-form references
  // are sanitized before storage. MCP projects sensitive record IDs on output.
  const existingReference = reference !== masked &&
    listMessages(dataDir, { includeArchived: true, includeDeals: true }).messages.some((row) => row.id === reference);

  const { message: userMessage } = appendMessage(dataDir, {
    role: 'user',
    kind: 'chat',
    source: 'user',
    title: '',
    body: cleanText,
    replyToId: existingReference ? reference : masked,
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
    throw new PublicError('当前 Node 环境不支持 fetch。');
  }

  const contextSummary = config.chat?.includeMemoryContext
    ? buildReadOnlyContextSummary({ memoryDir, scratchpadDir })
    : '';
  const systemPrompt = buildPulseSystemPrompt(redactSecrets(contextSummary, apiKey));
  const turns = redactPulseData(buildChatTurns(
    dataDir,
    userMessage.replyToId,
    cleanText,
    config.chat?.maxHistoryMessages || 16,
    userMessage.id
  ), apiKey);

  const apiRes = await callChatApi({
    provider, baseUrl: config.chat.baseUrl, model: config.chat.model,
    apiKey, systemPrompt, turns, fetchImpl,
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

  const settings = { provider: cleanProvider, baseUrl, model };
  validateChatSettings(settings);
  const explicitKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  const effectiveKey = explicitKey || (dataDir ? readChatCredentials(dataDir, settings).apiKey : '');
  if (!effectiveKey) {
    return { ok: false, message: '请填写此服务的 API Key。保存的密钥只用于原服务地址。' };
  }

  const turns = [{ role: 'user', text: '请只回复“OK”两个字母。' }];
  const systemPrompt = '你是一个连通性测试助手，请简短回复。';

  const startedAt = Date.now();
  const res = await callChatApi({
    ...settings, apiKey: effectiveKey, systemPrompt, turns, maxTokens: 16, fetchImpl,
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
