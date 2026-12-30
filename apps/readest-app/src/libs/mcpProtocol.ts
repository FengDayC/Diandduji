import { z } from 'zod';

/** An error whose message the model may read, to correct its call or tell the user. */
export class MCPToolError extends Error {}

interface MCPServer {
  info: { name: string; title: string; version: string };
  instructions: string;
  tools: {
    name: string;
    title: string;
    description: string;
    input: z.ZodObject;
    readOnly?: boolean;
    run: (args: unknown) => Promise<unknown>;
  }[];
}

// The MCP server (Streamable HTTP). It keeps no session and never streams, so
// each POST gets one JSON answer, and GET and DELETE get Next's 405. It speaks
// both kinds of the protocol: 2026-07-28, where every request describes itself
// in `_meta` and its headers, and the versions before it, which start with
// `initialize`.

const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18'];
const SUPPORTED = [MODERN, ...LEGACY];
const META = 'io.modelcontextprotocol';
const CAPABILITIES = { tools: {} };
// The tools change only with a deploy, and are the same for everyone.
const CACHE = { ttlMs: 60 * 60 * 1000, cacheScope: 'public' };

const messageSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const fail = (
  status: number,
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
) => Response.json({ jsonrpc: '2.0', id, error: { code, message, data } }, { status });

export async function serveMCP(request: Request, server: MCPServer, boundedBody?: string) {
  let body: unknown;
  try {
    body = boundedBody === undefined ? await request.json() : JSON.parse(boundedBody);
  } catch {
    return fail(400, null, -32700, 'Parse error');
  }
  const message = messageSchema.safeParse(body);
  if (!message.success) return fail(400, null, -32600, 'Invalid request');
  const { id, method, params = {} } = message.data;
  if (id === undefined) return new Response(null, { status: 202 });

  const meta = (params['_meta'] ?? {}) as Record<string, unknown>;
  const declared = meta[`${META}/protocolVersion`];
  const header = request.headers.get('mcp-protocol-version');
  const version = declared ?? header;
  if (declared !== undefined && declared !== header) {
    return fail(400, id, -32020, 'MCP-Protocol-Version does not match the request');
  }
  if (version !== null && !SUPPORTED.includes(version as string)) {
    return fail(400, id, -32022, 'Unsupported protocol version', {
      supported: SUPPORTED,
      requested: version,
    });
  }
  const isModern = version === MODERN;
  if (isModern) {
    if (declared === undefined || !meta[`${META}/clientCapabilities`]) {
      return fail(400, id, -32602, 'Missing protocol version or client capabilities in _meta');
    }
    if (
      request.headers.get('mcp-method') !== method ||
      (method === 'tools/call' && request.headers.get('mcp-name') !== params['name'])
    ) {
      return fail(400, id, -32020, 'Mcp-Method or Mcp-Name does not match the request');
    }
  }

  const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
  const complete = (result: Record<string, unknown>) =>
    reply({ resultType: 'complete', ...result, _meta: { [`${META}/serverInfo`]: server.info } });

  if (method === 'tools/list') {
    const tools = server.tools.map(({ name, title, description, input, readOnly = true }) => ({
      name,
      title,
      description,
      inputSchema: z.toJSONSchema(input, { io: 'input' }),
      annotations: { readOnlyHint: readOnly, openWorldHint: false },
    }));
    return complete({ tools, ...CACHE });
  }

  if (method === 'tools/call') {
    const tool = server.tools.find(({ name }) => name === params['name']);
    if (!tool) return fail(200, id, -32602, `Unknown tool: ${params['name']}`);
    const answer = (text: string, isError: boolean) =>
      complete({ content: [{ type: 'text', text }], isError });
    try {
      const result = await tool.run(params['arguments'] ?? {});
      return answer(JSON.stringify(result), false);
    } catch (error) {
      if (error instanceof MCPToolError) return answer(error.message, true);
      return answer('Could not complete the request.', true);
    }
  }

  if (isModern && method === 'server/discover') {
    return complete({
      supportedVersions: SUPPORTED,
      capabilities: CAPABILITIES,
      instructions: server.instructions,
      ...CACHE,
    });
  }

  if (!isModern && method === 'initialize') {
    const requested = params['protocolVersion'] as string;
    return reply({
      protocolVersion: LEGACY.includes(requested) ? requested : LEGACY[0],
      capabilities: CAPABILITIES,
      serverInfo: server.info,
      instructions: server.instructions,
    });
  }

  if (!isModern && method === 'ping') return reply({});

  return fail(isModern ? 404 : 200, id, -32601, `Method not found: ${method}`);
}
