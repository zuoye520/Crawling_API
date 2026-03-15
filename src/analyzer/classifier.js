/**
 * TrafficClassifier
 *
 * Takes raw HTTP + WebSocket captures from the interceptor and produces
 * deduplicated, classified, structured API endpoint descriptions.
 */

const ID_PATTERNS = [
  /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, // UUID
  /\/\d{6,}/g,                                                          // long numeric IDs
  /\/0x[0-9a-fA-F]{20,}/g,                                              // hex addresses (blockchain, etc.)
  /\/[A-Za-z0-9]{32,}/g,                                                // long hashes / tokens
];

function normalizeUrlPath(urlStr) {
  try {
    const u = new URL(urlStr);
    let path = u.pathname;
    for (const re of ID_PATTERNS) {
      path = path.replace(re, '/:id');
    }
    const params = [...u.searchParams.keys()].sort();
    const paramPattern = params.length ? `?${params.map((k) => `${k}=*`).join('&')}` : '';
    return `${u.origin}${path}${paramPattern}`;
  } catch {
    return urlStr;
  }
}

function inferSchema(value, maxDepth = 3) {
  if (maxDepth <= 0) return 'any';
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (typeof value === 'string') return 'string';

  if (Array.isArray(value)) {
    if (value.length === 0) return 'array';
    return { type: 'array', items: inferSchema(value[0], maxDepth - 1) };
  }

  if (typeof value === 'object') {
    const schema = { type: 'object', properties: {} };
    for (const [k, v] of Object.entries(value)) {
      schema.properties[k] = inferSchema(v, maxDepth - 1);
    }
    return schema;
  }

  return 'unknown';
}

function tryParseJson(str) {
  if (typeof str !== 'string') return str;
  try {
    return JSON.parse(str);
  } catch {
    return str;
  }
}

function detectGraphQL(entry) {
  if (entry.method !== 'POST') return false;
  const body = tryParseJson(entry.postData);
  if (body && typeof body === 'object' && body.query) return true;
  if (entry.url.includes('graphql')) return true;
  return false;
}

function detectSSE(entry) {
  const ct = (entry.responseHeaders || {})['content-type'] || '';
  return ct.includes('text/event-stream');
}

class TrafficClassifier {
  classify(rawResults) {
    const { http, websockets } = rawResults;

    const restEndpoints = this._classifyHttp(http);
    const wsEndpoints = this._classifyWebSockets(websockets);

    return {
      rest: restEndpoints.filter((e) => !e.isGraphQL && !e.isSSE),
      graphql: restEndpoints.filter((e) => e.isGraphQL),
      sse: restEndpoints.filter((e) => e.isSSE),
      websockets: wsEndpoints,
      summary: {
        totalHttpCaptured: http.length,
        totalWsCaptured: websockets.length,
        uniqueRestEndpoints: restEndpoints.filter((e) => !e.isGraphQL && !e.isSSE).length,
        uniqueGraphQLEndpoints: restEndpoints.filter((e) => e.isGraphQL).length,
        uniqueSSEEndpoints: restEndpoints.filter((e) => e.isSSE).length,
        uniqueWsEndpoints: wsEndpoints.length,
      },
    };
  }

  _classifyHttp(entries) {
    const groups = new Map();

    for (const entry of entries) {
      const isGql = detectGraphQL(entry);
      const isSSE = detectSSE(entry);

      let groupKey;
      if (isGql) {
        const body = tryParseJson(entry.postData);
        const opName = body?.operationName || 'unnamed';
        groupKey = `GQL:${opName}`;
      } else {
        const pattern = normalizeUrlPath(entry.url);
        groupKey = `${entry.method}:${pattern}`;
      }

      if (!groups.has(groupKey)) {
        groups.set(groupKey, {
          pattern: groupKey,
          method: entry.method,
          urlPattern: isGql ? entry.url : normalizeUrlPath(entry.url),
          isGraphQL: isGql,
          isSSE,
          samples: [],
          callCount: 0,
          statusCodes: new Set(),
        });
      }

      const group = groups.get(groupKey);
      group.callCount++;
      group.statusCodes.add(entry.status);

      if (group.samples.length < 3) {
        const parsedRequest = tryParseJson(entry.postData);
        const parsedResponse = tryParseJson(entry.responseBody);

        group.samples.push({
          url: entry.url,
          method: entry.method,
          requestHeaders: entry.headers,
          requestBody: parsedRequest,
          responseStatus: entry.status,
          responseBody: parsedResponse,
          sourcePageUrl: entry.sourcePageUrl,
          timestamp: entry.timestamp,
        });
      }
    }

    return [...groups.values()].map((group) => {
      const firstSample = group.samples[0] || {};
      const requestSchema = firstSample.requestBody
        ? inferSchema(firstSample.requestBody)
        : null;
      const responseSchema = firstSample.responseBody
        ? inferSchema(firstSample.responseBody)
        : null;

      const authHeader =
        firstSample.requestHeaders?.authorization ||
        firstSample.requestHeaders?.['x-api-key'] ||
        null;

      return {
        method: group.method,
        urlPattern: group.urlPattern,
        isGraphQL: group.isGraphQL,
        isSSE: group.isSSE,
        callCount: group.callCount,
        statusCodes: [...group.statusCodes],
        requestSchema,
        responseSchema,
        authType: authHeader
          ? authHeader.startsWith('Bearer')
            ? 'Bearer Token'
            : 'API Key / Custom'
          : 'None detected',
        samples: group.samples,
      };
    });
  }

  _classifyWebSockets(connections) {
    const groups = new Map();

    for (const conn of connections) {
      const normalized = normalizeUrlPath(conn.url);
      if (!groups.has(normalized)) {
        groups.set(normalized, {
          urlPattern: normalized,
          connections: [],
          totalFramesSent: 0,
          totalFramesReceived: 0,
        });
      }

      const group = groups.get(normalized);
      group.connections.push(conn);
      group.totalFramesSent += conn.frames.filter((f) => f.direction === 'sent').length;
      group.totalFramesReceived += conn.frames.filter((f) => f.direction === 'received').length;
    }

    return [...groups.values()].map((group) => {
      const allFrames = group.connections.flatMap((c) => c.frames);
      const sentSamples = allFrames
        .filter((f) => f.direction === 'sent')
        .slice(0, 5)
        .map((f) => {
          const parsed = tryParseJson(f.data);
          return { data: parsed, timestamp: f.timestamp };
        });
      const receivedSamples = allFrames
        .filter((f) => f.direction === 'received')
        .slice(0, 5)
        .map((f) => {
          const parsed = tryParseJson(f.data);
          return { data: parsed, timestamp: f.timestamp };
        });

      const firstSent = sentSamples[0]?.data;
      const firstReceived = receivedSamples[0]?.data;

      return {
        urlPattern: group.urlPattern,
        connectionCount: group.connections.length,
        totalFramesSent: group.totalFramesSent,
        totalFramesReceived: group.totalFramesReceived,
        sentMessageSchema: firstSent ? inferSchema(firstSent) : null,
        receivedMessageSchema: firstReceived ? inferSchema(firstReceived) : null,
        sentSamples,
        receivedSamples,
      };
    });
  }
}

module.exports = { TrafficClassifier };
