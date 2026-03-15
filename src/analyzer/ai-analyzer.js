require('dotenv').config();

const CONCURRENCY = 3;
const RETRY_DELAY_MS = 2000;
const MAX_RETRIES = 2;

function buildEndpointPrompt(endpoint, siteContext) {
  const sampleSnippets = (endpoint.samples || []).slice(0, 2).map((s, i) => {
    const reqBody =
      s.requestBody != null
        ? JSON.stringify(s.requestBody, null, 2).slice(0, 1500)
        : '(none)';
    const resBody =
      s.responseBody != null
        ? JSON.stringify(s.responseBody, null, 2).slice(0, 2000)
        : '(none)';
    return `--- Sample ${i + 1} ---
URL: ${s.url}
Request Body: ${reqBody}
Response Status: ${s.responseStatus}
Response Body: ${resBody}`;
  });

  return `You are an API reverse-engineering expert. Analyze this HTTP API endpoint discovered on "${siteContext.title}" (${siteContext.url}).

Endpoint:
  Method: ${endpoint.method}
  URL Pattern: ${endpoint.urlPattern}
  Auth: ${endpoint.authType}
  Call Count: ${endpoint.callCount}
  Status Codes: ${endpoint.statusCodes?.join(', ')}
  ${endpoint.isGraphQL ? 'Type: GraphQL' : ''}
  ${endpoint.isSSE ? 'Type: Server-Sent Events' : ''}

${sampleSnippets.join('\n\n')}

Respond in JSON only (no markdown fences):
{
  "purpose": "one-sentence description of what this endpoint does",
  "category": "one of: auth, user, data, search, analytics, config, media, payment, notification, social, other",
  "parameters": { "param_name": "description" },
  "responseFields": { "field_name": "description" },
  "authRequired": true/false,
  "notes": "any additional observations"
}`;
}

function buildWsPrompt(wsEndpoint, siteContext) {
  const sentSnippets = (wsEndpoint.sentSamples || []).slice(0, 3).map((s, i) =>
    `Sent ${i + 1}: ${JSON.stringify(s.data, null, 2).slice(0, 1000)}`
  );
  const recvSnippets = (wsEndpoint.receivedSamples || []).slice(0, 3).map((s, i) =>
    `Received ${i + 1}: ${JSON.stringify(s.data, null, 2).slice(0, 1000)}`
  );

  return `You are an API reverse-engineering expert. Analyze this WebSocket endpoint discovered on "${siteContext.title}" (${siteContext.url}).

WebSocket:
  URL: ${wsEndpoint.urlPattern}
  Connections: ${wsEndpoint.connectionCount}
  Frames Sent: ${wsEndpoint.totalFramesSent}
  Frames Received: ${wsEndpoint.totalFramesReceived}

${sentSnippets.join('\n')}

${recvSnippets.join('\n')}

Respond in JSON only (no markdown fences):
{
  "purpose": "one-sentence description of what this WebSocket connection does",
  "category": "one of: realtime-data, chat, notifications, streaming, sync, gaming, other",
  "protocol": "describe the message protocol (e.g., JSON-RPC, custom JSON, protobuf, etc.)",
  "channels": ["list of channels/topics if subscription-based"],
  "messageTypes": { "type_name": "description" },
  "authRequired": true/false,
  "notes": "any additional observations"
}`;
}

function parseAIResponse(text) {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    return { purpose: cleaned, parseError: true };
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function callWithRetry(fn, retries = MAX_RETRIES) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === retries) throw err;
      const waitMs = RETRY_DELAY_MS * Math.pow(2, attempt);
      await sleep(waitMs);
    }
  }
}

async function createProvider(providerName) {
  if (providerName === 'claude') {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    return {
      name: 'claude',
      async complete(prompt) {
        const msg = await client.messages.create({
          model: 'claude-sonnet-4-20250514',
          max_tokens: 1024,
          messages: [{ role: 'user', content: prompt }],
        });
        return msg.content[0].text;
      },
    };
  }

  const OpenAI = require('openai');
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return {
    name: 'openai',
    async complete(prompt) {
      const resp = await client.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 1024,
        temperature: 0.2,
      });
      return resp.choices[0].message.content;
    },
  };
}

class AIAnalyzer {
  constructor(providerName = 'openai') {
    this.providerName = providerName;
    this._provider = null;
    this._onProgress = null;
  }

  onProgress(fn) {
    this._onProgress = fn;
  }

  _emit(msg) {
    if (this._onProgress) this._onProgress(msg);
  }

  async _getProvider() {
    if (!this._provider) {
      this._provider = await createProvider(this.providerName);
    }
    return this._provider;
  }

  async analyze(classified, siteContext) {
    const provider = await this._getProvider();
    const allEndpoints = [
      ...classified.rest.map((e) => ({ ...e, _type: 'http' })),
      ...classified.graphql.map((e) => ({ ...e, _type: 'graphql' })),
      ...classified.sse.map((e) => ({ ...e, _type: 'sse' })),
    ];
    const wsEndpoints = classified.websockets;

    const total = allEndpoints.length + wsEndpoints.length;
    this._emit(`Analyzing ${total} endpoints with ${provider.name}...`);

    const httpResults = await this._batchAnalyze(
      allEndpoints,
      (ep) => buildEndpointPrompt(ep, siteContext),
      provider,
      'HTTP'
    );

    const wsResults = await this._batchAnalyze(
      wsEndpoints,
      (ep) => buildWsPrompt(ep, siteContext),
      provider,
      'WS'
    );

    const restAnalyzed = [];
    const graphqlAnalyzed = [];
    const sseAnalyzed = [];

    httpResults.forEach((result, i) => {
      const ep = allEndpoints[i];
      const merged = { ...ep, aiAnalysis: result };
      delete merged._type;
      if (ep._type === 'graphql') graphqlAnalyzed.push(merged);
      else if (ep._type === 'sse') sseAnalyzed.push(merged);
      else restAnalyzed.push(merged);
    });

    const wsAnalyzed = wsEndpoints.map((ep, i) => ({
      ...ep,
      aiAnalysis: wsResults[i],
    }));

    return {
      rest: restAnalyzed,
      graphql: graphqlAnalyzed,
      sse: sseAnalyzed,
      websockets: wsAnalyzed,
      summary: classified.summary,
    };
  }

  async _batchAnalyze(endpoints, promptBuilder, provider, label) {
    const results = new Array(endpoints.length).fill(null);
    let completed = 0;

    const queue = endpoints.map((ep, i) => ({ ep, index: i }));
    const workers = Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length > 0) {
        const { ep, index } = queue.shift();
        const prompt = promptBuilder(ep);
        try {
          const raw = await callWithRetry(() => provider.complete(prompt));
          results[index] = parseAIResponse(raw);
        } catch (err) {
          results[index] = { purpose: 'Analysis failed', error: err.message };
        }
        completed++;
        this._emit(`  [${label}] ${completed}/${endpoints.length} analyzed`);
      }
    });

    await Promise.all(workers);
    return results;
  }
}

module.exports = { AIAnalyzer };
