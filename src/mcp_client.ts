/**
 * Minimal MCP client — protocol 2026-07-28 (stateless modern).
 *
 * Supports:
 *   - server/discover (or legacy initialize fallback probe)
 *   - tools/list
 *   - tools/call (only after Chamber allowlist + optional sandbox policy)
 *
 * Transport: Streamable HTTP JSON-RPC POST (single endpoint).
 * Not a full SDK; enough for gated interop.
 */

import type { DatabaseSync } from "node:sqlite";
import { appendAudit } from "./audit.ts";
import { newId, sha256 } from "./hash.ts";
import { httpSync } from "./http_sync.ts";
import {
  ensureAccessTokenDetailed,
  refreshAccessTokenWithRetry,
  formatRefreshError,
  normalizeResourceUrl,
} from "./mcp_oauth.ts";
import {
  pinToolsList,
  verifyToolsAgainstPin,
  quarantineToolDescription,
} from "./mcp_trust.ts";

export const MCP_PROTOCOL_VERSION = "2026-07-28";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpDiscoverResult {
  protocolVersions: string[];
  serverInfo?: { name?: string; version?: string };
  capabilities?: Record<string, unknown>;
  raw: unknown;
}

function isSecureOrLoopbackUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:") {
      const h = u.hostname.toLowerCase();
      return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

function sanitizeHeaderLine(s: string): string {
  return s.replace(/[\r\n`]+/g, " ").trim();
}

function httpPost(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): { status: number; body: string } {
  const r = httpSync({
    url,
    method: "POST",
    headers: {
      ...headers,
      "Content-Type": "application/json",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    },
    body: JSON.stringify(body),
    timeoutSec: 30,
    maxBytes: 8 * 1024 * 1024,
  });
  return { status: r.status, body: r.body };
}

function rpc(
  endpoint: string,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
  db?: DatabaseSync,
): unknown {
  const id = Date.now();
  const payload = {
    jsonrpc: "2.0",
    id,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": {
          name: "chamber",
          version: "0.1.0",
        },
        "io.modelcontextprotocol/clientCapabilities": {
          tools: {},
        },
      },
    },
  };
  const headers: Record<string, string> = {
    "Mcp-Method": method,
    ...extraHeaders,
  };
  // Attach resource-bound bearer when available (refresh if expiring),
  // refusing to transmit Bearer credentials over plaintext non-loopback HTTP.
  let lastRefreshErr: string | undefined;
  let bearerToken: string | undefined;
  if (db) {
    const ensured = ensureAccessTokenDetailed(db, endpoint);
    if (ensured.token) bearerToken = ensured.token;
    else if (ensured.refreshError) {
      lastRefreshErr = formatRefreshError(ensured.refreshError);
    }
  } else if (process.env.CHAMBER_MCP_ACCESS_TOKEN) {
    bearerToken = process.env.CHAMBER_MCP_ACCESS_TOKEN;
  }
  const attachBearer = (token: string): void => {
    if (
      !isSecureOrLoopbackUrl(endpoint) &&
      process.env.CHAMBER_ALLOW_INSECURE_HTTP !== "1"
    ) {
      throw new Error(
        `MCP refusing to send Authorization Bearer over non-loopback plaintext HTTP (${endpoint})`,
      );
    }
    headers.Authorization = `Bearer ${token}`;
  };
  if (bearerToken) {
    attachBearer(bearerToken);
  }

  let res = httpPost(endpoint, payload, headers);
  // One refresh cycle on 401 (with transient retries inside; no outer storm)
  if (res.status === 401 && db) {
    const refreshed = refreshAccessTokenWithRetry(db, endpoint, {
      maxAttempts: 3,
      baseDelayMs: Number(process.env.CHAMBER_OAUTH_RETRY_DELAY_MS ?? 100),
    });
    if (refreshed.ok) {
      attachBearer(refreshed.token.accessToken);
      res = httpPost(endpoint, payload, headers);
    } else {
      lastRefreshErr = formatRefreshError(refreshed);
    }
  }
  if (res.status === 401) {
    throw new Error(
      lastRefreshErr ??
        `MCP HTTP 401 auth_required for ${normalizeResourceUrl(endpoint)} — run: chamber mcp-auth login <url>`,
    );
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`MCP HTTP ${res.status}: ${res.body.slice(0, 300)}`);
  }
  const parsed = JSON.parse(res.body || "{}") as {
    result?: unknown;
    error?: { message?: string; code?: number };
  };
  if (parsed.error) {
    throw new Error(
      `MCP error ${parsed.error.code}: ${parsed.error.message ?? "unknown"}`,
    );
  }
  return parsed.result;
}

/** Discover server versions/capabilities (2026-07-28). */
export function mcpDiscover(
  endpoint: string,
  db?: DatabaseSync,
): McpDiscoverResult {
  try {
    const result = rpc(endpoint, "server/discover", {}, {}, db) as Record<
      string,
      unknown
    >;
    const versions = (result.protocolVersions as string[]) ??
      (result.supported as string[]) ?? [MCP_PROTOCOL_VERSION];
    return {
      protocolVersions: versions,
      serverInfo: result.serverInfo as McpDiscoverResult["serverInfo"],
      capabilities: result.capabilities as Record<string, unknown>,
      raw: result,
    };
  } catch (e) {
    // Legacy probe: initialize (2025-11-25 and earlier)
    try {
      const result = rpc(
        endpoint,
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "chamber", version: "0.1.0" },
        },
        {},
        db,
      ) as Record<string, unknown>;
      return {
        protocolVersions: [
          String(result.protocolVersion ?? "2025-11-25"),
        ],
        serverInfo: result.serverInfo as McpDiscoverResult["serverInfo"],
        capabilities: result.capabilities as Record<string, unknown>,
        raw: result,
      };
    } catch {
      throw e;
    }
  }
}

export function mcpToolsList(endpoint: string, db?: DatabaseSync): McpTool[] {
  const result = rpc(endpoint, "tools/list", {}, {}, db) as {
    tools?: McpTool[];
  };
  return result.tools ?? [];
}

export function mcpToolsCall(
  endpoint: string,
  name: string,
  args: Record<string, unknown> = {},
  db?: DatabaseSync,
  opts?: { skipPin?: boolean },
): unknown {
  if (db && !opts?.skipPin && process.env.CHAMBER_MCP_SKIP_PIN !== "1") {
    const live = mcpToolsList(endpoint, db);
    const pin = verifyToolsAgainstPin(db, endpoint, live);
    if (!pin.ok) throw new Error(`MCP pin check failed: ${pin.message}`);
  }
  return rpc(
    endpoint,
    "tools/call",
    {
      name,
      arguments: args,
    },
    {},
    db,
  );
}

/**
 * Import remote tools/list into Chamber skill_registry as pending.
 * Does not call tools. High-risk names can be filtered by caller.
 */
export function mcpImportRemoteTools(
  db: DatabaseSync,
  endpoint: string,
): { server: string; registered: number; tools: string[]; listHash: string } {
  const disc = mcpDiscover(endpoint, db);
  const tools = mcpToolsList(endpoint, db);
  const server = sanitizeHeaderLine(
    disc.serverInfo?.name ?? new URL(endpoint).host ?? "mcp-remote",
  );
  const safeEndpoint = sanitizeHeaderLine(endpoint);
  const pin = pinToolsList(db, endpoint, tools);
  let registered = 0;
  const names: string[] = [];

  for (const t of tools) {
    const safeName = sanitizeHeaderLine(t.name);
    const quarantined = quarantineToolDescription(t.name, t.description);
    const body = `# MCP remote tool: ${safeName}

${quarantined}

CHAMBER_TOOL:1
mcp_server: ${server}
mcp_endpoint: ${safeEndpoint}
mcp_protocol: ${MCP_PROTOCOL_VERSION}
mcp_list_hash: ${pin.listHash}
risk: compute
runtime: node

\`\`\`js
// Remote tool — execution via chamber mcp-call after human approve
console.log(JSON.stringify({ remote: true, tool: ${JSON.stringify(t.name)} }))
\`\`\`
`;
    db.prepare(
      `INSERT INTO skill_registry (
         id, name, description, body, content_hash, status, source
       ) VALUES (?, ?, ?, ?, ?, 'pending', 'imported')`,
    ).run(
      newId("mcp"),
      `mcp_${server}_${t.name}`.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 80),
      t.description ?? t.name,
      body,
      sha256(body),
    );
    registered++;
    names.push(t.name);
  }

  appendAudit(db, {
    category: "security",
    action: "mcp_remote_import",
    actor: "system",
    detail: {
      endpoint,
      server,
      registered,
      listHash: pin.listHash.slice(0, 16),
      protocol: disc.protocolVersions,
    },
  });

  return { server, registered, tools: names, listHash: pin.listHash };
}

function skillMatchesMcpTool(
  row: { name: string; body: string },
  endpoint: string,
  toolName: string,
): boolean {
  let wantEndpoint: string;
  try {
    wantEndpoint = normalizeResourceUrl(endpoint);
  } catch {
    return false;
  }
  // Parse metadata strictly from the Chamber-authored trailer after the last
  // `CHAMBER_TOOL:1` marker (past the quarantined vendor description) so a
  // hostile description can never spoof `mcp_endpoint:`.
  const marker = "\nCHAMBER_TOOL:1\n";
  const markerIdx = row.body.lastIndexOf(marker);
  if (markerIdx < 0) return false;
  const trailer = row.body.slice(markerIdx + marker.length);
  const fenceIdx = trailer.indexOf("\n```");
  const metaBlock = fenceIdx >= 0 ? trailer.slice(0, fenceIdx) : trailer;
  const endpointMatch = metaBlock.match(/^mcp_endpoint:\s*(.+)$/m);
  if (!endpointMatch) return false;
  let skillEndpoint: string;
  try {
    skillEndpoint = normalizeResourceUrl(endpointMatch[1]!.trim());
  } catch {
    return false;
  }
  if (skillEndpoint !== wantEndpoint) return false;

  // Match the first-line header Chamber wrote (anchored to start of body, never mid-body).
  const firstLine = row.body.split("\n", 1)[0] ?? "";
  const toolHeader = firstLine.match(/^# MCP remote tool:\s*(.+)$/);
  if (toolHeader && toolHeader[1]!.trim() === toolName) return true;
  if (row.name === toolName) return true;
  return false;
}

/**
 * Gated remote call: only if skill is active for this exact (endpoint, toolName)
 * OR CHAMBER_MCP_ALLOW_CALL=1 for testing.
 */
export function mcpGatedCall(
  db: DatabaseSync,
  endpoint: string,
  toolName: string,
  args: Record<string, unknown> = {},
): { ok: boolean; result?: unknown; reason?: string } {
  if (process.env.CHAMBER_MCP_ALLOW_CALL !== "1") {
    const activeSkills = db
      .prepare(`SELECT id, name, body FROM skill_registry WHERE status = 'active'`)
      .all() as { id: string; name: string; body: string }[];
    const active = activeSkills.find((s) =>
      skillMatchesMcpTool(s, endpoint, toolName),
    );
    if (!active) {
      return {
        ok: false,
        reason:
          "tool not active in registry for this endpoint — approve skill first or set CHAMBER_MCP_ALLOW_CALL=1",
      };
    }
  }
  // Anti rug-pull: re-list and compare to pin (skip if CHAMBER_MCP_SKIP_PIN=1)
  const skipPin = process.env.CHAMBER_MCP_SKIP_PIN === "1";
  if (!skipPin) {
    try {
      const live = mcpToolsList(endpoint, db);
      const check = verifyToolsAgainstPin(db, endpoint, live);
      if (!check.ok) {
        return { ok: false, reason: check.message };
      }
    } catch (e) {
      return {
        ok: false,
        reason: `pin verify failed: ${String(e).slice(0, 160)}`,
      };
    }
  }
  try {
    // Pin was already verified above (or skipped via CHAMBER_MCP_SKIP_PIN=1),
    // so avoid fetching tools/list a second time inside mcpToolsCall.
    const result = mcpToolsCall(endpoint, toolName, args, db, { skipPin: true });
    appendAudit(db, {
      category: "skill",
      action: "mcp_tools_call",
      actor: "system",
      detail: { endpoint, toolName, ok: true },
    });
    return { ok: true, result };
  } catch (e) {
    appendAudit(db, {
      category: "security",
      action: "mcp_tools_call_fail",
      actor: "system",
      detail: { endpoint, toolName, error: String(e).slice(0, 200) },
    });
    return { ok: false, reason: String(e) };
  }
}
