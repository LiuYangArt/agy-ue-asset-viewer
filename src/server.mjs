import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import {
  discoverNodes,
  focusFolder,
  focusPath,
  getProjectRoots,
  openAssetEditor,
  resolveAndFocusByName,
} from './ue-remote.mjs';
import {
  computeFileHash,
  detectLocalProjectRoots,
  findAssetsByFilenameAsync,
  getFileSizeSafe,
  normalizeUePath,
  resolveDiskPathForUePath,
} from './asset-resolver.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_RESOURCE_URI = 'ui://ue-asset-viewer/viewer.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

function resolveDataDir() {
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) return val;
    } else if (arg === '--data-dir' && process.argv[i + 1]) {
      const val = process.argv[i + 1].trim();
      if (val) return val;
    }
  }
  if (process.env.UE_ASSET_VIEWER_DATA_DIR) {
    return process.env.UE_ASSET_VIEWER_DATA_DIR;
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'ue-asset-viewer');
}

const DATA_DIR = resolveDataDir();
const SESSION_STATE_PATH = path.join(DATA_DIR, 'session-state.json');
const MAX_TRACKED_CONVERSATIONS = 200;
const DISABLE_FOREGROUND = process.env.UE_ASSET_VIEWER_NO_FOREGROUND === '1';

function shouldBringToFront(flag = true) {
  return Boolean(flag) && !DISABLE_FOREGROUND;
}

// Per-conversation last active file viewer state:
// conversationId -> { filenameLower, packagePath, folderPath, fsPath, assetClass, isMap, projectName, nodeId, updatedAt }
const conversationLastAsset = new Map();

function loadConversationState() {
  try {
    if (!fs.existsSync(SESSION_STATE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(SESSION_STATE_PATH, 'utf8'));
    const convs = raw?.conversations;
    if (!convs || typeof convs !== 'object') return;
    for (const [convId, entry] of Object.entries(convs)) {
      if (convId && entry && typeof entry.filenameLower === 'string' && entry.filenameLower) {
        conversationLastAsset.set(convId, entry);
      }
    }
  } catch {}
}

function saveConversationState() {
  try {
    const entries = Array.from(conversationLastAsset.entries())
      .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      .slice(0, MAX_TRACKED_CONVERSATIONS);
    conversationLastAsset.clear();
    const conversations = {};
    for (const [k, v] of entries) {
      conversationLastAsset.set(k, v);
      conversations[k] = v;
    }
    fs.mkdirSync(path.dirname(SESSION_STATE_PATH), { recursive: true });
    fs.writeFileSync(SESSION_STATE_PATH, JSON.stringify({ conversations }, null, 2), 'utf8');
  } catch {}
}

function getConversationId(request) {
  return String(request?.params?._meta?.['antigravity.google/conversation_id'] || '').trim();
}

function recordConversationAsset(conversationId, info) {
  if (!conversationId || !info?.filenameLower) return;
  conversationLastAsset.set(conversationId, {
    filenameLower: String(info.filenameLower).toLowerCase(),
    packagePath: info.packagePath || '',
    folderPath: info.folderPath || '',
    fsPath: info.fsPath || '',
    assetClass: info.assetClass || '',
    isMap: Boolean(info.isMap),
    projectName: info.projectName || '',
    nodeId: info.nodeId || '',
    updatedAt: Date.now(),
  });
  saveConversationState();
}

loadConversationState();

// Cache of known UE editors & fast lookup caches
const editorRootsCache = new Map();
const resolvedFilenameCache = new Map(); // nodeId -> Map<lowerName, match>
const lastCandidatesByFilename = new Map(); // lowerName -> { savedAt, candidates }
let cachedNodes = [];
let nodesCachedAt = 0;
let discoverNodesPromise = null;
let cachedEditors = [];
let editorsCachedAt = 0;
let discoverPromise = null;
const EDITORS_TTL_MS = 60_000;
const CANDIDATES_TTL_MS = 120_000;
let cachedHtml = null;

function clearUeCaches() {
  cachedNodes = [];
  nodesCachedAt = 0;
  cachedEditors = [];
  editorsCachedAt = 0;
  editorRootsCache.clear();
  resolvedFilenameCache.clear();
}

function getProjectMountsForRoots(roots) {
  if (!roots) return [];
  const mounts = ['/Game'];
  if (Array.isArray(roots.pluginRoots)) {
    for (const pr of roots.pluginRoots) {
      if (pr?.mountName) mounts.push(`/${pr.mountName}`);
    }
  }
  return mounts;
}

function cacheResolvedAsset(nodeId, filenameLower, match) {
  if (!nodeId || !filenameLower || !match?.packagePath) return;
  let perNode = resolvedFilenameCache.get(nodeId);
  if (!perNode) {
    perNode = new Map();
    resolvedFilenameCache.set(nodeId, perNode);
  }
  perNode.set(filenameLower, match);
}

function getCachedResolvedAsset(nodeId, filenameLower) {
  if (!nodeId || !filenameLower) return null;
  return resolvedFilenameCache.get(nodeId)?.get(filenameLower) || null;
}

function deleteCachedResolvedAsset(nodeId, filenameLower) {
  if (!nodeId || !filenameLower) return;
  resolvedFilenameCache.get(nodeId)?.delete(filenameLower);
}

function loadViewerHtml() {
  if (process.env.UE_ASSET_VIEWER_HTML) {
    return fs.readFileSync(process.env.UE_ASSET_VIEWER_HTML, 'utf8');
  }
  if (!cachedHtml) {
    cachedHtml = fs.readFileSync(path.resolve(__dirname, 'viewer.html'), 'utf8');
  }
  return cachedHtml;
}

async function getDiscoveredNodes({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedNodes.length > 0 && Date.now() - nodesCachedAt < EDITORS_TTL_MS) {
    return cachedNodes;
  }
  if (discoverNodesPromise) {
    return discoverNodesPromise;
  }
  discoverNodesPromise = (async () => {
    try {
      const nodes = await discoverNodes({ timeoutMs: 600, settleMs: 20, retryMs: 180 });
      cachedNodes = nodes;
      nodesCachedAt = Date.now();
      return nodes;
    } finally {
      discoverNodesPromise = null;
    }
  })();
  return discoverNodesPromise;
}

async function getEditors({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedEditors.length > 0 && Date.now() - editorsCachedAt < EDITORS_TTL_MS) {
    return cachedEditors;
  }
  if (discoverPromise) {
    return discoverPromise;
  }
  discoverPromise = (async () => {
    try {
      const nodes = await getDiscoveredNodes({ forceRefresh });
      const resolved = await Promise.all(
        nodes.map(async (node) => {
          let roots = editorRootsCache.get(node.nodeId);
          if (!roots) {
            try {
              roots = await getProjectRoots(node.nodeId, { connectTimeoutMs: 700 });
              editorRootsCache.set(node.nodeId, roots);
            } catch (err) {
              console.error('[ue-asset-viewer] getProjectRoots failed for', node.nodeId, err.message);
              return null;
            }
          }
          return {
            nodeId: node.nodeId,
            engineVersion: node.engine_version || '',
            ...roots,
          };
        }),
      );
      const editors = resolved.filter(Boolean);
      cachedEditors = editors;
      editorsCachedAt = Date.now();
      return editors;
    } finally {
      discoverPromise = null;
    }
  })();
  return discoverPromise;
}

function enrichUeHit(hit, nodeId, roots) {
  const packagePath = hit.packagePath;
  const folderPath = hit.folderPath || (packagePath.includes('/') ? packagePath.slice(0, packagePath.lastIndexOf('/')) : '/Game');
  const fsPath = resolveDiskPathForUePath(packagePath, roots) || '';
  const isMap = Boolean(hit.isMap) || hit.assetClass === 'World' || fsPath.toLowerCase().endsWith('.umap');
  return {
    nodeId,
    projectName: roots?.projectName || '',
    packagePath,
    folderPath,
    fsPath: fsPath ? path.win32.normalize(fsPath) : '',
    size: fsPath ? getFileSizeSafe(fsPath) : -1,
    assetClass: hit.assetClass || (isMap ? 'World' : ''),
    isMap,
  };
}

async function focusPathWithRetry(nodeId, packagePath, { bringToFront = false, projectName = '' } = {}) {
  try {
    const res = await focusPath(nodeId, packagePath, { bringToFront, connectTimeoutMs: 700 });
    return { res, nodeId, projectName };
  } catch (err) {
    // Cached nodeId may be stale (e.g. UE restarted); refresh once and retry
    clearUeCaches();
    const freshEditors = await getEditors({ forceRefresh: true });
    if (freshEditors.length === 0) {
      throw err;
    }
    const picked = (projectName && freshEditors.find((e) => e.projectName === projectName)) || freshEditors[0];
    const res = await focusPath(picked.nodeId, packagePath, { bringToFront });
    return { res, nodeId: picked.nodeId, projectName: picked.projectName };
  }
}

function makeToolResponse(text, structuredContent, isError = false) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

async function buildNoUeResponse(cleanName, resourceUri) {
  const localRoots = detectLocalProjectRoots();
  const localMatches = localRoots ? await findAssetsByFilenameAsync(cleanName, localRoots, { maxMs: 1200 }) : [];
  const localCandidates = localMatches.map((m) => ({
    projectName: localRoots.projectName,
    packagePath: m.packagePath,
    folderPath: m.packagePath.includes('/') ? m.packagePath.slice(0, m.packagePath.lastIndexOf('/')) : '/Game',
    fsPath: path.win32.normalize(m.fsPath),
    size: getFileSizeSafe(m.fsPath),
    isMap: m.isMap,
  }));
  const msg = '未检测到运行中的 Unreal Engine 编辑器（请确认 UE 已打开且已开启 Python Remote Execution）';
  return makeToolResponse(msg, {
    status: 'no_ue',
    filename: cleanName,
    resourceUri: resourceUri || '',
    localCandidates,
    editors: [],
    message: msg,
  });
}

async function queryNodeAssetMatches(node, cleanName, { bringToFront = false, autoFocusSingle = false } = {}) {
  const cachedRoots = editorRootsCache.get(node.nodeId) || null;
  const res = await resolveAndFocusByName(node.nodeId, cleanName, {
    bringToFront,
    autoFocusSingle,
    includeRoots: !cachedRoots,
    projectMounts: cachedRoots ? getProjectMountsForRoots(cachedRoots) : null,
    connectTimeoutMs: 700,
  });
  const roots = res.roots || cachedRoots || null;
  if (res.roots) {
    editorRootsCache.set(node.nodeId, res.roots);
  }
  const matches = (res.hits || []).map((h) => enrichUeHit(h, node.nodeId, roots));
  return { res, roots, matches };
}

async function handleResolveAndFocusFile(filename, resourceUri, { bringToFront = false, forceRefresh = false } = {}) {
  const cleanName = path.basename(String(filename || ''));
  const cleanLower = cleanName.toLowerCase();
  let nodes = await getDiscoveredNodes({ forceRefresh });

  if (nodes.length === 0) {
    return buildNoUeResponse(cleanName, resourceUri);
  }

  // Fast path A: single UE editor + previously resolved unique asset in memory cache (~40ms)
  if (nodes.length === 1 && !forceRefresh) {
    const node = nodes[0];
    const cached = getCachedResolvedAsset(node.nodeId, cleanLower);
    if (cached && (!cached.fsPath || fs.existsSync(cached.fsPath))) {
      try {
        const res = await focusPath(node.nodeId, cached.packagePath, {
          bringToFront,
          connectTimeoutMs: 650,
        });
        if (res.ok) {
          const roots = editorRootsCache.get(node.nodeId);
          const proj = cached.projectName || roots?.projectName || '';
          const pkgPath = res.packagePath || cached.packagePath;
          const msg = `已在 UE（${proj}）Content Browser 中定位：${pkgPath}`;
          return makeToolResponse(msg, {
            status: 'focused',
            kind: res.kind || 'asset',
            filename: cleanName,
            resourceUri: resourceUri || '',
            projectName: proj,
            nodeId: node.nodeId,
            asset: {
              packagePath: pkgPath,
              folderPath: res.folderPath || cached.folderPath,
              fsPath: cached.fsPath,
              assetClass: res.assetClass || cached.assetClass || (cached.isMap ? 'World' : ''),
              isMap: cached.isMap || res.assetClass === 'World',
            },
            message: msg,
          });
        }
        // Asset may have been moved/deleted; drop cached entry and fall through to AssetRegistry
        deleteCachedResolvedAsset(node.nodeId, cleanLower);
      } catch {
        // Node may be stale (UE restarted); refresh nodes once and continue below
        clearUeCaches();
        nodes = await getDiscoveredNodes({ forceRefresh: true });
        if (nodes.length === 0) {
          return buildNoUeResponse(cleanName, resourceUri);
        }
      }
    }
  }

  // Fast path B: single UE editor -> 1 combined RPC (AssetRegistry lookup + roots + direct focus)
  if (nodes.length === 1) {
    const runSingle = async (node) => queryNodeAssetMatches(node, cleanName, { bringToFront, autoFocusSingle: true });
    let activeNode = nodes[0];
    let queryResult;
    try {
      queryResult = await runSingle(activeNode);
    } catch (err) {
      clearUeCaches();
      const freshNodes = await getDiscoveredNodes({ forceRefresh: true });
      if (freshNodes.length === 0) {
        return buildNoUeResponse(cleanName, resourceUri);
      }
      if (freshNodes.length > 1) {
        nodes = freshNodes;
      } else {
        activeNode = freshNodes[0];
        try {
          queryResult = await runSingle(activeNode);
        } catch (retryErr) {
          const msg = `调用 UE 定位失败：${retryErr.message}`;
          return makeToolResponse(msg, {
            status: 'error',
            filename: cleanName,
            resourceUri: resourceUri || '',
            nodeId: activeNode.nodeId,
            message: msg,
          });
        }
      }
    }

    if (queryResult) {
      const { res, roots, matches } = queryResult;
      const proj = roots?.projectName || '';
      if (matches.length === 0) {
        const msg = `在当前打开的 UE 工程（${proj || 'UE'}）中未找到 ${cleanName}`;
        return makeToolResponse(msg, {
          status: 'not_found',
          filename: cleanName,
          resourceUri: resourceUri || '',
          editors: [{ nodeId: activeNode.nodeId, projectName: proj }],
          message: msg,
        });
      }
      if (matches.length === 1) {
        const m = matches[0];
        cacheResolvedAsset(activeNode.nodeId, cleanLower, m);
        if (res.focused) {
          const msg = `已在 UE（${m.projectName || proj}）Content Browser 中定位：${m.packagePath}`;
          return makeToolResponse(msg, {
            status: 'focused',
            kind: 'asset',
            filename: cleanName,
            resourceUri: resourceUri || '',
            projectName: m.projectName || proj,
            nodeId: activeNode.nodeId,
            asset: {
              packagePath: m.packagePath,
              folderPath: m.folderPath,
              fsPath: m.fsPath,
              assetClass: m.assetClass || (m.isMap ? 'World' : ''),
              isMap: m.isMap,
            },
            message: msg,
          });
        }
        try {
          const { res: fRes, nodeId: focusedNodeId, projectName: focusedProj } = await focusPathWithRetry(
            m.nodeId,
            m.packagePath,
            { bringToFront, projectName: m.projectName },
          );
          if (!fRes.ok) {
            const msg = fRes.error || `无法在 UE 中定位 ${m.packagePath}`;
            return makeToolResponse(msg, {
              status: 'error',
              filename: cleanName,
              resourceUri: resourceUri || '',
              projectName: focusedProj || m.projectName,
              nodeId: focusedNodeId,
              asset: m,
              message: msg,
            });
          }
          const finalProj = focusedProj || m.projectName;
          const msg = `已在 UE（${finalProj}）Content Browser 中定位：${m.packagePath}`;
          return makeToolResponse(msg, {
            status: 'focused',
            kind: fRes.kind || 'asset',
            filename: cleanName,
            resourceUri: resourceUri || '',
            projectName: finalProj,
            nodeId: focusedNodeId,
            asset: {
              packagePath: fRes.packagePath || m.packagePath,
              folderPath: fRes.folderPath || m.folderPath,
              fsPath: m.fsPath,
              assetClass: fRes.assetClass || m.assetClass || (m.isMap ? 'World' : ''),
              isMap: m.isMap || fRes.assetClass === 'World',
            },
            message: msg,
          });
        } catch (err) {
          const msg = `调用 UE 定位失败：${err.message}`;
          return makeToolResponse(msg, {
            status: 'error',
            filename: cleanName,
            resourceUri: resourceUri || '',
            projectName: m.projectName,
            nodeId: m.nodeId,
            asset: m,
            message: msg,
          });
        }
      }

      lastCandidatesByFilename.set(cleanLower, { savedAt: Date.now(), candidates: matches });
      const msg = `发现 ${matches.length} 个同名资产（${cleanName}），正在自动精确匹配或请从列表中选择。`;
      return makeToolResponse(msg, {
        status: 'ambiguous',
        filename: cleanName,
        resourceUri: resourceUri || '',
        candidates: matches,
        message: msg,
      });
    }
  }

  // Multi-UE editor path: query all editors in parallel via AssetRegistry
  const perNodeResults = await Promise.all(
    nodes.map(async (node) => {
      try {
        return await queryNodeAssetMatches(node, cleanName, { autoFocusSingle: false });
      } catch (err) {
        console.error('[ue-asset-viewer] resolveAndFocusByName failed for', node.nodeId, err.message);
        return null;
      }
    }),
  );

  const validResults = perNodeResults.filter(Boolean);
  if (validResults.length === 0) {
    return buildNoUeResponse(cleanName, resourceUri);
  }

  const allMatches = [];
  const editorSummaries = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const r = perNodeResults[i];
    if (!r) continue;
    editorSummaries.push({ nodeId: nodes[i].nodeId, projectName: r.roots?.projectName || '' });
    allMatches.push(...r.matches);
  }

  if (allMatches.length === 0) {
    const names = editorSummaries.map((e) => e.projectName).filter(Boolean).join(', ');
    const msg = `在当前打开的 UE 工程（${names || 'UE'}）中未找到 ${cleanName}`;
    return makeToolResponse(msg, {
      status: 'not_found',
      filename: cleanName,
      resourceUri: resourceUri || '',
      editors: editorSummaries,
      message: msg,
    });
  }

  if (allMatches.length === 1) {
    const m = allMatches[0];
    try {
      const { res, nodeId: activeNodeId, projectName: activeProject } = await focusPathWithRetry(
        m.nodeId,
        m.packagePath,
        { bringToFront, projectName: m.projectName },
      );
      if (!res.ok) {
        const msg = res.error || `无法在 UE 中定位 ${m.packagePath}`;
        return makeToolResponse(msg, {
          status: 'error',
          filename: cleanName,
          resourceUri: resourceUri || '',
          projectName: activeProject || m.projectName,
          nodeId: activeNodeId,
          asset: m,
          message: msg,
        });
      }
      const proj = activeProject || m.projectName;
      cacheResolvedAsset(activeNodeId, cleanLower, m);
      const msg = `已在 UE（${proj}）Content Browser 中定位：${m.packagePath}`;
      return makeToolResponse(msg, {
        status: 'focused',
        kind: res.kind || 'asset',
        filename: cleanName,
        resourceUri: resourceUri || '',
        projectName: proj,
        nodeId: activeNodeId,
        asset: {
          packagePath: res.packagePath || m.packagePath,
          folderPath: res.folderPath || m.folderPath,
          fsPath: m.fsPath,
          assetClass: res.assetClass || m.assetClass || (m.isMap ? 'World' : ''),
          isMap: m.isMap || res.assetClass === 'World',
        },
        message: msg,
      });
    } catch (err) {
      const msg = `调用 UE 定位失败：${err.message}`;
      return makeToolResponse(msg, {
        status: 'error',
        filename: cleanName,
        resourceUri: resourceUri || '',
        projectName: m.projectName,
        nodeId: m.nodeId,
        asset: m,
        message: msg,
      });
    }
  }

  lastCandidatesByFilename.set(cleanLower, { savedAt: Date.now(), candidates: allMatches });
  const msg = `发现 ${allMatches.length} 个同名资产（${cleanName}），正在自动精确匹配或请从列表中选择。`;
  return makeToolResponse(msg, {
    status: 'ambiguous',
    filename: cleanName,
    resourceUri: resourceUri || '',
    candidates: allMatches,
    message: msg,
  });
}

async function handleRestoreFileView(filename, resourceUri, savedEntry = null) {
  const cleanName = path.basename(String(filename || ''));

  // Instant restore from persisted session state without UE RPC or disk scan
  if (savedEntry?.packagePath && (!savedEntry.fsPath || fs.existsSync(savedEntry.fsPath))) {
    const msg = `已恢复 ${savedEntry.packagePath} 视图（切回会话不自动切到 UE，可点击下方按钮重新 Focus）。`;
    return makeToolResponse(msg, {
      status: 'restored',
      kind: 'asset',
      filename: cleanName,
      resourceUri: resourceUri || '',
      projectName: savedEntry.projectName || '',
      nodeId: savedEntry.nodeId || '',
      asset: {
        packagePath: savedEntry.packagePath,
        folderPath: savedEntry.folderPath || '',
        fsPath: savedEntry.fsPath || '',
        assetClass: savedEntry.assetClass || (savedEntry.isMap ? 'World' : ''),
        isMap: Boolean(savedEntry.isMap),
      },
      message: msg,
    });
  }

  const nodes = await getDiscoveredNodes({ forceRefresh: false });
  if (nodes.length === 0) {
    return buildNoUeResponse(cleanName, resourceUri);
  }

  const perNodeResults = await Promise.all(
    nodes.map(async (node) => {
      try {
        return await queryNodeAssetMatches(node, cleanName, { autoFocusSingle: false });
      } catch {
        return null;
      }
    }),
  );

  const allMatches = [];
  const editorSummaries = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const r = perNodeResults[i];
    if (!r) continue;
    editorSummaries.push({ nodeId: nodes[i].nodeId, projectName: r.roots?.projectName || '' });
    allMatches.push(...r.matches);
  }

  if (allMatches.length === 0) {
    const names = editorSummaries.map((e) => e.projectName).filter(Boolean).join(', ');
    const msg = `在当前打开的 UE 工程（${names || 'UE'}）中未找到 ${cleanName}`;
    return makeToolResponse(msg, {
      status: 'not_found',
      filename: cleanName,
      resourceUri: resourceUri || '',
      editors: editorSummaries,
      message: msg,
    });
  }

  let picked = null;
  if (allMatches.length === 1) {
    picked = allMatches[0];
  } else if (savedEntry?.packagePath) {
    picked =
      allMatches.find(
        (m) => m.packagePath === savedEntry.packagePath && (!savedEntry.projectName || m.projectName === savedEntry.projectName),
      ) ||
      allMatches.find((m) => m.packagePath === savedEntry.packagePath) ||
      null;
  }

  if (picked) {
    const assetClass =
      (savedEntry?.packagePath === picked.packagePath && savedEntry?.assetClass) ||
      picked.assetClass ||
      (picked.isMap ? 'World' : '');
    const msg = `已恢复 ${picked.packagePath} 视图（切回会话不自动切到 UE，可点击下方按钮重新 Focus）。`;
    return makeToolResponse(msg, {
      status: 'restored',
      kind: 'asset',
      filename: cleanName,
      resourceUri: resourceUri || '',
      projectName: picked.projectName,
      nodeId: picked.nodeId,
      asset: {
        packagePath: picked.packagePath,
        folderPath: picked.folderPath,
        fsPath: picked.fsPath,
        assetClass,
        isMap: picked.isMap,
      },
      message: msg,
    });
  }

  lastCandidatesByFilename.set(cleanName.toLowerCase(), { savedAt: Date.now(), candidates: allMatches });
  const msg = `发现 ${allMatches.length} 个同名资产（切回会话未自动切到 UE），请从下方选择要定位的一项。`;
  return makeToolResponse(msg, {
    status: 'ambiguous_manual',
    filename: cleanName,
    resourceUri: resourceUri || '',
    candidates: allMatches,
    message: msg,
  });
}

async function handleJumpPath(rawPath, { nodeId = '', bringToFront = false, forceRefresh = false } = {}) {
  const trimmed = String(rawPath || '').trim();
  const editors = await getEditors({ forceRefresh: forceRefresh || !trimmed });
  if (editors.length === 0) {
    const msg = '未检测到运行中的 Unreal Engine 编辑器（请确认 UE 已打开且已开启 Python Remote Execution）';
    return makeToolResponse(msg, {
      status: 'no_ue',
      rawPath: rawPath || '',
      editors: [],
      message: msg,
    });
  }

  if (!trimmed) {
    const names = editors.map((e) => e.projectName).join(', ');
    const msg = `已连接 UE 编辑器：${names}。请输入 /Game/...、Content\\...、Game\\... 或资产名进行跳转。`;
    return makeToolResponse(msg, {
      status: 'ready',
      editors: editors.map((e) => ({ nodeId: e.nodeId, projectName: e.projectName })),
      message: msg,
    });
  }

  const targetEditors = nodeId ? editors.filter((e) => e.nodeId === nodeId) : editors;
  const activeEditors = targetEditors.length > 0 ? targetEditors : editors;

  // Check if plain filename without slash -> resolve via filename index
  const probe = normalizeUePath(trimmed, activeEditors[0]);
  if (probe.isPlainName) {
    return handleResolveAndFocusFile(probe.plainName, '', { bringToFront });
  }

  let lastErr = '';
  for (const ed of activeEditors) {
    const norm = normalizeUePath(trimmed, ed);
    if (!norm.uePath) continue;
    try {
      const { res, nodeId: activeNodeId, projectName: activeProject } = await focusPathWithRetry(
        ed.nodeId,
        norm.uePath,
        { bringToFront, projectName: ed.projectName },
      );
      if (res.ok) {
        const proj = activeProject || ed.projectName;
        const fsPath = norm.fsPath || resolveDiskPathForUePath(res.packagePath || norm.uePath, ed);
        const kindLabel = res.kind === 'folder' ? '目录' : '资产';
        const msg = `已在 UE（${proj}）Content Browser 中定位${kindLabel}：${res.packagePath}`;
        return makeToolResponse(msg, {
          status: 'focused',
          kind: res.kind || 'asset',
          filename: path.basename(res.packagePath || norm.uePath),
          rawPath: trimmed,
          projectName: proj,
          nodeId: activeNodeId,
          asset: {
            packagePath: res.packagePath || norm.uePath,
            folderPath: res.folderPath || norm.uePath,
            fsPath: fsPath || '',
            assetClass: res.assetClass || (res.kind === 'folder' ? 'Folder' : ''),
            isMap: norm.isMap || res.assetClass === 'World',
          },
          message: msg,
        });
      }
      lastErr = res.error || `未找到 ${norm.uePath}`;
    } catch (err) {
      lastErr = err.message;
    }
  }

  const msg = lastErr || `无法在 UE 中定位路径：${trimmed}`;
  return makeToolResponse(msg, {
    status: 'not_found',
    rawPath: trimmed,
    editors: activeEditors.map((e) => ({ nodeId: e.nodeId, projectName: e.projectName })),
    message: msg,
  });
}

function isAllowedRevealPath(fsPath) {
  if (!fsPath || typeof fsPath !== 'string') return { ok: false, isDir: false };
  const resolved = path.win32.resolve(fsPath);
  if (!fs.existsSync(resolved)) return { ok: false, isDir: false };
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    const lower = resolved.toLowerCase();
    if (lower.endsWith('.uasset') || lower.endsWith('.umap')) {
      return { ok: true, isDir: false, resolved };
    }
    return { ok: false, isDir: false };
  }
  if (stat.isDirectory()) {
    // Allow directories inside any known UE project root or local detected project
    const normResolved = resolved.replace(/\\/g, '/').toLowerCase();
    const knownRoots = Array.from(editorRootsCache.values());
    const localRoots = detectLocalProjectRoots();
    if (localRoots) knownRoots.push(localRoots);
    for (const r of knownRoots) {
      const dirs = [r.projectDir, r.contentDir, r.engineContentDir, ...(r.pluginRoots || []).map((p) => p.contentDir)]
        .filter(Boolean)
        .map((d) => d.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());
      if (dirs.some((d) => normResolved === d || normResolved.startsWith(`${d}/`))) {
        return { ok: true, isDir: true, resolved };
      }
    }
  }
  return { ok: false, isDir: false };
}

const TOOLS = [
  {
    name: 'view_ue_asset',
    description: 'Focus Unreal Engine Content Browser on a clicked .uasset or .umap file.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            resourceUri: { type: 'string' },
          },
          required: ['name', 'resourceUri'],
        },
      },
      required: ['file'],
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'file',
            title: 'UE Asset Viewer',
            extensions: ['.uasset', '.umap'],
          },
        ],
      },
    },
  },
  {
    name: 'ue_focus_path',
    description:
      'Focus the running Unreal Engine Content Browser on any UE asset or folder path (supports /Game/..., Game\\..., Content\\..., Plugins/<Name>/Content/..., local disk paths, or asset filenames). Pass {} to open the quick-jump panel.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'UE asset or folder path (e.g. /Game/Env/Dorm, Content\\Env\\MI_Wood, or local path). Optional.',
        },
        bringToFront: {
          type: 'boolean',
          description: 'Whether to bring the UE editor window to the foreground.',
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'aux_pane',
            title: 'UE Content Browser',
          },
        ],
      },
    },
  },
  {
    name: 'ue_focus_asset',
    description: 'App-only helper: focus UE Content Browser on a resolved package path.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string' },
        packagePath: { type: 'string' },
        bringToFront: { type: 'boolean' },
      },
      required: ['packagePath'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'ue_focus_folder',
    description: 'App-only helper: focus UE Content Browser on a folder path.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string' },
        folderPath: { type: 'string' },
        bringToFront: { type: 'boolean' },
      },
      required: ['folderPath'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'ue_open_asset_editor',
    description: 'App-only helper: open the asset editor for a .uasset in UE.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string' },
        packagePath: { type: 'string' },
      },
      required: ['packagePath'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'ue_disambiguate_and_focus',
    description: 'App-only helper: disambiguate duplicate UE asset filenames by SHA-256 and size, then focus UE.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string' },
        sha256: { type: 'string' },
        size: { type: 'number' },
        bringToFront: { type: 'boolean' },
      },
      required: ['filename', 'sha256'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'ue_jump_input',
    description: 'App-only helper: jump UE Content Browser to an arbitrary user-entered UE path or folder.',
    inputSchema: {
      type: 'object',
      properties: {
        inputPath: { type: 'string' },
        nodeId: { type: 'string' },
        bringToFront: { type: 'boolean' },
      },
      required: ['inputPath'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'ue_retry_file',
    description: 'App-only helper: retry UE discovery and focus for a filename.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string' },
        resourceUri: { type: 'string' },
      },
      required: ['filename'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'reveal_in_explorer',
    description: 'App-only helper: reveal a UE asset file or content folder in Windows Explorer.',
    inputSchema: {
      type: 'object',
      properties: {
        fsPath: { type: 'string' },
      },
      required: ['fsPath'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

const server = new Server(
  {
    name: 'ue-asset-viewer',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_RESOURCE_URI,
      name: 'UE Asset Viewer UI',
      description: 'Interactive side panel for focusing Unreal Engine Content Browser on .uasset, .umap, and UE folders.',
      mimeType: APP_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_RESOURCE_URI) {
    throw new Error(`Unknown resource URI: ${request.params.uri}`);
  }
  const html = loadViewerHtml();
  return {
    contents: [
      {
        uri: APP_RESOURCE_URI,
        mimeType: APP_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  const convId = getConversationId(request);

  try {
    switch (name) {
      case 'view_ue_asset': {
        const file = args?.file || {};
        const cleanName = path.basename(String(file.name || ''));
        const cleanLower = cleanName.toLowerCase();
        const prev = convId ? conversationLastAsset.get(convId) : null;
        if (convId && cleanLower && prev && prev.filenameLower === cleanLower) {
          return await handleRestoreFileView(cleanName, file.resourceUri, prev);
        }
        const result = await handleResolveAndFocusFile(cleanName, file.resourceUri, {
          bringToFront: shouldBringToFront(true),
        });
        if (convId && cleanLower) {
          const sc = result?.structuredContent || {};
          recordConversationAsset(convId, {
            filenameLower: cleanLower,
            packagePath: sc.asset?.packagePath || '',
            folderPath: sc.asset?.folderPath || '',
            fsPath: sc.asset?.fsPath || '',
            assetClass: sc.asset?.assetClass || '',
            isMap: Boolean(sc.asset?.isMap),
            projectName: sc.projectName || '',
            nodeId: sc.nodeId || '',
          });
        }
        return result;
      }

      case 'ue_focus_path': {
        return await handleJumpPath(args?.path || '', {
          bringToFront: shouldBringToFront(args?.bringToFront !== false),
        });
      }

      case 'ue_focus_asset': {
        const packagePath = String(args?.packagePath || '').trim();
        let nodeId = String(args?.nodeId || '').trim();
        let projectName = '';
        if (!nodeId || !editorRootsCache.has(nodeId)) {
          const editors = await getEditors();
          if (editors.length === 0) {
            return makeToolResponse('未检测到运行中的 UE 编辑器', { status: 'no_ue', message: '未检测到运行中的 UE 编辑器' });
          }
          const picked = (nodeId && editors.find((e) => e.nodeId === nodeId)) || editors[0];
          nodeId = picked.nodeId;
          projectName = picked.projectName;
        } else {
          projectName = editorRootsCache.get(nodeId)?.projectName || '';
        }
        const { res, nodeId: activeNodeId, projectName: activeProject } = await focusPathWithRetry(nodeId, packagePath, {
          bringToFront: shouldBringToFront(Boolean(args?.bringToFront)),
          projectName,
        });
        if (!res.ok) {
          return makeToolResponse(res.error || '定位失败', { status: 'error', message: res.error || '定位失败' });
        }
        const proj = activeProject || projectName;
        const roots = editorRootsCache.get(activeNodeId);
        const fsPath = resolveDiskPathForUePath(res.packagePath || packagePath, roots) || '';
        const isMap = res.assetClass === 'World' || fsPath.toLowerCase().endsWith('.umap');
        const resolvedPkg = res.packagePath || packagePath;
        const resolvedFolder = res.folderPath || packagePath;
        const resolvedClass = res.assetClass || '';
        if (convId) {
          const existing = conversationLastAsset.get(convId);
          const diskBaseLower = fsPath ? path.basename(fsPath).toLowerCase() : '';
          const pkgBase = resolvedPkg.split('/').pop() || '';
          const inferredLower = diskBaseLower || (pkgBase ? `${pkgBase.toLowerCase()}${isMap ? '.umap' : '.uasset'}` : '');
          if (inferredLower && (!existing || existing.filenameLower === inferredLower || diskBaseLower.endsWith('.uasset') || diskBaseLower.endsWith('.umap'))) {
            recordConversationAsset(convId, {
              filenameLower: existing?.filenameLower === inferredLower ? existing.filenameLower : inferredLower,
              packagePath: resolvedPkg,
              folderPath: resolvedFolder,
              fsPath,
              assetClass: resolvedClass,
              isMap,
              projectName: proj,
              nodeId: activeNodeId,
            });
          }
        }
        const msg = `已在 UE${proj ? `（${proj}）` : ''} Content Browser 中定位：${res.packagePath}`;
        return makeToolResponse(msg, {
          status: 'focused',
          kind: res.kind || 'asset',
          nodeId: activeNodeId,
          projectName: proj,
          asset: {
            packagePath: resolvedPkg,
            folderPath: resolvedFolder,
            fsPath,
            assetClass: resolvedClass,
            isMap,
          },
          message: msg,
        });
      }

      case 'ue_focus_folder': {
        const folderPath = String(args?.folderPath || '').trim();
        let nodeId = String(args?.nodeId || '').trim();
        let projectName = '';
        if (!nodeId || !editorRootsCache.has(nodeId)) {
          const editors = await getEditors();
          if (editors.length === 0) {
            return makeToolResponse('未检测到运行中的 UE 编辑器', { status: 'no_ue', message: '未检测到运行中的 UE 编辑器' });
          }
          const picked = (nodeId && editors.find((e) => e.nodeId === nodeId)) || editors[0];
          nodeId = picked.nodeId;
          projectName = picked.projectName;
        } else {
          projectName = editorRootsCache.get(nodeId)?.projectName || '';
        }
        const res = await focusFolder(nodeId, folderPath, { bringToFront: shouldBringToFront(Boolean(args?.bringToFront)) });
        if (!res.ok) {
          return makeToolResponse(res.error || '目录定位失败', { status: 'error', message: res.error || '目录定位失败' });
        }
        const msg = `已在 UE${projectName ? `（${projectName}）` : ''} Content Browser 中定位目录：${res.folderPath}`;
        return makeToolResponse(msg, {
          status: 'folder_focused',
          kind: 'folder',
          nodeId,
          projectName,
          folderPath: res.folderPath,
          message: msg,
        });
      }

      case 'ue_open_asset_editor': {
        const packagePath = String(args?.packagePath || '').trim();
        let nodeId = String(args?.nodeId || '').trim();
        if (!nodeId) {
          const editors = await getEditors();
          if (editors.length === 0) {
            return makeToolResponse('未检测到运行中的 UE 编辑器', { status: 'no_ue', message: '未检测到运行中的 UE 编辑器' });
          }
          nodeId = editors[0].nodeId;
        }
        const res = await openAssetEditor(nodeId, packagePath);
        if (!res.ok) {
          return makeToolResponse(res.error || '打开资产编辑器失败', { status: 'error', message: res.error || '打开资产编辑器失败' });
        }
        const msg = `已在 UE 中打开资产编辑器：${packagePath}`;
        return makeToolResponse(msg, { status: 'opened_editor', packagePath, message: msg });
      }

      case 'ue_disambiguate_and_focus': {
        const filename = path.basename(String(args?.filename || ''));
        const filenameLower = filename.toLowerCase();
        const targetHash = String(args?.sha256 || '').toLowerCase();
        const targetSize = typeof args?.size === 'number' ? args.size : -1;

        let candidatePool = [];
        const cachedCand = lastCandidatesByFilename.get(filenameLower);
        if (cachedCand && Date.now() - cachedCand.savedAt < CANDIDATES_TTL_MS) {
          candidatePool = cachedCand.candidates;
        } else {
          const nodes = await getDiscoveredNodes();
          if (nodes.length === 0) {
            return makeToolResponse('未检测到运行中的 UE 编辑器', { status: 'no_ue', filename, message: '未检测到运行中的 UE 编辑器' });
          }
          const queried = await Promise.all(
            nodes.map(async (node) => {
              try {
                return await queryNodeAssetMatches(node, filename, { autoFocusSingle: false });
              } catch {
                return null;
              }
            }),
          );
          for (const q of queried) {
            if (q?.matches?.length) candidatePool.push(...q.matches);
          }
        }

        const exactMatches = [];
        for (const m of candidatePool) {
          if (!m.fsPath) continue;
          const fileSize = typeof m.size === 'number' && m.size >= 0 ? m.size : getFileSizeSafe(m.fsPath);
          if (targetSize >= 0 && fileSize !== targetSize) continue;
          try {
            const { sha256 } = computeFileHash(m.fsPath);
            if (sha256 === targetHash) {
              exactMatches.push({
                ...m,
                size: fileSize,
              });
            }
          } catch {}
        }
        if (exactMatches.length === 1) {
          const m = exactMatches[0];
          const { res, nodeId: activeNodeId, projectName: activeProj } = await focusPathWithRetry(m.nodeId, m.packagePath, {
            bringToFront: shouldBringToFront(args?.bringToFront !== false),
            projectName: m.projectName,
          });
          const proj = activeProj || m.projectName;
          if (res.ok && convId && filename) {
            recordConversationAsset(convId, {
              filenameLower,
              packagePath: res.packagePath || m.packagePath,
              folderPath: res.folderPath || m.folderPath,
              fsPath: m.fsPath,
              assetClass: res.assetClass || m.assetClass || (m.isMap ? 'World' : ''),
              isMap: m.isMap || res.assetClass === 'World',
              projectName: proj,
              nodeId: activeNodeId,
            });
          }
          const msg = res.ok
            ? `已通过内容哈希精确匹配并定位：${m.packagePath}`
            : res.error || '定位失败';
          return makeToolResponse(msg, {
            status: res.ok ? 'focused' : 'error',
            kind: res.kind || 'asset',
            filename,
            projectName: proj,
            nodeId: activeNodeId,
            asset: {
              packagePath: res.packagePath || m.packagePath,
              folderPath: res.folderPath || m.folderPath,
              fsPath: m.fsPath,
              assetClass: res.assetClass || m.assetClass || (m.isMap ? 'World' : ''),
              isMap: m.isMap || res.assetClass === 'World',
            },
            message: msg,
          });
        }
        const msg =
          exactMatches.length > 1
            ? `发现 ${exactMatches.length} 份完全相同的副本，请手动选择要定位的一项。`
            : '未能按哈希唯一匹配，请从候选列表中手动选择。';
        return makeToolResponse(msg, {
          status: 'ambiguous_manual',
          filename,
          candidates: exactMatches.length > 0 ? exactMatches : candidatePool,
          message: msg,
        });
      }

      case 'ue_jump_input': {
        return await handleJumpPath(args?.inputPath || '', {
          nodeId: String(args?.nodeId || ''),
          bringToFront: shouldBringToFront(args?.bringToFront !== false),
        });
      }

      case 'ue_retry_file': {
        return await handleResolveAndFocusFile(args?.filename || '', args?.resourceUri || '', {
          bringToFront: shouldBringToFront(true),
          forceRefresh: true,
        });
      }

      case 'reveal_in_explorer': {
        const check = isAllowedRevealPath(args?.fsPath);
        if (!check.ok) {
          return makeToolResponse('目标路径不存在或不在允许的 UE 资产/目录范围内', {
            status: 'error',
            message: '目标路径不存在或不在允许的 UE 资产/目录范围内',
          });
        }
        const explorerArgs = check.isDir ? [check.resolved] : [`/select,${check.resolved}`];
        const child = spawn('explorer.exe', explorerArgs, {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        const msg = `已在资源管理器中打开：${check.resolved}`;
        return makeToolResponse(msg, { status: 'revealed', fsPath: check.resolved, message: msg });
      }

      default:
        return makeToolResponse(`Unknown tool: ${name}`, { status: 'error', message: `Unknown tool: ${name}` }, true);
    }
  } catch (err) {
    console.error(`[ue-asset-viewer] tool ${name} error:`, err);
    const msg = err instanceof Error ? err.message : String(err);
    return makeToolResponse(`执行失败：${msg}`, { status: 'error', message: msg }, true);
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Pre-warm HTML buffer and lightweight UDP node discovery only (non-blocking, no TCP contention, no disk scan)
  void (async () => {
    try {
      loadViewerHtml();
      await getDiscoveredNodes({ forceRefresh: true });
    } catch (err) {
      console.error('[ue-asset-viewer] warmup skipped:', err.message);
    }
  })();
}

main().catch((err) => {
  console.error('[ue-asset-viewer] fatal:', err);
  process.exit(1);
});
