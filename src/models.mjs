const PACKAGES = { chat: '@ai-sdk/openai-compatible', responses: '@ai-sdk/openai', anthropic: '@ai-sdk/anthropic' };

export function modelCatalog(rows, provider, options) {
  const models = {};
  for (const row of rows) {
    const id = typeof row === 'string' ? row : row?.id;
    if (typeof id !== 'string' || !id || ['__proto__', 'constructor', 'prototype'].includes(id)) continue;
    const old = provider?.models?.[id] ?? {};
    const override = options.modelOverrides?.[id] ?? {};
    const protocol = override.protocol ?? (options.protocol !== 'auto' ? options.protocol
      : /claude/i.test(id) ? 'anthropic' : /^(gpt-5|o[134](?:-|$))/i.test(id) ? 'responses' : 'chat');
    if (!PACKAGES[protocol]) throw new Error(`模型 ${id} 的 protocol 无效`);
    const limit = { context: 128000, output: 8192, ...old.limit, ...override.limit };
    if (![limit.context, limit.output].every(n => Number.isInteger(n) && n > 0)) throw new Error(`模型 ${id} 的 limit 须为正整数`);
    models[id] = {
      ...old, id, name: override.name ?? old.name ?? id,
      api: { id, url: options.baseURL, npm: PACKAGES[protocol] }, limit,
      capabilities: {
        temperature: true, toolcall: true, reasoning: false, attachment: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        ...old.capabilities, ...override.capabilities,
      },
      ...(override.cost ? { cost: override.cost } : {}),
    };
  }
  return models;
}
