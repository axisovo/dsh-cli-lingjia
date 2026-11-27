// dsh-settings — 各大模型厂家的 API 配置（密钥写在服务端，客户端只做读写代理）
//
// 事实来源：`settings/describe` 返回的命名空间；
// 写入走 `settings/mutate`，path 是**数组**（如 ["providers","anthropic","apiKey"]）。
// pi-ai 适配器内置了这些 provider 的模型目录，只填 apiKey 就能用；
// 目录里没有的（智谱 / Moonshot）必须把 models 一起写进去，否则服务端会拒绝：
//   provider "xxx" resolves no models; the installed catalog does not describe this route

/** 预置厂家：catalog=true 表示 pi-ai 已内置模型目录，只需填 key。 */
export const PRESETS = [
  { id: "deepseek", label: "DeepSeek", api: "openai-completions", baseURL: "https://api.deepseek.com", catalog: true,
    models: ["deepseek-flash", "deepseek-v4-pro"] },
  { id: "anthropic", label: "Claude", api: "anthropic-messages", baseURL: "https://api.anthropic.com", catalog: true,
    models: ["claude-sonnet-4-5", "claude-opus-4-1"] },
  { id: "openai", label: "GPT", api: "openai-completions", baseURL: "https://api.openai.com/v1", catalog: true,
    models: ["gpt-5", "gpt-5-mini"] },
  { id: "xai", label: "Grok", api: "openai-completions", baseURL: "https://api.x.ai/v1", catalog: true,
    models: ["grok-4", "grok-code-fast-1"] },
  { id: "minimax", label: "MiniMax", api: "openai-completions", baseURL: "https://api.minimax.chat/v1", catalog: true,
    models: ["MiniMax-M2"] },
  { id: "zhipu", label: "GLM（智谱）", api: "openai-completions", baseURL: "https://open.bigmodel.cn/api/paas/v4", catalog: false,
    models: ["glm-4.6", "glm-4.5-air"] },
  { id: "moonshot", label: "Kimi（Moonshot）", api: "openai-completions", baseURL: "https://api.moonshot.cn/v1", catalog: false,
    models: ["kimi-k2-0905-preview", "kimi-k2-turbo-preview"] },
  { id: "google", label: "Gemini", api: "openai-completions", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai", catalog: true,
    models: ["gemini-2.5-pro"] },
  { id: "openrouter", label: "OpenRouter", api: "openai-completions", baseURL: "https://openrouter.ai/api/v1", catalog: true, models: [] },
];

export const preset = (id) => PRESETS.find((p) => p.id === id || p.label.toLowerCase() === String(id).toLowerCase());

/** sk-abcd…wxyz */
export function maskKey(key) {
  const s = String(key || "");
  if (!s) return "";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/** 从 describe 结果里抽出我们关心的三块。 */
export function pick(describe) {
  const ns = describe?.namespaces || [];
  const find = (key) => ns.find((n) => (n.key || n.ns) === key) || null;
  const ai = find("llm-pi-ai");
  const def = find("agent-default-model");
  const ds = find("llm-deepseek");
  return {
    providers: ai?.value?.providers || {},
    defaultModel: def?.value || {},
    deepseekModels: (ds?.value?.models || []).map((m) => m.id || m),
    namespaces: ns.map((n) => n.key || n.ns),
  };
}

export async function describe(client) {
  return client.call("settings/describe", {});
}

export async function setKey(client, id, key) {
  return client.call("settings/mutate", {
    ns: "llm-pi-ai",
    ops: [{ op: "set", path: ["providers", id, "apiKey"], value: key }],
  });
}

export async function setProvider(client, id, { api, baseURL, apiKey, models }) {
  const entry = {};
  if (api) entry.api = api;
  if (baseURL) entry.baseURL = baseURL;
  if (apiKey) entry.apiKey = apiKey;
  if (Array.isArray(models) && models.length > 0) entry.models = models;
  return client.call("settings/mutate", {
    ns: "llm-pi-ai",
    ops: [{ op: "set", path: ["providers", id], value: entry }],
  });
}

export async function removeProvider(client, id) {
  return client.call("settings/mutate", {
    ns: "llm-pi-ai",
    ops: [{ op: "unset", path: ["providers", id] }],
  });
}

/** 当前默认模型。 */
export async function setDefaultModel(client, sessionId, provider, model) {
  return client.call("session/selectModel", {
    request: { address: { kind: "session", sessionId }, provider, model },
  });
}
