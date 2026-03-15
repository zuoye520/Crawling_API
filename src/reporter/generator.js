const fs = require('fs');
const path = require('path');

class ReportGenerator {
  constructor(outputDir) {
    this.outputDir = outputDir;
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }
  }

  generate(analyzed, siteContext) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const jsonPath = path.join(this.outputDir, `api_report_${timestamp}.json`);
    const mdPath = path.join(this.outputDir, `api_report_${timestamp}.md`);

    const jsonReport = this._buildJsonReport(analyzed, siteContext);
    fs.writeFileSync(jsonPath, JSON.stringify(jsonReport, null, 2));

    const mdReport = this._buildMarkdownReport(analyzed, siteContext);
    fs.writeFileSync(mdPath, mdReport);

    let apiMdPath = null;
    let apiJsonPath = null;
    const apiOnly = this._getApiOnlyEndpoints(analyzed, siteContext);
    if (apiOnly.http.length > 0 || apiOnly.websockets.length > 0 || apiOnly.graphql.length > 0 || apiOnly.sse.length > 0) {
      apiMdPath = path.join(this.outputDir, `api_interfaces_${timestamp}.md`);
      apiJsonPath = path.join(this.outputDir, `api_interfaces_${timestamp}.json`);
      fs.writeFileSync(apiMdPath, this._buildApiInterfacesMarkdown(apiOnly, siteContext));
      fs.writeFileSync(apiJsonPath, JSON.stringify({ meta: { targetUrl: siteContext.url, siteTitle: siteContext.title, generatedAt: new Date().toISOString() }, apiInterfaces: apiOnly }, null, 2));
    }

    return { jsonPath, mdPath, apiInterfacesMdPath: apiMdPath, apiInterfacesJsonPath: apiJsonPath };
  }

  _isStaticUrl(urlPattern) {
    if (!urlPattern) return true;
    const u = urlPattern.toLowerCase();
    if (u.includes('/_next/static/')) return true;
    if (u.includes('/cdn-cgi/')) return true;
    if (/\.(js|css|wasm|map|woff2?|ttf|ico|png|jpg|jpeg|gif|svg)(\?|$)/i.test(u)) return true;
    if (u.endsWith('/_buildmanifest.js') || u.endsWith('/_ssgmanifest.js')) return true;
    return false;
  }

  _isApiLikePath(urlPattern, siteOrigin) {
    if (!urlPattern) return false;
    const hasApiPath = /\/api\/|\/api$|\/graphql|\/v1\/|\/v2\/|\/v3\/|\/rest\//i.test(urlPattern);
    try {
      const u = new URL(urlPattern);
      if (u.origin === siteOrigin) {
        if (u.pathname === '/' || u.pathname === '') return false;
        if (hasApiPath) return true;
        return !this._isStaticUrl(urlPattern);
      }
      return hasApiPath && !this._isStaticUrl(urlPattern);
    } catch {
      return false;
    }
  }

  _getApiOnlyEndpoints(analyzed, siteContext) {
    let siteOrigin = '';
    try {
      siteOrigin = new URL(siteContext.url).origin;
    } catch {}
    const http = (analyzed.rest || []).filter((e) => this._isApiLikePath(e.urlPattern, siteOrigin));
    const graphql = analyzed.graphql || [];
    const sse = analyzed.sse || [];
    const websockets = analyzed.websockets || [];
    const inferred = (analyzed.inferredFromJs || []).filter((e) => e.type === 'http' && e.url && /\/api\/|\/api$/.test(e.url) && !this._isStaticUrl(e.url));
    return { http, graphql, sse, websockets, inferred };
  }

  _buildApiInterfacesMarkdown(apiOnly, siteContext) {
    const lines = [];
    lines.push(`# API 接口报告`);
    lines.push('');
    lines.push(`| 项目 | 值 |`);
    lines.push(`|------|-----|`);
    lines.push(`| 目标站点 | ${siteContext.url} |`);
    lines.push(`| 站点标题 | ${siteContext.title || 'N/A'} |`);
    lines.push(`| 生成时间 | ${new Date().toISOString()} |`);
    lines.push('');
    lines.push(`## HTTP API 接口`);
    lines.push('');
    if (apiOnly.http.length === 0) {
      lines.push('（本次抓包未发现符合筛选条件的 HTTP API，或仅发现静态资源）');
      lines.push('');
    } else {
      lines.push(`| # | 方法 | 接口地址 | 状态码 | 调用次数 | 认证 |`);
      lines.push(`|---|------|----------|--------|----------|------|`);
      apiOnly.http.forEach((ep, i) => {
        lines.push(`| ${i + 1} | ${ep.method} | \`${ep.urlPattern}\` | ${(ep.statusCodes || []).join(', ') || '-'} | ${ep.callCount || 0} | ${ep.authType || '无'} |`);
      });
      lines.push('');
      lines.push(`### 接口详情`);
      lines.push('');
      apiOnly.http.forEach((ep, i) => {
        lines.push(`#### ${i + 1}. ${ep.method} \`${ep.urlPattern}\``);
        lines.push('');
        if (ep.aiAnalysis?.purpose) lines.push(`**用途:** ${ep.aiAnalysis.purpose}`);
        if (ep.aiAnalysis?.category) lines.push(`**类别:** ${ep.aiAnalysis.category}`);
        if (ep.requestSchema) lines.push(`**请求结构:** 见 JSON 报告 rawSamples`);
        if (ep.responseSchema) lines.push(`**响应结构:** 见 JSON 报告 rawSamples`);
        lines.push('');
      });
    }
    if (apiOnly.graphql.length > 0) {
      lines.push(`## GraphQL 接口`);
      lines.push('');
      apiOnly.graphql.forEach((ep, i) => {
        lines.push(`- ${i + 1}. \`${ep.urlPattern}\` ${ep.aiAnalysis?.purpose ? `— ${ep.aiAnalysis.purpose}` : ''}`);
      });
      lines.push('');
    }
    if (apiOnly.sse.length > 0) {
      lines.push(`## SSE 接口`);
      lines.push('');
      apiOnly.sse.forEach((ep, i) => {
        lines.push(`- ${i + 1}. \`${ep.urlPattern}\` ${ep.aiAnalysis?.purpose ? `— ${ep.aiAnalysis.purpose}` : ''}`);
      });
      lines.push('');
    }
    if (apiOnly.websockets.length > 0) {
      lines.push(`## WebSocket 接口`);
      lines.push('');
      apiOnly.websockets.forEach((ws, i) => {
        lines.push(`- ${i + 1}. \`${ws.urlPattern}\` ${ws.aiAnalysis?.purpose ? `— ${ws.aiAnalysis.purpose}` : ''}`);
      });
      lines.push('');
    }
    if (apiOnly.inferred && apiOnly.inferred.length > 0) {
      lines.push(`## 从 JS 中推断的 API 基地址`);
      lines.push('');
      apiOnly.inferred.forEach((e, i) => {
        lines.push(`- \`${e.url}\``);
      });
    }
    return lines.join('\n');
  }

  _buildJsonReport(analyzed, siteContext) {
    return {
      meta: {
        generatedAt: new Date().toISOString(),
        tool: 'api-reverse-engineer',
        targetUrl: siteContext.url,
        siteTitle: siteContext.title,
        pagesVisited: siteContext.pagesVisited,
        crawlDuration: siteContext.duration,
      },
      summary: analyzed.summary,
      endpoints: {
        rest: analyzed.rest.map((e) => this._stripSamples(e)),
        graphql: analyzed.graphql.map((e) => this._stripSamples(e)),
        sse: analyzed.sse.map((e) => this._stripSamples(e)),
        websockets: analyzed.websockets.map((e) => this._stripWsSamples(e)),
        inferredFromJs: analyzed.inferredFromJs || [],
      },
      rawSamples: {
        rest: analyzed.rest,
        graphql: analyzed.graphql,
        sse: analyzed.sse,
        websockets: analyzed.websockets,
      },
    };
  }

  _stripSamples(endpoint) {
    const { samples, ...rest } = endpoint;
    return rest;
  }

  _stripWsSamples(endpoint) {
    const { sentSamples, receivedSamples, ...rest } = endpoint;
    return rest;
  }

  _buildMarkdownReport(analyzed, siteContext) {
    const lines = [];
    const s = analyzed.summary;

    lines.push(`# API Reverse Engineering Report`);
    lines.push('');
    lines.push(`## Site Information`);
    lines.push('');
    lines.push(`| Field | Value |`);
    lines.push(`|-------|-------|`);
    lines.push(`| Target URL | ${siteContext.url} |`);
    lines.push(`| Site Title | ${siteContext.title || 'N/A'} |`);
    lines.push(`| Pages Visited | ${siteContext.pagesVisited || 0} |`);
    lines.push(`| Crawl Duration | ${siteContext.duration || 'N/A'} |`);
    lines.push(`| Generated At | ${new Date().toISOString()} |`);
    lines.push('');

    lines.push(`## Summary`);
    lines.push('');
    lines.push(`| Type | Unique Endpoints | Total Captured |`);
    lines.push(`|------|-----------------|----------------|`);
    lines.push(`| REST API | ${s.uniqueRestEndpoints} | ${s.totalHttpCaptured} |`);
    lines.push(`| GraphQL | ${s.uniqueGraphQLEndpoints} | - |`);
    lines.push(`| SSE | ${s.uniqueSSEEndpoints} | - |`);
    lines.push(`| WebSocket | ${s.uniqueWsEndpoints} | ${s.totalWsCaptured} |`);
    if (analyzed.inferredFromJs && analyzed.inferredFromJs.length > 0) {
      lines.push(`| Inferred from JS chunks | ${analyzed.inferredFromJs.length} | - |`);
    }
    lines.push('');

    if (analyzed.inferredFromJs && analyzed.inferredFromJs.length > 0) {
      lines.push(`## Endpoints Inferred from JS Chunks`);
      lines.push('');
      lines.push('These URLs were extracted from `_next/static/chunks/*.js` via static analysis (fetch/axios/WebSocket patterns).');
      lines.push('');
      const httpInferred = analyzed.inferredFromJs.filter((e) => e.type === 'http');
      const wsInferred = analyzed.inferredFromJs.filter((e) => e.type === 'websocket');
      if (httpInferred.length > 0) {
        lines.push(`| # | URL | Found in chunks |`);
        lines.push(`|---|-----|----------------|`);
        httpInferred.forEach((e, i) => {
          lines.push(`| ${i + 1} | \`${this._truncate(e.url, 70)}\` | ${e.sources || 1} |`);
        });
        lines.push('');
      }
      if (wsInferred.length > 0) {
        lines.push(`### WebSocket URLs from JS`);
        lines.push('');
        wsInferred.forEach((e, i) => {
          lines.push(`- \`${e.url}\` (chunks: ${e.sources || 1})`);
        });
        lines.push('');
      }
      lines.push('---');
      lines.push('');
    }

    if (analyzed.rest.length > 0) {
      lines.push(`## REST API Endpoints`);
      lines.push('');
      lines.push(`| # | Method | URL Pattern | Purpose | Auth | Calls |`);
      lines.push(`|---|--------|-------------|---------|------|-------|`);
      analyzed.rest.forEach((ep, i) => {
        const purpose = ep.aiAnalysis?.purpose || 'N/A';
        lines.push(
          `| ${i + 1} | ${ep.method} | \`${this._truncate(ep.urlPattern, 60)}\` | ${this._truncate(purpose, 50)} | ${ep.authType || 'None'} | ${ep.callCount} |`
        );
      });
      lines.push('');

      lines.push(`### REST API Details`);
      lines.push('');
      analyzed.rest.forEach((ep, i) => {
        lines.push(`#### ${i + 1}. ${ep.method} \`${ep.urlPattern}\``);
        lines.push('');
        if (ep.aiAnalysis) {
          lines.push(`**Purpose:** ${ep.aiAnalysis.purpose || 'N/A'}`);
          lines.push('');
          lines.push(`**Category:** ${ep.aiAnalysis.category || 'N/A'}`);
          lines.push('');
          if (ep.aiAnalysis.parameters && Object.keys(ep.aiAnalysis.parameters).length > 0) {
            lines.push(`**Parameters:**`);
            for (const [k, v] of Object.entries(ep.aiAnalysis.parameters)) {
              lines.push(`- \`${k}\`: ${v}`);
            }
            lines.push('');
          }
          if (ep.aiAnalysis.responseFields && Object.keys(ep.aiAnalysis.responseFields).length > 0) {
            lines.push(`**Response Fields:**`);
            for (const [k, v] of Object.entries(ep.aiAnalysis.responseFields)) {
              lines.push(`- \`${k}\`: ${v}`);
            }
            lines.push('');
          }
          if (ep.aiAnalysis.notes) {
            lines.push(`**Notes:** ${ep.aiAnalysis.notes}`);
            lines.push('');
          }
        }
        lines.push(`**Status Codes:** ${ep.statusCodes?.join(', ') || 'N/A'}`);
        lines.push('');
        lines.push('---');
        lines.push('');
      });
    }

    if (analyzed.graphql.length > 0) {
      lines.push(`## GraphQL Endpoints`);
      lines.push('');
      analyzed.graphql.forEach((ep, i) => {
        lines.push(`#### ${i + 1}. \`${ep.urlPattern}\``);
        lines.push('');
        if (ep.aiAnalysis) {
          lines.push(`**Purpose:** ${ep.aiAnalysis.purpose || 'N/A'}`);
          lines.push('');
        }
        lines.push('---');
        lines.push('');
      });
    }

    if (analyzed.sse.length > 0) {
      lines.push(`## SSE (Server-Sent Events) Endpoints`);
      lines.push('');
      analyzed.sse.forEach((ep, i) => {
        lines.push(`#### ${i + 1}. \`${ep.urlPattern}\``);
        lines.push('');
        if (ep.aiAnalysis) {
          lines.push(`**Purpose:** ${ep.aiAnalysis.purpose || 'N/A'}`);
          lines.push('');
        }
        lines.push('---');
        lines.push('');
      });
    }

    if (analyzed.websockets.length > 0) {
      lines.push(`## WebSocket Endpoints`);
      lines.push('');
      lines.push(`| # | URL | Purpose | Connections | Frames Sent | Frames Received |`);
      lines.push(`|---|-----|---------|-------------|-------------|-----------------|`);
      analyzed.websockets.forEach((ws, i) => {
        const purpose = ws.aiAnalysis?.purpose || 'N/A';
        lines.push(
          `| ${i + 1} | \`${this._truncate(ws.urlPattern, 50)}\` | ${this._truncate(purpose, 40)} | ${ws.connectionCount} | ${ws.totalFramesSent} | ${ws.totalFramesReceived} |`
        );
      });
      lines.push('');

      lines.push(`### WebSocket Details`);
      lines.push('');
      analyzed.websockets.forEach((ws, i) => {
        lines.push(`#### ${i + 1}. \`${ws.urlPattern}\``);
        lines.push('');
        if (ws.aiAnalysis) {
          lines.push(`**Purpose:** ${ws.aiAnalysis.purpose || 'N/A'}`);
          lines.push('');
          lines.push(`**Category:** ${ws.aiAnalysis.category || 'N/A'}`);
          lines.push('');
          if (ws.aiAnalysis.protocol) {
            lines.push(`**Protocol:** ${ws.aiAnalysis.protocol}`);
            lines.push('');
          }
          if (ws.aiAnalysis.channels?.length > 0) {
            lines.push(`**Channels:** ${ws.aiAnalysis.channels.join(', ')}`);
            lines.push('');
          }
          if (ws.aiAnalysis.messageTypes && Object.keys(ws.aiAnalysis.messageTypes).length > 0) {
            lines.push(`**Message Types:**`);
            for (const [k, v] of Object.entries(ws.aiAnalysis.messageTypes)) {
              lines.push(`- \`${k}\`: ${v}`);
            }
            lines.push('');
          }
          if (ws.aiAnalysis.notes) {
            lines.push(`**Notes:** ${ws.aiAnalysis.notes}`);
            lines.push('');
          }
        }
        lines.push(`**Connections:** ${ws.connectionCount} | **Sent:** ${ws.totalFramesSent} frames | **Received:** ${ws.totalFramesReceived} frames`);
        lines.push('');
        lines.push('---');
        lines.push('');
      });
    }

    const authTypes = new Set();
    analyzed.rest.forEach((e) => { if (e.authType && e.authType !== 'None detected') authTypes.add(e.authType); });
    analyzed.websockets.forEach((e) => { if (e.aiAnalysis?.authRequired) authTypes.add('WebSocket Auth'); });

    if (authTypes.size > 0) {
      lines.push(`## Authentication`);
      lines.push('');
      lines.push(`Detected authentication methods:`);
      [...authTypes].forEach((a) => lines.push(`- ${a}`));
      lines.push('');
    }

    return lines.join('\n');
  }

  _truncate(str, maxLen) {
    if (!str) return '';
    return str.length > maxLen ? str.slice(0, maxLen - 3) + '...' : str;
  }
}

module.exports = { ReportGenerator };
