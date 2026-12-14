/**
 * WebSocket server for Chrome extension communication.
 *
 * Several browsers can be connected at the same time: every socket is stored in
 * a registry keyed by the connectionId the extension sends in the handshake, and
 * each tool call targets one of them (explicit id, most recently used, or the
 * single open one).
 */
import { WebSocketServer, WebSocket } from 'ws';
import { timingSafeEqual } from 'crypto';
import { logger } from './utils/logger.js';
import { getSharedTokenStore, type TokenStore } from './token-store.js';
import { getClientIpInfo, parseTrustedProxyIps } from './client-ip.js';
import { ConnectionRegistry, type ManagedConnection } from './connection-registry.js';
import { parseLabels, normalizeConnectionName } from './connection-target.js';
import type { BrowserConnectionInfo, ExtensionMessage, ExtensionResponse, ToolName } from './types.js';

/** How long the extension gets to answer a command that does not wait by itself. */
export const WS_DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Per-command answers, for the commands whose own argument may be as long as the default.
 *
 * `browser_wait` accepts 30 s and the socket gave up at exactly 30 s: a legitimate full-length wait
 * came back as `Request timed out: browser_wait`, and the released exclusivity made the browser look
 * idle while it was still busy. Each entry sits above the maximum its tool accepts, so the tool's own
 * answer always arrives first and says what happened.
 */
export const WS_MESSAGE_TIMEOUT_MS: Partial<Record<ToolName, number>> = {
  // A 30 s sleep, or a 30 s element wait, needs room to answer rather than time out.
  browser_wait: 35_000,
  browser_wait_for_element: 35_000,
  // These wait for a navigation on top of their own timeout argument.
  browser_iframe_click: 40_000,
  browser_new_tab: 40_000,
  // The passkey ceremony waits up to 20 s for the site and then talks to an authenticator.
  browser_passkey: 45_000,
};

/** The answer window for one message type. */
export function wsTimeoutFor(type: ToolName): number {
  return WS_MESSAGE_TIMEOUT_MS[type] ?? WS_DEFAULT_TIMEOUT_MS;
}

export interface WSServerOptions {
  port: number;
  host?: string;
  tokenStore?: TokenStore;
  isSetupNameReserved?: (name: string) => boolean;
  onConnection?: (ws: WebSocket, connectionId: string) => void;
  onDisconnection?: (connectionId: string) => void;
  onMessage?: (message: ExtensionResponse) => void;
}

export interface HandshakeParams {
  token: string | null;
  connectionId: string | null;
  label: string | null;
}

export interface WSServer {
  server: WebSocketServer;
  registry: ConnectionRegistry;
  getConnection(connectionId?: string): WebSocket | null;
  isPairedConnection(connectionId: string): boolean;
  listConnectionInfos(): BrowserConnectionInfo[];
  /** Send and await the extension response, targeting one connection. */
  sendTo(
    connectionId: string | undefined,
    message: ExtensionMessage,
    timeoutMs?: number,
  ): Promise<ExtensionResponse>;
  /** Back-compatible alias used by the stdio path. */
  send(message: ExtensionMessage, connectionId?: string): Promise<ExtensionResponse>;
  close(): Promise<void>;
}

/**
 * Auth is on when a static token, LAN setup or manual pairing is configured.
 * With neither, the socket stays open (LAN / ssh-tunnel compatibility).
 */
export function isAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.BROWSER_WS_TOKEN || env.AGENT_BROWSER_SETUP_FILE?.trim()) || env.BROWSER_ALLOW_PAIRING === 'true';
}

export function parseHandshakeParams(reqUrl: string, hostHeader?: string): HandshakeParams {
  try {
    const url = new URL(reqUrl || '/', `http://${hostHeader || 'localhost'}`);
    return {
      token: url.searchParams.get('token'),
      connectionId: url.searchParams.get('connectionId'),
      label: url.searchParams.get('label'),
    };
  } catch {
    return { token: null, connectionId: null, label: null };
  }
}

/** Constant-time compare so the shared token does not leak through timing. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function isAuthorizedToken(
  token: string | null,
  tokenStore: TokenStore,
  env: NodeJS.ProcessEnv = process.env,
  connectionId?: string | null,
): boolean {
  if (!token) return false;
  const staticToken = env.BROWSER_WS_TOKEN || '';
  if (staticToken && safeEqual(token, staticToken)) return true;
  return tokenStore.isValid(token, connectionId);
}

/**
 * Create a WebSocket server for extension communication.
 */
export function createWSServer(options: WSServerOptions): WSServer {
  const { port, onConnection, onDisconnection, onMessage } = options;
  const tokenStore = options.tokenStore ?? getSharedTokenStore();
  const connectionLabels = parseLabels(process.env.AGENT_BROWSER_CONNECTION_LABELS);
  const registry = new ConnectionRegistry();
  const pairedSockets = new WeakSet<WebSocket>();
  const trustedProxyIps = parseTrustedProxyIps(process.env.BROWSER_TRUSTED_PROXY_IPS);
  const pendingRequests = new Map<string, {
    connectionId: string;
    ws: WebSocket;
    resolve: (response: ExtensionResponse) => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
  }>();

  function rejectPendingSocket(ws: WebSocket, reason: string): void {
    for (const [id, pending] of pendingRequests) {
      if (pending.ws !== ws) continue;
      clearTimeout(pending.timeout);
      pendingRequests.delete(id);
      pending.reject(new Error(reason));
    }
  }

  // SECURITY: this used to listen on 0.0.0.0 with no auth and no origin check —
  // anyone on the LAN could impersonate the extension and pilot the browser.
  // Now: loopback by default, and a token (static BROWSER_WS_TOKEN or one issued
  // by the pairing page) is required whenever auth is enabled.
  const host = options.host || process.env.BROWSER_WS_HOST || '127.0.0.1';

  function isReservedName(name: string | null): boolean {
    if (!name?.trim()) return false;
    return tokenStore.isBoundName(name) || !!options.isSetupNameReserved?.(name) ||
      Object.entries(connectionLabels).some(([id, alias]) =>
        normalizeConnectionName(alias) === normalizeConnectionName(name) && !!tokenStore.getBoundIdentity(id));
  }

  function authorize(params: HandshakeParams): boolean {
    const identity = boundIdentity(params);
    if (identity) {
      return !!params.token && safeEqual(identity.token, params.token) &&
        tokenStore.isValid(params.token, params.connectionId);
    }
    if (isReservedName(params.connectionId) || isReservedName(params.label)) return false;
    if (!isAuthEnabled()) return true;
    return isAuthorizedToken(params.token, tokenStore, process.env, params.connectionId);
  }

  function boundIdentity(params: HandshakeParams) {
    const id = params.connectionId?.trim();
    return id ? tokenStore.getBoundIdentity(id) : undefined;
  }

  const server = new WebSocketServer({
    port,
    host,
    // Reject at the HANDSHAKE (401), not after accepting: a connection without
    // a valid token never opens, so the client cannot mistake it for a live one.
    verifyClient: (info, done) => {
      const params = parseHandshakeParams(
        info.req.url || '/',
        info.req.headers.host || 'localhost',
      );
      if (authorize(params)) return done(true);
      logger.warn('Handshake rejected: missing or invalid token');
      return done(false, 401, 'unauthorized');
    },
  });

  logger.info(
    `WebSocket server listening on ws://${host}:${port}${
      isAuthEnabled() ? ' (token required)' : ' (NO TOKEN)'
    }`,
  );

  server.on('connection', (ws, req) => {
    const params = parseHandshakeParams(req.url || '/', req.headers.host || 'localhost');

    // Defense in depth: verifyClient already gated the upgrade, but a proxy that
    // replays or a future refactor must not turn the socket into a live session.
    if (!authorize(params)) {
      logger.warn('Connection rejected: missing or invalid token');
      ws.close(4401, 'unauthorized');
      return;
    }

    let connectionId = params.connectionId?.trim();
    if (!connectionId) {
      do {
        connectionId = registry.nextAnonymousId();
      } while (isReservedName(connectionId) || registry.get(connectionId));
    }
    if (boundIdentity(params) && /^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin ?? '')) {
      pairedSockets.add(ws);
    }
    const { added, replaced } = registry.add({
      connectionId,
      ws,
      label: boundIdentity(params)?.label ?? (params.label?.trim() || undefined),
      ...getClientIpInfo(req, trustedProxyIps, process.env.BROWSER_TRUST_PROXY === 'true' && isAuthEnabled()),
      userAgent: req.headers['user-agent'],
    });

    if (replaced) {
      rejectPendingSocket(replaced.ws, 'Extension connection replaced');
      logger.warn(
        `Connection ${connectionId} reconnected: closing stale socket (was open for ${Math.round(
          (Date.now() - replaced.connectedAt) / 1000,
        )}s)`,
      );
      try {
        replaced.ws.close(1000, 'Replaced by newer connection with the same id');
      } catch {
        // the stale socket is already gone; the registry entry is replaced anyway
      }
    }

    logger.info(
      `Extension connected (${connectionId})${added.label ? ` label=${added.label}` : ''} — ${
        registry.openIds().length
      } connection(s) active`,
    );
    onConnection?.(ws, connectionId);

    ws.on('message', (data) => {
      // A reconnect may leave buffered frames on its predecessor's socket.
      if (registry.get(connectionId)?.ws !== ws) return;
      registry.touch(connectionId);
      try {
        const dataStr = data.toString();

        const rawMessage = JSON.parse(dataStr);
        if ((rawMessage as { type?: string })?.type === 'heartbeat') {
          logger.debug('[WS] Heartbeat received');
          return;
        }

        const message = rawMessage as ExtensionResponse;

        // Handle response to a pending request
        if (message.id && pendingRequests.has(message.id)) {
          const pending = pendingRequests.get(message.id)!;
          if (pending.ws !== ws || pending.connectionId !== connectionId) {
            logger.warn('[WS] Ignoring response from a different connection');
            return;
          }
          logger.info('[WS] Found matching pending request, resolving');
          clearTimeout(pending.timeout);
          pendingRequests.delete(message.id);
          pending.resolve(message);
        } else {
          logger.warn('[WS] No matching pending request for response');
        }

        onMessage?.(message);
      } catch {
        logger.error('Failed to parse WebSocket message');
      }
    });

    ws.on('close', () => {
      rejectPendingSocket(ws, 'Extension disconnected');
      if (registry.remove(connectionId, ws)) {
        logger.info(`Extension disconnected (${connectionId})`);
        onDisconnection?.(connectionId);
      } else {
        logger.debug(`Stale socket closed for ${connectionId}, registry kept`);
      }
    });

    ws.on('error', (err) => {
      logger.error('WebSocket error', err);
    });
  });

  server.on('error', (err) => {
    logger.error('WebSocket server error', err);
  });

  function targetSocket(connectionId?: string): { ws: WebSocket; connectionId: string } | null {
    const resolved = registry.resolve(connectionId);
    if (!resolved.ok) return null;
    const conn = registry.get(resolved.connectionId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return null;
    return { ws: conn.ws, connectionId: resolved.connectionId };
  }

  function resolutionError(connectionId?: string): Error {
    const resolved = registry.resolve(connectionId);
    if (resolved.ok) return new Error('No extension connected');
    const ids = resolved.openIds.join(', ');
    // An explicit id that cannot be targeted always deserves the list hint.
    if (connectionId) {
      return new Error(
        `No browser connection with id "${connectionId}" (open: ${ids || 'none'}). Call browser_list_connections to see the current ones.`,
      );
    }
    switch (resolved.reason) {
      case 'ambiguous':
        return new Error(
          `Multiple browser connections open (${ids}); pass the "connection" argument. Call browser_list_connections to see them.`,
        );
      default:
        return new Error('No extension connected');
    }
  }

  function sendTo(
    connectionId: string | undefined,
    message: ExtensionMessage,
    timeoutMs = wsTimeoutFor(message.type),
  ): Promise<ExtensionResponse> {
    return new Promise((resolve, reject) => {
      const target = targetSocket(connectionId);
      if (!target) {
        reject(resolutionError(connectionId));
        return;
      }
      if (pendingRequests.has(message.id)) {
        reject(new Error('Request id is already pending'));
        return;
      }

      logger.info(
        `[WS] Sending message id: ${message.id}, type: ${message.type} -> ${target.connectionId}`,
      );

      const timeout = setTimeout(() => {
        logger.error(`[WS] TIMEOUT for id: ${message.id}, type: ${message.type}`);
        pendingRequests.delete(message.id);
        reject(new Error(`Request timed out: ${message.type}`));
      }, timeoutMs);

      pendingRequests.set(message.id, { connectionId: target.connectionId, ws: target.ws, resolve, reject, timeout });
      registry.markUsed(target.connectionId);
      registry.touch(target.connectionId);

      const jsonStr = JSON.stringify(message);
      target.ws.send(jsonStr);
    });
  }

  return {
    server,
    registry,

    isPairedConnection(connectionId) {
      const target = targetSocket(connectionId);
      return target !== null && pairedSockets.has(target.ws);
    },

    getConnection(connectionId?: string) {
      return targetSocket(connectionId)?.ws ?? null;
    },

    listConnectionInfos() {
      return registry.list();
    },

    sendTo,

    send(message: ExtensionMessage, connectionId?: string) {
      return sendTo(connectionId, message);
    },

    /**
     * Gracefully close the server.
     *
     * Waits for pending requests to complete (up to timeout) before
     * forcibly closing every connection.
     */
    async close(): Promise<void> {
      logger.info(`[WS] Closing server, ${pendingRequests.size} pending requests`);

      // If there are pending requests, wait for them (up to 5s)
      if (pendingRequests.size > 0) {
        const pendingPromises = Array.from(pendingRequests.entries()).map(
          ([, pending]) =>
            new Promise<void>((resolve) => {
              // Wrap the original resolve/reject to also resolve our wait
              const originalResolve = pending.resolve;
              const originalReject = pending.reject;

              pending.resolve = (response) => {
                originalResolve(response);
                resolve();
              };
              pending.reject = (error) => {
                originalReject(error);
                resolve();
              };
            })
        );

        // Wait for all pending requests or timeout after 5s
        await Promise.race([
          Promise.all(pendingPromises),
          new Promise<void>((resolve) => setTimeout(resolve, 5000)),
        ]);

        logger.info(`[WS] Graceful wait complete, ${pendingRequests.size} requests remaining`);
      }

      // Clear any remaining pending requests
      for (const [id, pending] of pendingRequests) {
        clearTimeout(pending.timeout);
        pending.reject(new Error('Server closing'));
        pendingRequests.delete(id);
      }

      // Close every live connection
      const sockets: ManagedConnection[] = registry.all();
      for (const conn of sockets) {
        conn.ws.close();
      }
      pendingRequests.clear();

      // Close server
      return new Promise((resolve) => {
        server.close(() => {
          logger.info('WebSocket server closed');
          resolve();
        });
      });
    },
  };
}
