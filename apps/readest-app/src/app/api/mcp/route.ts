import { serveMCP, MCPToolError } from '@/libs/mcpProtocol';
import { createSupabaseAdminClient } from '@/utils/supabase';
import { throttleSync } from '@/libs/syncThrottle';
import { authenticateMCPKey, MCP_INSTRUCTIONS, MCP_TOOLS } from '@/libs/mcp';

// The spec has servers check Origin so that a web page can't use a server
// through the browser. Here a request needs a key no browser sends by itself.

export async function POST(request: Request) {
  const supabase = createSupabaseAdminClient();
  let userId: string | null;
  try {
    userId = await authenticateMCPKey(request, supabase);
  } catch (error) {
    console.error('MCP key check failed:', error);
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Could not check the API key' } },
      { status: 500 },
    );
  }
  if (!userId) {
    return Response.json(
      { error: 'Missing or invalid Readest API key' },
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
    );
  }
  const throttled = await throttleSync(userId, 'mcp');
  if (throttled) return throttled;

  return serveMCP(request, {
    info: { name: 'readest', title: 'Readest', version: '1.0.0' },
    instructions: MCP_INSTRUCTIONS,
    tools: MCP_TOOLS.map((tool) => ({
      ...tool,
      run: async (args: unknown) => {
        try {
          return await tool.run(supabase, userId, args);
        } catch (error) {
          if (error instanceof MCPToolError) throw error;
          console.error(`MCP tool ${tool.name} failed:`, error);
          throw new MCPToolError('Readest could not read the library. Try again later.');
        }
      },
    })),
  });
}
