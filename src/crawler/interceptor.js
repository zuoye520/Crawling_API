const { EventEmitter } = require('events');

const STATIC_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.webp', '.avif',
  '.css', '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.mp4', '.webm', '.ogg', '.mp3', '.wav',
  '.map', '.br', '.gz',
]);

const STATIC_RESOURCE_TYPES = new Set([
  'image', 'media', 'font', 'stylesheet',
]);

const MAX_BODY_SIZE = 50_000;

class NetworkInterceptor extends EventEmitter {
  constructor() {
    super();
    this.httpEntries = [];
    this.wsConnections = [];
    this._wsMap = new Map();
    this._pendingRequests = new Map();
    this._cdpSession = null;
  }

  _isStaticResource(url, resourceType) {
    if (STATIC_RESOURCE_TYPES.has(resourceType)) return true;
    try {
      const pathname = new URL(url).pathname.toLowerCase();
      return STATIC_EXTENSIONS.has(pathname.slice(pathname.lastIndexOf('.')));
    } catch {
      return false;
    }
  }

  _truncateBody(body) {
    if (typeof body !== 'string') return body;
    if (body.length <= MAX_BODY_SIZE) return body;
    return body.slice(0, MAX_BODY_SIZE) + `\n...[truncated, total ${body.length} chars]`;
  }

  async attach(page) {
    this._setupHttpListeners(page);
    await this._setupWebSocketListeners(page);
  }

  _setupHttpListeners(page) {
    page.on('request', (request) => {
      const url = request.url();
      const resourceType = request.resourceType();

      if (this._isStaticResource(url, resourceType)) return;

      let postData = null;
      try {
        postData = request.postDataJSON();
      } catch {
        postData = request.postData() || null;
      }

      const entry = {
        id: this.httpEntries.length + 1,
        timestamp: new Date().toISOString(),
        method: request.method(),
        url,
        resourceType,
        headers: request.headers(),
        postData,
        status: null,
        statusText: null,
        responseHeaders: null,
        responseBody: null,
        sourcePageUrl: page.url(),
      };

      this._pendingRequests.set(request, entry);
      this.httpEntries.push(entry);
    });

    page.on('response', async (response) => {
      const request = response.request();
      const entry = this._pendingRequests.get(request);
      if (!entry) return;

      entry.status = response.status();
      entry.statusText = response.statusText();
      entry.responseHeaders = response.headers();

      const isApiLike =
        entry.resourceType === 'xhr' ||
        entry.resourceType === 'fetch' ||
        entry.url.includes('/api/') ||
        (entry.responseHeaders['content-type'] || '').includes('json');

      if (isApiLike) {
        try {
          const text = await response.text();
          entry.responseBody = this._truncateBody(text);
        } catch {
          entry.responseBody = null;
        }
      }

      this._pendingRequests.delete(request);
      this.emit('http', entry);
    });

    page.on('requestfailed', (request) => {
      const entry = this._pendingRequests.get(request);
      if (entry) {
        entry.status = 0;
        entry.statusText = request.failure()?.errorText || 'failed';
        this._pendingRequests.delete(request);
      }
    });
  }

  async _setupWebSocketListeners(page) {
    try {
      this._cdpSession = await page.context().newCDPSession(page);
    } catch {
      this._cdpSession = null;
      return;
    }

    await this._cdpSession.send('Network.enable');

    this._cdpSession.on('Network.webSocketCreated', (params) => {
      const conn = {
        id: this.wsConnections.length + 1,
        url: params.url,
        requestId: params.requestId,
        timestamp: new Date().toISOString(),
        frames: [],
        closed: false,
      };
      this._wsMap.set(params.requestId, conn);
      this.wsConnections.push(conn);
      this.emit('ws:open', conn);
    });

    this._cdpSession.on('Network.webSocketFrameSent', (params) => {
      const conn = this._wsMap.get(params.requestId);
      if (!conn) return;
      const frame = {
        direction: 'sent',
        timestamp: new Date().toISOString(),
        opcode: params.response.opcode,
        data: this._truncateBody(params.response.payloadData),
      };
      conn.frames.push(frame);
      this.emit('ws:frame', { connection: conn, frame });
    });

    this._cdpSession.on('Network.webSocketFrameReceived', (params) => {
      const conn = this._wsMap.get(params.requestId);
      if (!conn) return;
      const frame = {
        direction: 'received',
        timestamp: new Date().toISOString(),
        opcode: params.response.opcode,
        data: this._truncateBody(params.response.payloadData),
      };
      conn.frames.push(frame);
      this.emit('ws:frame', { connection: conn, frame });
    });

    this._cdpSession.on('Network.webSocketClosed', (params) => {
      const conn = this._wsMap.get(params.requestId);
      if (conn) {
        conn.closed = true;
        this.emit('ws:close', conn);
      }
    });
  }

  getResults() {
    const apiEntries = this.httpEntries.filter(
      (e) => e.status !== null && e.status !== 0
    );
    return {
      http: apiEntries,
      websockets: this.wsConnections,
    };
  }

  async detach() {
    if (this._cdpSession) {
      try {
        await this._cdpSession.detach();
      } catch {}
      this._cdpSession = null;
    }
    this._pendingRequests.clear();
    this._wsMap.clear();
  }
}

module.exports = { NetworkInterceptor };
