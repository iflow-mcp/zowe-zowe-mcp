#!/usr/bin/env node

/*
 * This program and the accompanying materials are made available under the terms of the
 * Eclipse Public License v2.0 which accompanies this distribution, and is available at
 * https://www.eclipse.org/legal/epl-v20.html
 *
 * SPDX-License-Identifier: EPL-2.0
 *
 * Copyright Contributors to the Zowe Project.
 *
 */

/**
 * Zowe MCP Server entry point.
 *
 * Parses CLI arguments to determine which transport to use:
 *   --stdio   (default) Start with stdio transport
 *   --http    Start with HTTP Streamable transport
 *   --port N  Port for HTTP transport (default: 7542, Zowe MCP)
 *   --mock <dir>  Start in mock mode with the given data directory
 */

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import type {
  OpenDatasetInEditorEventData,
  OpenJobInEditorEventData,
  OpenUssFileInEditorEventData,
} from './events.js';
import { connectExtensionClient, type ExtensionClient } from './extension-client.js';
import type { CreateServerOptions, CreateServerResult, ZoweExplorerCallbacks } from './server.js';
import { createServer, getLogger, getServer, SERVER_VERSION } from './server.js';
import { startHttp } from './transports/http.js';
import { startStdio } from './transports/stdio.js';
import {
  DEFAULT_MAINFRAME_MVS_ENCODING,
  DEFAULT_MAINFRAME_USS_ENCODING,
  type EncodingOptions,
} from './zos/encoding.js';
import { createJobCardStore, type JobCardStore } from './zos/job-cards.js';

/** Response cache config from CLI or env (undefined = use server defaults). */
interface ResponseCacheConfig {
  ttlMs?: number;
  maxSizeBytes?: number;
}

interface ParsedArgs {
  transport: 'stdio' | 'http';
  port: number;
  mockDir?: string;
  subcommand?: string;
  /** Response cache: false = disabled, object = custom options, undefined = server defaults. */
  responseCache?: ResponseCacheConfig | false;
  /** Default mainframe encoding for MVS data sets (e.g. IBM-037). */
  defaultMvsEncoding?: string;
  /** Default mainframe encoding for USS files (e.g. IBM-1047). */
  defaultUssEncoding?: string;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

function applyEnvOverrides(parsed: ParsedArgs): void {
  if (!parsed.mockDir && process.env.ZOWE_MCP_MOCK_DIR) {
    parsed.mockDir = process.env.ZOWE_MCP_MOCK_DIR;
  }
  if (parsed.responseCache !== false) {
    const envTtlMinutes = process.env.ZOWE_MCP_RESPONSE_CACHE_TTL_MINUTES;
    const envTtlMsLegacy = process.env.ZOWE_MCP_RESPONSE_CACHE_TTL_MS;
    const envMax = process.env.ZOWE_MCP_RESPONSE_CACHE_MAX_BYTES;
    if (envTtlMinutes !== undefined) {
      const minutes = parseInt(envTtlMinutes, 10);
      if (!isNaN(minutes) && minutes > 0) {
        parsed.responseCache = parsed.responseCache ?? {};
        parsed.responseCache.ttlMs = minutes * 60 * 1000;
      }
    } else if (envTtlMsLegacy !== undefined) {
      const ms = parseInt(envTtlMsLegacy, 10);
      if (!isNaN(ms) && ms > 0) {
        parsed.responseCache = parsed.responseCache ?? {};
        parsed.responseCache.ttlMs = ms;
      }
    }
    if (envMax !== undefined) {
      const maxBytes = parseInt(envMax, 10);
      if (!isNaN(maxBytes) && maxBytes > 0) {
        parsed.responseCache = parsed.responseCache ?? {};
        parsed.responseCache.maxSizeBytes = maxBytes;
      }
    }
  }
}

function parseArgs(): ParsedArgs {
  const y = yargs(hideBin(process.argv))
    .parserConfiguration({ 'unknown-options-as-args': true })
    .options({
      stdio: {
        type: 'boolean',
        description: 'Use stdio transport (default)',
      },
      http: {
        type: 'boolean',
        description: 'Use HTTP streamable transport',
      },
      port: {
        type: 'number',
        description: 'Port for HTTP transport (default: 7542)',
        default: 7542,
      },
      mock: {
        type: 'string',
        description: 'Enable mock mode with data directory',
      },
    })
    .scriptName('zowe-mcp-server');

  const argv = y.parseSync();

  const transport: 'stdio' | 'http' = argv.http ? 'http' : 'stdio';
  const mockDir = argv.mock as string | undefined;
  const port = argv.port as number;

  const responseCache: ResponseCacheConfig | false | undefined = undefined;

  return {
    transport,
    port,
    mockDir,
    subcommand: undefined,
    responseCache,
  };
}

function setupExtensionEventHandlers(
  extensionClient: ExtensionClient,
  opts: any
): void {
  // Event handlers for VS Code extension integration
}

async function main(): Promise<void> {
  const parsed = parseArgs();
  applyEnvOverrides(parsed);

  const logger = getLogger();

  // Connect to VS Code extension if available
  const extensionClient = await connectExtensionClient(logger);

  let serverOptions: CreateServerOptions | undefined;
  let encodingOptionsRef: { current: EncodingOptions } | undefined;
  let responseCacheConfig: ResponseCacheConfig | false | undefined = parsed.responseCache;
  const serverRef = { current: null as CreateServerResult | null };
  const zoweExplorerCallbacksRef = { current: null as ZoweExplorerCallbacks | null };
  const zoweExplorerToolsRegisteredRef = { current: false };

  // Enable mock mode if requested
  if (parsed.mockDir) {
    const { loadMock } = await import('./zos/mock/load-mock.js');
    const mock = await loadMock(parsed.mockDir);
    encodingOptionsRef = {
      current: {
        defaultMainframeMvsEncoding: parsed.defaultMvsEncoding ?? DEFAULT_MAINFRAME_MVS_ENCODING,
        defaultMainframeUssEncoding: parsed.defaultUssEncoding ?? DEFAULT_MAINFRAME_USS_ENCODING,
      },
    };
    serverOptions = {
      backend: mock.backend,
      systemRegistry: mock.systemRegistry,
      credentialProvider: mock.credentialProvider,
      encodingOptions: encodingOptionsRef,
      jobCardStore: createJobCardStore(),
    };
    logger.info('Mock mode enabled', {
      mockDir: parsed.mockDir,
      systems: mock.systemRegistry.list(),
    });
  }

  if (serverOptions && responseCacheConfig !== undefined) {
    serverOptions.responseCache = responseCacheConfig;
  }

  const buildZoweExplorerCallbacks = (): ZoweExplorerCallbacks | null => {
    if (!extensionClient?.connected) return null;
    return {
      openInZoweEditor: (payload: OpenDatasetInEditorEventData) => {
        extensionClient.sendEvent({
          type: 'open-dataset-in-editor',
          data: payload,
          timestamp: Date.now(),
        });
      },
      openUssFileInZoweEditor: (payload: OpenUssFileInEditorEventData) => {
        extensionClient.sendEvent({
          type: 'open-uss-file-in-editor',
          data: payload,
          timestamp: Date.now(),
        });
      },
      openJobInZoweEditor: (payload: OpenJobInEditorEventData) => {
        extensionClient.sendEvent({
          type: 'open-job-in-editor',
          data: payload,
          timestamp: Date.now(),
        });
      },
    };
  };

  // Register all extension event handlers in one consolidated dispatch
  if (extensionClient?.connected) {
    setupExtensionEventHandlers(extensionClient, {
      logger,
      transport: parsed.transport,
      encodingOptionsRef,
      zoweExplorerCallbacksRef,
      zoweExplorerToolsRegisteredRef,
      serverRef,
      buildZoweExplorerCallbacks,
    });
  }

  if (process.env.ZOWE_EXPLORER_AVAILABLE === '1' && extensionClient?.connected === true) {
    const callbacks = buildZoweExplorerCallbacks();
    if (callbacks) {
      serverOptions ??= {};
      serverOptions.openInZoweEditor = callbacks.openInZoweEditor;
      serverOptions.openUssFileInZoweEditor = callbacks.openUssFileInZoweEditor;
      serverOptions.openJobInZoweEditor = callbacks.openJobInZoweEditor;
      zoweExplorerCallbacksRef.current = callbacks;
    }
  }

  if (extensionClient?.connected === true) {
    serverOptions ??= {};
    serverOptions.onActiveConnectionChanged = (activeConnection: string | null) => {
      extensionClient.sendEvent({
        type: 'active-connection-changed',
        data: { activeConnection },
        timestamp: Date.now(),
      });
    };
  }

  if (parsed.transport === 'stdio') {
    const created = createServer(serverOptions);
    const server = getServer(created);
    if (serverRef) {
      serverRef.current = created;
    }
    if (zoweExplorerCallbacksRef.current && 'registerZoweExplorerTools' in created) {
      zoweExplorerToolsRegisteredRef.current = true;
    }
    await startStdio(server, logger);
  } else {
    await startHttp(
      () => {
        const opts: CreateServerOptions | undefined = serverOptions
          ? { ...serverOptions }
          : undefined;
        if (opts && zoweExplorerCallbacksRef.current) {
          opts.openInZoweEditor = zoweExplorerCallbacksRef.current.openInZoweEditor;
          opts.openUssFileInZoweEditor = zoweExplorerCallbacksRef.current.openUssFileInZoweEditor;
          opts.openJobInZoweEditor = zoweExplorerCallbacksRef.current.openJobInZoweEditor;
        }
        const created = createServer(opts);
        serverRef.current = created;
        return getServer(created);
      },
      parsed.port,
      logger
    );
  }
}

main().catch((error: unknown) => {
  const err = error instanceof Error ? error : new Error(String(error));
  getLogger().emergency('Fatal error', {
    message: err.message,
    stack: err.stack,
  });
  process.exit(1);
});