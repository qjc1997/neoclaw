/**
 * NeoClaw Search MCP Server — stdio-based MCP server exposing Chinese-web search
 * via Zhipu AI's (智谱) Web Search API (`search_pro` engine).
 *
 * Why this exists: Claude Code's built-in WebSearch is US-only and weak on the
 * Chinese web (知乎 / 微信公众号 / CSDN / 博客园 / B站 / 小红书 ...). This server
 * gives NeoClaw a first-party, controllable Chinese search tool that returns
 * structured results (title, summary, url, source, publish date) optimised for
 * LLM consumption.
 *
 * Spawned by Claude Code as a child process via .mcp.json configuration
 * (registered under `mcpServers.neoclaw-search` in ~/.neoclaw/config.json).
 *
 * Environment variables:
 * - ZHIPU_API_KEY:       Zhipu open-platform API key (the `id.secret` value). REQUIRED.
 * - ZHIPU_SEARCH_ENGINE: search engine id (default: search_pro). Other mainland
 *                        options: search_std (cheaper), search_pro_sogou, search_pro_quark.
 * - ZHIPU_SEARCH_URL:    endpoint (default: https://open.bigmodel.cn/api/paas/v4/web_search).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const API_KEY = process.env['ZHIPU_API_KEY'] ?? '';
const SEARCH_ENGINE = process.env['ZHIPU_SEARCH_ENGINE'] ?? 'search_pro';
const SEARCH_URL = process.env['ZHIPU_SEARCH_URL'] ?? 'https://open.bigmodel.cn/api/paas/v4/web_search';

const VALID_RECENCY = ['oneDay', 'oneWeek', 'oneMonth', 'oneYear', 'noLimit'] as const;

interface ZhipuSearchItem {
  title?: string;
  content?: string;
  link?: string;
  media?: string;
  publish_date?: string;
  refer?: string;
}

interface ZhipuSearchResponse {
  search_result?: ZhipuSearchItem[];
  error?: { code?: string | number; message?: string };
}

function clampCount(raw: unknown): number {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return 10;
  return Math.min(50, Math.max(1, n));
}

async function zhipuWebSearch(args: Record<string, unknown>): Promise<string> {
  if (!API_KEY) {
    return 'Error: ZHIPU_API_KEY is not configured for this MCP server.';
  }
  const query = String(args['query'] ?? '').trim();
  if (!query) {
    return 'Error: `query` is required.';
  }

  const body: Record<string, unknown> = {
    search_engine: SEARCH_ENGINE,
    search_query: query,
    count: clampCount(args['count']),
  };

  const recency = args['recency_filter'] != null ? String(args['recency_filter']) : '';
  if (recency && (VALID_RECENCY as readonly string[]).includes(recency)) {
    body['search_recency_filter'] = recency;
  }
  const domain = args['domain_filter'] != null ? String(args['domain_filter']).trim() : '';
  if (domain) {
    body['search_domain_filter'] = domain;
  }

  let res: Response;
  try {
    res = await fetch(SEARCH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return `Error: request to Zhipu failed: ${(err as Error).message}`;
  }

  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 300);
    } catch {
      /* ignore */
    }
    return `Error: Zhipu returned HTTP ${res.status} ${res.statusText}${detail ? ` — ${detail}` : ''}`;
  }

  let data: ZhipuSearchResponse;
  try {
    data = (await res.json()) as ZhipuSearchResponse;
  } catch (err) {
    return `Error: could not parse Zhipu response: ${(err as Error).message}`;
  }

  if (data.error) {
    return `Error: Zhipu API error: ${data.error.code ?? ''} ${data.error.message ?? ''}`.trim();
  }

  const results = data.search_result ?? [];
  if (results.length === 0) {
    return `No results for "${query}".`;
  }

  const lines: string[] = [`Zhipu ${SEARCH_ENGINE} — ${results.length} results for "${query}":`, ''];
  results.forEach((item, i) => {
    const title = (item.title ?? '').trim() || '(no title)';
    const source = (item.media ?? '').trim();
    const date = (item.publish_date ?? '').trim();
    const meta = [source, date].filter(Boolean).join(' · ');
    lines.push(`${i + 1}. ${title}${meta ? `  [${meta}]` : ''}`);
    if (item.link) lines.push(`   ${item.link}`);
    const summary = (item.content ?? '').replace(/\s+/g, ' ').trim();
    if (summary) lines.push(`   ${summary.slice(0, 300)}`);
    lines.push('');
  });

  return lines.join('\n').trimEnd();
}

const server = new Server({ name: 'neoclaw-search', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'zhipu_web_search',
      description:
        'Search the CHINESE web via Zhipu (智谱) Web Search. Use this instead of the ' +
        'built-in WebSearch for Chinese-language queries or when the answer lives on ' +
        'Chinese sites/communities (知乎, 微信公众号, CSDN, 博客园, B站/哔哩哔哩, 小红书, ' +
        '掘金, 国内新闻, 中文产品文档). Returns ranked results with title, summary, URL, ' +
        'source site and publish date. For English/global queries, prefer the built-in WebSearch.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          query: {
            type: 'string',
            description: 'The search query. Write it in Chinese for best results.',
          },
          count: {
            type: 'number',
            description: 'Number of results to return, 1–50 (default 10).',
          },
          recency_filter: {
            type: 'string',
            enum: ['oneDay', 'oneWeek', 'oneMonth', 'oneYear', 'noLimit'],
            description: 'Restrict results by recency. Omit for no time limit.',
          },
          domain_filter: {
            type: 'string',
            description: 'Restrict results to a single domain, e.g. "zhihu.com". Omit for all sites.',
          },
        },
        required: ['query'],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  let result: string;
  switch (name) {
    case 'zhipu_web_search':
      result = await zhipuWebSearch(args ?? {});
      break;
    default:
      result = `Unknown tool: ${name}`;
  }
  return { content: [{ type: 'text', text: result }] };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('NeoClaw Search MCP server failed to start:', err);
  process.exit(1);
});
