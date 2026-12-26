import { MekoLocalEngine } from './meko_local_engine.mjs';

/**
 * Parse a Streamable HTTP MCP response supporting both application/json
 * and text/event-stream (SSE data: lines carrying JSON-RPC payloads).
 */
export async function parseMcpResponse(res) {
  const ct = String(res.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    const raw = await res.text();
    const blocks = raw.split(/\r?\n\r?\n/);
    let lastParsed = null;
    for (const block of blocks) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (!dataLines.length) continue;
      const payload = dataLines.join('\n').trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload);
        lastParsed = parsed;
        if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
          return parsed;
        }
      } catch {
        // Ignore non-JSON SSE keepalive or comment frames
      }
    }
    if (lastParsed !== null) return lastParsed;
    throw new Error(`Meko MCP SSE stream contained no JSON-RPC payload: ${raw.slice(0, 200)}`);
  }
  return res.json();
}

/**
 * Dual-mode Meko MCP / REST client implementing REAL Meko tool names, reply shapes,
 * and REST /api/v1/{data, error} envelopes verified against github.com/yugabyte/meko
 * (src/meko/docs/api.md, context-engine.md, cloud.md).
 *
 * - MEKO_MODE=local: uses MekoLocalEngine (node:sqlite fidelity fallback on Windows)
 * - MEKO_MODE=cloud: speaks Streamable HTTP JSON-RPC to MEKO_MCP_URL (/mcp) and REST to MEKO_API_BASE_URL (/api/v1)
 */
export class MekoClient {
  constructor(config) {
    this.config = config;
    this.mode = config.mode;
    this.local = this.mode === 'local'
      ? new MekoLocalEngine(config.localDbPath, { keepCallContents: config.keepCallContents })
      : null;
    this.rpcSeq = 1;
  }

  close() {
    if (this.local) this.local.close();
  }

  get db() {
    return this.local?.db ?? null;
  }

  /**
   * Real Meko Cloud MCP Streamable HTTP JSON-RPC call (stateless JSONResponse).
   * Matches src/meko/docs/api.md#mcp-at-mcp and cloud.md#signing-in.
   */
  async callMcpTool(toolName, args = {}) {
    if (this.mode !== 'cloud') {
      throw new Error('callMcpTool is only used in MEKO_MODE=cloud; use semantic methods in local mode.');
    }
    if (!this.config.cloudApiKey) {
      throw new Error('MEKO_API_KEY is required when MEKO_MODE=cloud. Create a key at https://cloud.mekodata.ai');
    }
    if (args.filters && (toolName === 'context_search' || toolName === 'memory_search')) {
      // Exact Meko Cloud contract (api.md#search-filters): Cloud refuses filters instead of silently ignoring them.
      return {
        error: 'filters_not_supported',
        detail: 'Meko Cloud does not support the local filters parameter; isolate end users by datapack.'
      };
    }

    const body = {
      jsonrpc: '2.0',
      id: this.rpcSeq++,
      method: 'tools/call',
      params: { name: toolName, arguments: args }
    };
    const res = await fetch(this.config.cloudMcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Authorization': `Bearer ${this.config.cloudApiKey}`,
        'X-Meko-Client': 'traillock'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      throw new Error(`Meko MCP HTTP ${res.status}: ${await res.text()}`);
    }
    const rpc = await parseMcpResponse(res);
    if (rpc.error) {
      throw new Error(`Meko MCP JSON-RPC error ${rpc.error.code}: ${rpc.error.message}`);
    }
    const contentText = rpc.result?.content?.[0]?.text;
    if (typeof contentText === 'string') {
      try { return JSON.parse(contentText); } catch { return { raw: contentText }; }
    }
    if (rpc.result?.structuredContent?.result) {
      return typeof rpc.result.structuredContent.result === 'string'
        ? JSON.parse(rpc.result.structuredContent.result)
        : rpc.result.structuredContent.result;
    }
    return rpc.result;
  }

  async callRest(method, route, payload = null) {
    if (this.mode !== 'cloud') {
      throw new Error('callRest is only used in MEKO_MODE=cloud.');
    }
    const url = `${this.config.cloudApiBaseUrl}${route.startsWith('/') ? route : '/' + route}`;
    const res = await fetch(url, {
      method,
      headers: {
        'Authorization': `Bearer ${this.config.cloudApiKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: payload !== null ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(30000)
    });
    const json = await res.json();
    if (!res.ok || json.error) {
      const code = json.error?.code || res.status;
      const msg = json.error?.message || json.error?.detail || `HTTP ${res.status}`;
      throw new Error(`Meko REST ${method} ${route} failed (${code}): ${msg}`);
    }
    return json.data ?? json;
  }

  /**
   * Matches Meko internal/cloudlink CheckMCP (10s initialize handshake, stateless).
   */
  async verifyCloudConnection() {
    if (this.mode === 'local') {
      return { ok: true, mode: 'local', server: 'MekoLocalFidelity/node-sqlite', url: this.config.localDbPath };
    }
    const res = await fetch(this.config.cloudMcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'Authorization': `Bearer ${this.config.cloudApiKey}`
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'traillock', version: '1.0.0' }
        }
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return { ok: false, status: res.status, error: await res.text() };
    const json = await parseMcpResponse(res);
    return { ok: !json.error, mode: 'cloud', serverInfo: json.result?.serverInfo ?? null, error: json.error ?? null };
  }

  async datapackCreate(args) {
    return this.mode === 'local' ? this.local.datapackCreate(args) : this.callMcpTool('datapack_create', args);
  }

  async datapackList(args) {
    return this.mode === 'local' ? this.local.datapackList(args) : this.callMcpTool('datapack_list', args);
  }

  async datapackDescribe(args) {
    return this.mode === 'local' ? this.local.datapackDescribe(args) : this.callMcpTool('datapack_describe', args);
  }

  async datapackMetrics(args) {
    return this.mode === 'local'
      ? this.local.datapackMetrics(args)
      : this.callRest('GET', `/datapacks/${encodeURIComponent(args.datapack_id)}/metrics`);
  }

  async conversationCreate(args) {
    return this.mode === 'local' ? this.local.conversationCreate(args) : this.callMcpTool('conversation_create', args);
  }

  async conversationAddMessage(args) {
    if (this.mode === 'local') return this.local.conversationAddMessage(args);
    const planArr = Array.isArray(args.plan)
      ? args.plan.map(String)
      : (args.plan ? [String(args.plan)] : undefined);
    return this.callMcpTool('conversation_add_message', {
      datapack_id: args.datapack_id,
      conversation_id: args.conversation_id,
      agent_id: args.agent_id,
      input: String(args.input ?? ''),
      output: String(args.output ?? ''),
      reasoning: args.reasoning,
      plan: planArr,
      metadata: typeof args.metadata === 'string'
        ? args.metadata
        : (args.metadata ? JSON.stringify(args.metadata) : undefined)
    });
  }

  async conversationGet(args) {
    return this.mode === 'local' ? this.local.conversationGet(args) : this.callMcpTool('conversation_get', args);
  }

  async conversationList(args) {
    return this.mode === 'local' ? this.local.conversationList(args) : this.callMcpTool('conversation_list', args);
  }

  async contextSearch(args) {
    return this.mode === 'local' ? this.local.contextSearch(args) : this.callMcpTool('context_search', args);
  }

  async memoryAdd(args) {
    if (this.mode === 'local') return this.local.memoryAdd(args);
    return this.callMcpTool('memory_add', {
      datapack_id: args.datapack_id,
      conversation_id: args.conversation_id,
      agent_id: args.agent_id,
      text: String(args.text ?? ''),
      metadata: typeof args.metadata === 'string'
        ? args.metadata
        : (args.metadata ? JSON.stringify(args.metadata) : undefined)
    });
  }

  async memorySearch(args) {
    return this.mode === 'local' ? this.local.memorySearch(args) : this.callMcpTool('memory_search', args);
  }

  async memoryGetAll(args) {
    return this.mode === 'local' ? this.local.memoryGetAll(args) : this.callMcpTool('memory_get_all', args);
  }

  async memoryPromote(args) {
    return this.mode === 'local'
      ? this.local.memoryPromote(args)
      : this.callMcpTool('memory_promote', {
          datapack_id: args.datapack_id,
          memory_ids: args.memory_ids,
          agent_id: args.agent_id,
          conversation_id: args.conversation_id
        });
  }

  async keepAsMemory(args) {
    return this.mode === 'local'
      ? this.local.keepAsMemory(args)
      : this.callRest('POST', '/keep-as-memory', {
          datapack_id: args.datapack_id,
          memory_ids: args.memory_ids
        });
  }

  async kbUploadInline(args) {
    if (this.mode === 'local') return this.local.kbUploadInline(args);
    const buf = Buffer.from(args.content, 'utf8');
    const crypto = await import('node:crypto');
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const init = await this.callMcpTool('knowledgebase_upload_document', {
      datapack_id: args.datapack_id,
      filename: args.filename,
      size: buf.length,
      content_hash: hash,
      content_head_base64: buf.subarray(0, 3072).toString('base64')
    });
    if (init.already_uploaded || !init.url) return init;
    const form = new FormData();
    for (const [k, v] of Object.entries(init.fields || {})) form.append(k, String(v));
    form.append('file', new Blob([buf], { type: args.content_type || 'text/markdown' }), args.filename);
    const up = await fetch(init.url, { method: 'POST', body: form });
    if (!up.ok) throw new Error(`KB multipart upload failed HTTP ${up.status}`);
    return init;
  }

  async kbSearch(args) {
    return this.mode === 'local' ? this.local.kbSearch(args) : this.callMcpTool('knowledgebase_search', args);
  }

  async artifactPut(args) {
    return this.mode === 'local' ? this.local.artifactPut(args) : this.callMcpTool('artifact_put', args);
  }

  async artifactGet(args) {
    return this.mode === 'local' ? this.local.artifactGet(args) : this.callMcpTool('artifact_get', args);
  }

  async listArtifacts(args) {
    return this.mode === 'local'
      ? this.local.listArtifacts(args)
      : this.callRest('GET', `/datapacks/${encodeURIComponent(args.datapack_id)}/artifacts`);
  }

  async getQuestions(args) {
    return this.mode === 'local'
      ? this.local.getQuestions(args)
      : this.callRest('GET', `/datapacks/${encodeURIComponent(args.datapack_id)}/questions?state=${encodeURIComponent(args.state || 'all')}`);
  }

  async teachQuestion(args) {
    return this.mode === 'local'
      ? this.local.teachQuestion(args)
      : this.callRest('POST', `/datapacks/${encodeURIComponent(args.datapack_id)}/questions/teach`, { key: args.key, text: args.text });
  }

  async markQuestion(args) {
    return this.mode === 'local'
      ? this.local.markQuestion(args)
      : this.callRest('POST', `/datapacks/${encodeURIComponent(args.datapack_id)}/questions/mark`, { key: args.key, state: args.state });
  }

  async getUsage(args) {
    return this.mode === 'local'
      ? this.local.getUsage(args)
      : this.callRest('GET', `/datapacks/${encodeURIComponent(args.datapack_id)}/usage`);
  }

  async getCallById(id) {
    return this.mode === 'local' ? this.local.getCallById(id) : this.callRest('GET', `/calls/${encodeURIComponent(id)}`);
  }

  async getMemoryMap(args) {
    return this.mode === 'local'
      ? this.local.getMemoryMap(args)
      : this.callRest('GET', `/datapacks/${encodeURIComponent(args.datapack_id)}/memory-map${args.q ? '?q=' + encodeURIComponent(args.q) : ''}`);
  }
}
