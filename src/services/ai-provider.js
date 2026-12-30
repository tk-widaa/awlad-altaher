'use strict';

/**
 * Multi-provider real LLM adapter with streaming & AbortController support.
 * Zero fake/hardcoded AI responses: if a provider is unconfigured, throws an explicit error.
 */

const DEFAULT_MODELS = {
  anthropic: 'claude-sonnet-4-20250514',
  openai: 'gpt-4o',
  gemini: 'gemini-2.5-flash',
  openrouter: 'anthropic/claude-sonnet-4',
  custom: 'llama3.2',
};

// Rough USD per 1M token estimates (for display only — always labeled estimated)
const PRICE_PER_M = {
  anthropic: { in: 3.0, out: 15.0 },
  openai: { in: 2.5, out: 10.0 },
  gemini: { in: 0.3, out: 2.5 },
  openrouter: { in: 3.0, out: 15.0 },
  custom: { in: 0, out: 0 },
};

function estimateCost(provider, tokensIn, tokensOut) {
  const rate = PRICE_PER_M[provider] || { in: 0, out: 0 };
  return (tokensIn / 1_000_000) * rate.in + (tokensOut / 1_000_000) * rate.out;
}

function estimateTokens(str) {
  return Math.ceil(String(str || '').length / 3.8);
}

async function readSseStream(response, onDataLine) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      onDataLine(data);
    }
  }
}

class AIProviderService {
  constructor(store) {
    this.store = store;
  }

  resolveAgentConfig(agentId) {
    const agentCfg = this.store.settings.agents[agentId] || {};
    const provider = agentCfg.provider || this.store.settings.defaultProvider || 'anthropic';
    const model = agentCfg.model || DEFAULT_MODELS[provider] || DEFAULT_MODELS.anthropic;
    const temperature = typeof agentCfg.temperature === 'number' ? agentCfg.temperature : 0.4;
    const maxTokens = agentCfg.maxTokens || 8000;
    const apiKey = this.store.getEffectiveApiKey(provider);
    const customBaseUrl = (
      this.store.settings.customBaseUrl || process.env.CUSTOM_AI_BASE_URL || ''
    ).replace(/\/+$/, '');
    return { provider, model, temperature, maxTokens, apiKey, customBaseUrl };
  }

  hasConfiguredProvider(agentId) {
    const cfg = this.resolveAgentConfig(agentId);
    if (cfg.provider === 'custom') return Boolean(cfg.customBaseUrl);
    return Boolean(cfg.apiKey);
  }

  async complete({
    agentId,
    system,
    messages,
    maxTokensOverride,
    onDelta,
    signal,
    proactive = false,
  }) {
    const cfg = this.resolveAgentConfig(agentId);
    const usageSnap = this.store.getUsageSnapshot();
    if (usageSnap.remainingTokens <= 0) {
      throw new Error('Daily token budget exceeded. Adjust DAILY_TOKEN_BUDGET in Settings.');
    }
    if (proactive && usageSnap.proactiveTokens >= this.store.settings.budgets.proactiveDailyTokenCap) {
      throw new Error('Proactive daily token cap reached.');
    }

    if (cfg.provider === 'custom' && !cfg.customBaseUrl) {
      throw new Error('Custom AI Base URL is not configured. Open Settings to configure a real provider.');
    }
    if (cfg.provider !== 'custom' && !cfg.apiKey) {
      throw new Error(
        `API key for "${cfg.provider}" is not configured. Open Settings (or .env) and add a real API key.`
      );
    }

    const maxTokens = Math.min(maxTokensOverride || cfg.maxTokens, this.store.settings.budgets.maxRunTokens);
    const timeoutMs = Number(process.env.REQUEST_TIMEOUT_MS) || 180000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    let result;
    if (cfg.provider === 'anthropic') {
      result = await this._callAnthropic({ cfg, system, messages, maxTokens, onDelta, signal: combinedSignal });
    } else if (cfg.provider === 'gemini') {
      result = await this._callGemini({ cfg, system, messages, maxTokens, onDelta, signal: combinedSignal });
    } else {
      // openai, openrouter, custom (OpenAI-compatible)
      result = await this._callOpenAICompat({ cfg, system, messages, maxTokens, onDelta, signal: combinedSignal });
    }

    const cost = estimateCost(cfg.provider, result.tokensIn, result.tokensOut);
    this.store.addUsage({
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      estimatedCostUsd: cost,
      proactive,
    });

    return {
      ...result,
      provider: cfg.provider,
      model: cfg.model,
      estimatedCostUsd: cost,
    };
  }

  async _callAnthropic({ cfg, system, messages, maxTokens, onDelta, signal }) {
    const stream = Boolean(onDelta);
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: maxTokens,
        temperature: cfg.temperature,
        system,
        stream,
        messages,
      }),
      signal,
    });

    if (!res.ok) {
      throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 400)}`);
    }

    if (!stream) {
      const data = await res.json();
      const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      return {
        text,
        tokensIn: data.usage?.input_tokens || estimateTokens(system + JSON.stringify(messages)),
        tokensOut: data.usage?.output_tokens || estimateTokens(text),
      };
    }

    let text = '';
    let tokensIn = 0;
    let tokensOut = 0;
    await readSseStream(res, (raw) => {
      try {
        const evt = JSON.parse(raw);
        if (evt.type === 'message_start' && evt.message?.usage) {
          tokensIn = evt.message.usage.input_tokens || tokensIn;
        } else if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
          text += evt.delta.text;
          onDelta(evt.delta.text);
        } else if (evt.type === 'message_delta' && evt.usage) {
          tokensOut = evt.usage.output_tokens || tokensOut;
        }
      } catch {
        // ignore partial keepalives
      }
    });

    return {
      text,
      tokensIn: tokensIn || estimateTokens(system + JSON.stringify(messages)),
      tokensOut: tokensOut || estimateTokens(text),
    };
  }

  async _callOpenAICompat({ cfg, system, messages, maxTokens, onDelta, signal }) {
    const baseUrl =
      cfg.provider === 'openai'
        ? 'https://api.openai.com/v1'
        : cfg.provider === 'openrouter'
          ? 'https://openrouter.ai/api/v1'
          : cfg.customBaseUrl;

    const headers = { 'content-type': 'application/json' };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    if (cfg.provider === 'openrouter') {
      headers['HTTP-Referer'] = 'http://localhost:3000';
      headers['X-Title'] = 'AWLAD ALTAHER';
    }

    const stream = Boolean(onDelta);
    const fullMessages = system ? [{ role: 'system', content: system }, ...messages] : messages;

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: maxTokens,
        temperature: cfg.temperature,
        stream,
        ...(stream ? { stream_options: { include_usage: true } } : {}),
        messages: fullMessages,
      }),
      signal,
    });

    if (!res.ok) {
      throw new Error(`${cfg.provider} API ${res.status}: ${(await res.text()).slice(0, 400)}`);
    }

    if (!stream) {
      const data = await res.json();
      const text = data.choices?.[0]?.message?.content || '';
      return {
        text,
        tokensIn: data.usage?.prompt_tokens || estimateTokens(JSON.stringify(fullMessages)),
        tokensOut: data.usage?.completion_tokens || estimateTokens(text),
      };
    }

    let text = '';
    let tokensIn = 0;
    let tokensOut = 0;
    await readSseStream(res, (raw) => {
      try {
        const evt = JSON.parse(raw);
        const delta = evt.choices?.[0]?.delta?.content;
        if (delta) {
          text += delta;
          onDelta(delta);
        }
        if (evt.usage) {
          tokensIn = evt.usage.prompt_tokens || tokensIn;
          tokensOut = evt.usage.completion_tokens || tokensOut;
        }
      } catch {
        // ignore keepalives
      }
    });

    return {
      text,
      tokensIn: tokensIn || estimateTokens(JSON.stringify(fullMessages)),
      tokensOut: tokensOut || estimateTokens(text),
    };
  }

  async _callGemini({ cfg, system, messages, maxTokens, onDelta, signal }) {
    const stream = Boolean(onDelta);
    const action = stream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      cfg.model
    )}:${action}key=${encodeURIComponent(cfg.apiKey)}`;

    const contents = messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.content || '') }],
    }));

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: system ? { parts: [{ text: system }] } : undefined,
        contents,
        generationConfig: {
          temperature: cfg.temperature,
          maxOutputTokens: maxTokens,
        },
      }),
      signal,
    });

    if (!res.ok) {
      throw new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 400)}`);
    }

    if (!stream) {
      const data = await res.json();
      const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
      return {
        text,
        tokensIn: data.usageMetadata?.promptTokenCount || estimateTokens(system + JSON.stringify(messages)),
        tokensOut: data.usageMetadata?.candidatesTokenCount || estimateTokens(text),
      };
    }

    let text = '';
    let tokensIn = 0;
    let tokensOut = 0;
    await readSseStream(res, (raw) => {
      try {
        const evt = JSON.parse(raw);
        const chunk = (evt.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
        if (chunk) {
          text += chunk;
          onDelta(chunk);
        }
        if (evt.usageMetadata) {
          tokensIn = evt.usageMetadata.promptTokenCount || tokensIn;
          tokensOut = evt.usageMetadata.candidatesTokenCount || tokensOut;
        }
      } catch {
        // ignore keepalives
      }
    });

    return {
      text,
      tokensIn: tokensIn || estimateTokens(system + JSON.stringify(messages)),
      tokensOut: tokensOut || estimateTokens(text),
    };
  }
}

module.exports = { AIProviderService, DEFAULT_MODELS };
