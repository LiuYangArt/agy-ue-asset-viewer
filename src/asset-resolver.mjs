import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SKIP_DIRS = new Set([
  '.git',
  '.svn',
  'Binaries',
  'Intermediate',
  'Saved',
  'DerivedDataCache',
  'node_modules',
  '__ExternalActors__',
  '__ExternalObjects__',
]);

// Keyed by normalized projectDir -> { builtAt, byName: Map<lowerFileName, Array<{ fsPath, packagePath, mountRoot, isMap }>> }
const indexCache = new Map();

function normSlashes(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function walkContentDir(rootDir, mountPrefix, byName) {
  if (!rootDir || !fs.existsSync(rootDir)) return;
  const stack = [rootDir];
  const rootNorm = normSlashes(rootDir);

  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) {
          stack.push(path.join(dir, ent.name));
        }
        continue;
      }
      if (!ent.isFile()) continue;
      const lower = ent.name.toLowerCase();
      const isUasset = lower.endsWith('.uasset');
      const isUmap = lower.endsWith('.umap');
      if (!isUasset && !isUmap) continue;

      const fsPath = path.join(dir, ent.name);
      const fsNorm = normSlashes(fsPath);
      const rel = fsNorm.slice(rootNorm.length + 1);
      const relNoExt = rel.slice(0, isUmap ? -5 : -7);
      const packagePath = `${mountPrefix}/${relNoExt}`;

      let list = byName.get(lower);
      if (!list) {
        list = [];
        byName.set(lower, list);
      }
      list.push({
        fsPath,
        packagePath,
        mountRoot: mountPrefix,
        isMap: isUmap,
      });
    }
  }
}

export function buildProjectIndex(projectRoots) {
  const key = normSlashes(projectRoots.projectDir || projectRoots.contentDir || '').toLowerCase();
  const byName = new Map();
  walkContentDir(projectRoots.contentDir, '/Game', byName);
  if (Array.isArray(projectRoots.pluginRoots)) {
    for (const pr of projectRoots.pluginRoots) {
      walkContentDir(pr.contentDir, `/${pr.mountName}`, byName);
    }
  }
  const entry = { builtAt: Date.now(), byName };
  indexCache.set(key, entry);
  return entry;
}

function lookupInIndex(byName, targetLower) {
  let matches = byName.get(targetLower) || [];
  if (matches.length === 0 && !targetLower.endsWith('.uasset') && !targetLower.endsWith('.umap')) {
    const asUasset = byName.get(`${targetLower}.uasset`) || [];
    const asUmap = byName.get(`${targetLower}.umap`) || [];
    matches = [...asUasset, ...asUmap];
  }
  return matches;
}

export function findAssetsByFilename(filename, projectRoots) {
  const key = normSlashes(projectRoots.projectDir || projectRoots.contentDir || '').toLowerCase();
  const targetLower = path.basename(String(filename || '')).toLowerCase();
  if (!targetLower) return [];

  let entry = indexCache.get(key);
  if (!entry) {
    entry = buildProjectIndex(projectRoots);
  }

  let matches = lookupInIndex(entry.byName, targetLower);
  // Refresh if miss or any cached file disappeared
  const stale = matches.length === 0 || matches.some((m) => !fs.existsSync(m.fsPath));
  if (stale) {
    entry = buildProjectIndex(projectRoots);
    matches = lookupInIndex(entry.byName, targetLower);
  }

  return matches.filter((m) => fs.existsSync(m.fsPath));
}

async function scanDirForTargetAsync(rootDir, mountPrefix, targetNames, results, deadlineMs) {
  if (!rootDir || !fs.existsSync(rootDir)) return;
  const rootNorm = normSlashes(rootDir);
  const queue = [rootDir];
  let ops = 0;

  while (queue.length > 0) {
    if (Date.now() > deadlineMs) return;
    const dir = queue.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) {
          queue.push(path.join(dir, ent.name));
        }
        continue;
      }
      if (!ent.isFile()) continue;
      const lower = ent.name.toLowerCase();
      if (!targetNames.has(lower)) continue;

      const isUmap = lower.endsWith('.umap');
      const fsPath = path.join(dir, ent.name);
      const fsNorm = normSlashes(fsPath);
      const rel = fsNorm.slice(rootNorm.length + 1);
      const relNoExt = rel.slice(0, isUmap ? -5 : -7);
      results.push({
        fsPath,
        packagePath: `${mountPrefix}/${relNoExt}`,
        mountRoot: mountPrefix,
        isMap: isUmap,
      });
    }
    ops += 1;
    if (ops % 32 === 0) {
      await new Promise((r) => setImmediate(r));
    }
  }
}

export async function findAssetsByFilenameAsync(filename, projectRoots, { maxMs = 1500 } = {}) {
  const targetLower = path.basename(String(filename || '')).toLowerCase();
  if (!targetLower || !projectRoots) return [];

  const targetNames = new Set([targetLower]);
  if (!targetLower.endsWith('.uasset') && !targetLower.endsWith('.umap')) {
    targetNames.add(`${targetLower}.uasset`);
    targetNames.add(`${targetLower}.umap`);
  }

  const results = [];
  const deadlineMs = Date.now() + maxMs;
  await scanDirForTargetAsync(projectRoots.contentDir, '/Game', targetNames, results, deadlineMs);
  if (Array.isArray(projectRoots.pluginRoots)) {
    for (const pr of projectRoots.pluginRoots) {
      if (Date.now() > deadlineMs) break;
      await scanDirForTargetAsync(pr.contentDir, `/${pr.mountName}`, targetNames, results, deadlineMs);
    }
  }
  return results;
}

export function computeFileHash(fsPath) {
  const buf = fs.readFileSync(fsPath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { size: buf.length, sha256 };
}

export function getFileSizeSafe(fsPath) {
  try {
    return fs.statSync(fsPath).size;
  } catch {
    return -1;
  }
}

export function detectLocalProjectRoots(startDir = process.env.UE_PROJECT_DIR || process.cwd()) {
  if (!startDir || !fs.existsSync(startDir)) return null;
  let dir = path.resolve(startDir);
  for (let i = 0; i < 6; i += 1) {
    try {
      const files = fs.readdirSync(dir);
      const uproj = files.find((f) => f.toLowerCase().endsWith('.uproject'));
      if (uproj) {
        const contentDir = path.join(dir, 'Content');
        const pluginsDir = path.join(dir, 'Plugins');
        const pluginRoots = [];
        if (fs.existsSync(pluginsDir)) {
          const stack = [pluginsDir];
          while (stack.length > 0) {
            const cur = stack.pop();
            let ents;
            try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
            const uplugin = ents.find((e) => e.isFile() && e.name.toLowerCase().endsWith('.uplugin'));
            if (uplugin) {
              const pc = path.join(cur, 'Content');
              if (fs.existsSync(pc)) {
                pluginRoots.push({
                  mountName: uplugin.name.slice(0, -8),
                  contentDir: normSlashes(pc),
                });
              }
              continue;
            }
            for (const e of ents) {
              if (e.isDirectory() && !SKIP_DIRS.has(e.name) && e.name !== 'Source' && e.name !== 'Resources') {
                stack.push(path.join(cur, e.name));
              }
            }
          }
        }
        return {
          projectName: uproj.slice(0, -9),
          projectDir: normSlashes(dir),
          contentDir: normSlashes(contentDir),
          engineContentDir: '',
          pluginRoots,
        };
      }
    } catch {
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function resolveDiskPathForUePath(uePath, projectRoots) {
  if (!uePath || !projectRoots) return null;
  const clean = uePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const roots = [];
  if (projectRoots.contentDir) {
    roots.push({ prefix: '/Game', dir: projectRoots.contentDir });
  }
  if (Array.isArray(projectRoots.pluginRoots)) {
    for (const pr of projectRoots.pluginRoots) {
      roots.push({ prefix: `/${pr.mountName}`, dir: pr.contentDir });
    }
  }
  if (projectRoots.engineContentDir) {
    roots.push({ prefix: '/Engine', dir: projectRoots.engineContentDir });
  }

  for (const r of roots) {
    if (clean.toLowerCase() === r.prefix.toLowerCase()) {
      return fs.existsSync(r.dir) ? path.win32.normalize(r.dir) : null;
    }
    if (clean.toLowerCase().startsWith(`${r.prefix.toLowerCase()}/`)) {
      const rel = clean.slice(r.prefix.length + 1);
      const base = path.join(r.dir, ...rel.split('/'));
      if (fs.existsSync(`${base}.uasset`)) return path.win32.normalize(`${base}.uasset`);
      if (fs.existsSync(`${base}.umap`)) return path.win32.normalize(`${base}.umap`);
      if (fs.existsSync(base)) return path.win32.normalize(base);
    }
  }
  return null;
}

export function normalizeUePath(rawInput, projectRoots = null) {
  let s = String(rawInput ?? '').trim();
  if (!s) return { uePath: '', fsPath: null, isMap: false, isPlainName: false };

  // Strip surrounding quotes or backticks
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('`') && s.endsWith('`'))) {
    s = s.slice(1, -1).trim();
  }

  // Handle UE object reference syntax: StaticMesh'/Game/A/B.B' or "/Script/Engine.StaticMesh'/Game/A/B.B'"
  const objRefMatch = s.match(/^[A-Za-z0-9_/.]+['"]([^'"]+)['"]$/);
  if (objRefMatch) {
    s = objRefMatch[1].trim();
  }

  // Handle file:/// URI
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/+/i, '');
    try {
      s = decodeURIComponent(s);
    } catch {}
    // Restore Windows drive path if needed (e.g. f:/...)
    if (/^\/[a-zA-Z]:/.test(s)) {
      s = s.slice(1);
    }
  }

  s = s.replace(/\\/g, '/').replace(/\/+/g, '/');

  let isMap = /\.umap$/i.test(s);

  // Check if it's a plain filename (no slash)
  if (!s.includes('/')) {
    return { uePath: '', fsPath: null, isMap, isPlainName: true, plainName: s };
  }

  let uePath = '';

  // 1. Match against known project disk roots first
  if (projectRoots) {
    const sLower = s.toLowerCase();
    const diskRoots = [];
    if (projectRoots.contentDir) {
      diskRoots.push({ prefix: '/Game', dir: normSlashes(projectRoots.contentDir) });
    }
    if (Array.isArray(projectRoots.pluginRoots)) {
      for (const pr of projectRoots.pluginRoots) {
        diskRoots.push({ prefix: `/${pr.mountName}`, dir: normSlashes(pr.contentDir) });
      }
    }
    if (projectRoots.engineContentDir) {
      diskRoots.push({ prefix: '/Engine', dir: normSlashes(projectRoots.engineContentDir) });
    }
    for (const r of diskRoots) {
      const rLower = r.dir.toLowerCase();
      if (sLower === rLower) {
        uePath = r.prefix;
        break;
      }
      if (sLower.startsWith(`${rLower}/`)) {
        const rel = s.slice(r.dir.length + 1);
        uePath = `${r.prefix}/${rel}`;
        break;
      }
    }
  }

  // 2. Match relative or virtual UE path forms
  if (!uePath) {
    // Strip drive/project prefix if someone pasted an absolute path containing /Plugins/<Name>/Content/ or /Content/
    const pluginContentMatch = s.match(/(?:^|\/)Plugins\/([^/]+)\/Content(?:\/(.*))?$/i);
    const engineContentMatch = s.match(/(?:^|\/)Engine\/Content(?:\/(.*))?$/i);
    const contentMatch = s.match(/^\/?Content(?:\/(.*))?$/i);
    const absContentMatch = s.match(/^[a-zA-Z]:\/.+\/Content(?:\/(.*))?$/i);
    const gameMatch = s.match(/^\/?Game(?:\/(.*))?$/i);
    const engineMatch = s.match(/^\/?Engine(?:\/(.*))?$/i);

    if (pluginContentMatch) {
      const rest = pluginContentMatch[2] || '';
      uePath = rest ? `/${pluginContentMatch[1]}/${rest}` : `/${pluginContentMatch[1]}`;
    } else if (engineContentMatch) {
      const rest = engineContentMatch[1] || '';
      uePath = rest ? `/Engine/${rest}` : '/Engine';
    } else if (contentMatch) {
      const rest = contentMatch[1] || '';
      uePath = rest ? `/Game/${rest}` : '/Game';
    } else if (absContentMatch) {
      const rest = absContentMatch[1] || '';
      uePath = rest ? `/Game/${rest}` : '/Game';
    } else if (gameMatch) {
      const rest = gameMatch[1] || '';
      uePath = rest ? `/Game/${rest}` : '/Game';
    } else if (engineMatch) {
      const rest = engineMatch[1] || '';
      uePath = rest ? `/Engine/${rest}` : '/Engine';
    } else if (s.startsWith('/')) {
      uePath = s;
    } else {
      uePath = `/Game/${s}`;
    }
  }

  // Strip .uasset / .umap extension
  if (/\.umap$/i.test(uePath)) {
    isMap = true;
    uePath = uePath.slice(0, -5);
  } else if (/\.uasset$/i.test(uePath)) {
    uePath = uePath.slice(0, -7);
  }

  // Strip UE object sub-suffix /Game/A/MI_Wood.MI_Wood -> /Game/A/MI_Wood
  const lastSlash = uePath.lastIndexOf('/');
  const lastSeg = uePath.slice(lastSlash + 1);
  const dotIdx = lastSeg.indexOf('.');
  if (dotIdx > 0) {
    const left = lastSeg.slice(0, dotIdx);
    const right = lastSeg.slice(dotIdx + 1);
    if (left === right) {
      uePath = `${uePath.slice(0, lastSlash + 1)}${left}`;
    }
  }

  // Trim trailing slash (preserve root like /Game)
  uePath = uePath.replace(/\/+$/, '') || '/Game';

  const fsPath = resolveDiskPathForUePath(uePath, projectRoots);
  if (!isMap && fsPath && fsPath.toLowerCase().endsWith('.umap')) {
    isMap = true;
  }

  return { uePath, fsPath, isMap, isPlainName: false };
}
