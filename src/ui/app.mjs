import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'UE Asset Viewer', version: '1.0.0' }, {});

let state = {
  status: 'loading',
  kind: 'asset',
  filename: '',
  resourceUri: '',
  projectName: '',
  nodeId: '',
  asset: null,
  candidates: [],
  localCandidates: [],
  editors: [],
  message: '正在连接 Unreal Engine 编辑器…',
  toast: '',
  busy: false,
  disambiguating: false,
};

const rootEl = document.getElementById('app');

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  state.toast = msg;
  render();
  setTimeout(() => {
    if (state.toast === msg) {
      state.toast = '';
      render();
    }
  }, 2600);
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function sha256Hex(bytes) {
  const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
  const arr = Array.from(new Uint8Array(hashBuf));
  return arr.map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function tryAutoDisambiguate(sc) {
  if (!sc.resourceUri || !sc.filename || state.disambiguating) return;
  state.disambiguating = true;
  state.message = `发现 ${sc.candidates?.length || 0} 个同名资产，正在按文件内容哈希自动精确匹配…`;
  render();

  try {
    const res = await app.readServerResource({ uri: sc.resourceUri });
    const item = res?.contents?.[0];
    if (!item || !item.blob) {
      throw new Error('未获取到文件内容');
    }
    const bytes = base64ToUint8Array(item.blob);
    const sha256 = await sha256Hex(bytes);
    const toolRes = await app.callServerTool({
      name: 'ue_disambiguate_and_focus',
      arguments: {
        filename: sc.filename,
        sha256,
        size: bytes.length,
        bringToFront: true,
      },
    });
    const next = toolRes?.structuredContent;
    if (next?.status === 'focused') {
      applyStructuredState(next);
    } else {
      state.status = 'ambiguous_manual';
      state.message = next?.message || '存在多个匹配项，请从下方选择要定位的资产：';
      if (Array.isArray(next?.candidates) && next.candidates.length > 0) {
        state.candidates = next.candidates;
      }
      render();
    }
  } catch (err) {
    state.status = 'ambiguous_manual';
    state.message = `自动哈希匹配跳过（文件可能超过 10 MiB），请直接点选下方候选：`;
    render();
  } finally {
    state.disambiguating = false;
  }
}

function applyStructuredState(sc) {
  if (!sc || typeof sc !== 'object') return;
  state = {
    ...state,
    status: sc.status || 'ready',
    kind: sc.kind || (sc.asset?.assetClass === 'Folder' ? 'folder' : 'asset'),
    filename: sc.filename ?? state.filename,
    resourceUri: sc.resourceUri ?? state.resourceUri,
    projectName: sc.projectName ?? state.projectName,
    nodeId: sc.nodeId ?? state.nodeId,
    asset: sc.asset ?? (sc.status === 'focused' || sc.status === 'restored' ? state.asset : null),
    candidates: Array.isArray(sc.candidates) ? sc.candidates : state.candidates,
    localCandidates: Array.isArray(sc.localCandidates) ? sc.localCandidates : [],
    editors: Array.isArray(sc.editors) ? sc.editors : state.editors,
    message: sc.message || '',
    busy: false,
  };
  render();
  if (sc.status === 'ambiguous' && sc.resourceUri) {
    void tryAutoDisambiguate(sc);
  }
}

function statusMeta() {
  switch (state.status) {
    case 'focused':
      return { cls: 'ok', text: state.kind === 'folder' ? '已定位到 UE 目录' : '已定位到 UE Content Browser' };
    case 'restored':
      return { cls: 'info', text: '已恢复视图（未切 UE）' };
    case 'ambiguous':
      return { cls: 'warn', text: '重名资产，正在匹配…' };
    case 'ambiguous_manual':
      return { cls: 'warn', text: '请选择目标资产' };
    case 'no_ue':
      return { cls: 'warn', text: '未检测到 UE 编辑器' };
    case 'not_found':
      return { cls: 'warn', text: '未在当前工程找到' };
    case 'error':
      return { cls: 'err', text: '操作失败' };
    case 'ready':
      return { cls: 'info', text: 'UE 快捷跳转就绪' };
    default:
      return { cls: 'info', text: '正在定位…' };
  }
}

async function runAction(fn) {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
    await fn();
  } catch (err) {
    showToast(`操作失败：${err?.message || err}`);
  } finally {
    state.busy = false;
    render();
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制路径');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast('已复制路径');
  }
}

function render() {
  const badge = statusMeta();
  const asset = state.asset;
  const isFolder = state.kind === 'folder' || asset?.assetClass === 'Folder';
  const isMap = Boolean(asset?.isMap);
  const titleText =
    state.filename ||
    (asset?.packagePath ? asset.packagePath.split('/').pop() : '') ||
    'UE Content Browser';

  const extBadge = isFolder
    ? 'Folder'
    : asset?.assetClass || (isMap ? '.umap' : state.filename.endsWith('.umap') ? '.umap' : '.uasset');

  const candidatesHtml =
    (state.status === 'ambiguous' || state.status === 'ambiguous_manual') && state.candidates.length > 0
      ? `
      <div class="card">
        <div class="card-title">候选资产（点击立即定位）</div>
        <div class="cand-list">
          ${state.candidates
            .map(
              (c, idx) => `
            <button class="cand-item" data-cand="${idx}" ${state.busy ? 'disabled' : ''}>
              <div class="cand-path">${esc(c.packagePath)}</div>
              <div class="cand-sub">${esc(c.projectName)} · ${esc(c.fsPath)}</div>
            </button>
          `,
            )
            .join('')}
        </div>
      </div>`
      : '';

  const localCandidatesHtml =
    state.status === 'no_ue' && state.localCandidates.length > 0
      ? `
      <div class="card">
        <div class="card-title">本机工程匹配到的文件</div>
        ${state.localCandidates
          .map(
            (c, idx) => `
          <div class="info-row">
            <span class="label">UE 路径</span>
            <code class="val">${esc(c.packagePath)}</code>
          </div>
          <div class="info-row">
            <span class="label">本地文件</span>
            <code class="val">${esc(c.fsPath)}</code>
          </div>
          <div class="btn-row" style="margin-top:8px;">
            <button class="btn" data-reveal="${esc(c.fsPath)}">在资源管理器中显示</button>
            <button class="btn" data-copy="${esc(c.packagePath)}">复制 UE 路径</button>
          </div>
          ${idx < state.localCandidates.length - 1 ? '<hr class="sep"/>' : ''}
        `,
          )
          .join('')}
      </div>`
      : '';

  rootEl.innerHTML = `
    <div class="wrap">
      <div class="header">
        <div class="title-row">
          <h1 class="title">${esc(titleText)}</h1>
          ${extBadge ? `<span class="tag">${esc(extBadge)}</span>` : ''}
        </div>
        <div class="pill pill-${badge.cls}">${esc(badge.text)}</div>
      </div>

      ${state.message ? `<div class="msg">${esc(state.message)}</div>` : ''}

      ${
        asset
          ? `
        <div class="card">
          <div class="info-row">
            <span class="label">UE 路径</span>
            <code class="val">${esc(asset.packagePath)}</code>
          </div>
          ${
            asset.folderPath && !isFolder
              ? `
          <div class="info-row">
            <span class="label">所在目录</span>
            <code class="val">${esc(asset.folderPath)}</code>
          </div>`
              : ''
          }
          ${
            state.projectName
              ? `
          <div class="info-row">
            <span class="label">UE 工程</span>
            <span class="val">${esc(state.projectName)}</span>
          </div>`
              : ''
          }
          ${
            asset.fsPath
              ? `
          <div class="info-row">
            <span class="label">本地路径</span>
            <code class="val">${esc(asset.fsPath)}</code>
          </div>`
              : ''
          }

          <div class="btn-row">
            <button class="btn btn-primary" id="btn-focus" ${state.busy ? 'disabled' : ''}>重新 Focus 并切到 UE</button>
            <button class="btn" id="btn-focus-bg" ${state.busy ? 'disabled' : ''}>仅后台 Focus</button>
            ${
              !isFolder && asset.folderPath
                ? `<button class="btn" id="btn-focus-folder" ${state.busy ? 'disabled' : ''}>Focus 所在目录</button>`
                : ''
            }
            ${
              !isFolder && !isMap
                ? `<button class="btn" id="btn-open-editor" ${state.busy ? 'disabled' : ''}>在 UE 中打开编辑</button>`
                : ''
            }
            ${
              asset.fsPath
                ? `<button class="btn" id="btn-reveal" ${state.busy ? 'disabled' : ''}>在资源管理器中显示</button>`
                : ''
            }
            <button class="btn" id="btn-copy">复制 UE 路径</button>
          </div>
        </div>`
          : ''
      }

      ${candidatesHtml}
      ${localCandidatesHtml}

      ${
        state.status === 'no_ue' || state.status === 'not_found' || state.status === 'error'
          ? `
        <div class="btn-row">
          <button class="btn btn-primary" id="btn-retry" ${state.busy ? 'disabled' : ''}>重新检测 UE</button>
        </div>`
          : ''
      }

      <div class="card jump-card">
        <div class="card-title">快速跳转 UE Content Browser</div>
        <form id="jump-form" class="jump-form">
          <input
            id="jump-input"
            class="jump-input"
            type="text"
            placeholder="输入 /Game/...、Content\\...、Game\\... 或资产名，回车跳转"
            autocomplete="off"
          />
          <button class="btn btn-primary" type="submit" ${state.busy ? 'disabled' : ''}>跳转</button>
        </form>
      </div>

      ${state.toast ? `<div class="toast">${esc(state.toast)}</div>` : ''}
    </div>
  `;

  bindEvents();
}

function bindEvents() {
  const asset = state.asset;

  document.getElementById('btn-focus')?.addEventListener('click', () => {
    if (!asset) return;
    void runAction(async () => {
      const r = await app.callServerTool({
        name: 'ue_focus_asset',
        arguments: { nodeId: state.nodeId, packagePath: asset.packagePath, bringToFront: true },
      });
      if (r?.structuredContent) applyStructuredState(r.structuredContent);
      showToast('已定位并切到 UE 窗口');
    });
  });

  document.getElementById('btn-focus-bg')?.addEventListener('click', () => {
    if (!asset) return;
    void runAction(async () => {
      const r = await app.callServerTool({
        name: 'ue_focus_asset',
        arguments: { nodeId: state.nodeId, packagePath: asset.packagePath, bringToFront: false },
      });
      if (r?.structuredContent) applyStructuredState(r.structuredContent);
      showToast('已在后台重新 Focus 到 UE Content Browser');
    });
  });

  document.getElementById('btn-focus-folder')?.addEventListener('click', () => {
    if (!asset?.folderPath) return;
    void runAction(async () => {
      const r = await app.callServerTool({
        name: 'ue_focus_folder',
        arguments: { nodeId: state.nodeId, folderPath: asset.folderPath, bringToFront: true },
      });
      showToast(r?.structuredContent?.message || '已定位到所在目录');
    });
  });

  document.getElementById('btn-open-editor')?.addEventListener('click', () => {
    if (!asset) return;
    void runAction(async () => {
      const r = await app.callServerTool({
        name: 'ue_open_asset_editor',
        arguments: { nodeId: state.nodeId, packagePath: asset.packagePath },
      });
      showToast(r?.structuredContent?.message || '已请求在 UE 中打开编辑');
    });
  });

  document.getElementById('btn-reveal')?.addEventListener('click', () => {
    if (!asset?.fsPath) return;
    void runAction(async () => {
      const r = await app.callServerTool({
        name: 'reveal_in_explorer',
        arguments: { fsPath: asset.fsPath },
      });
      showToast(r?.structuredContent?.message || '已在资源管理器中显示');
    });
  });

  document.getElementById('btn-copy')?.addEventListener('click', () => {
    if (asset?.packagePath) void copyText(asset.packagePath);
  });

  document.getElementById('btn-retry')?.addEventListener('click', () => {
    void runAction(async () => {
      const r = state.filename
        ? await app.callServerTool({
            name: 'ue_retry_file',
            arguments: { filename: state.filename, resourceUri: state.resourceUri },
          })
        : await app.callServerTool({
            name: 'ue_jump_input',
            arguments: { inputPath: '' },
          });
      if (r?.structuredContent) applyStructuredState(r.structuredContent);
    });
  });

  document.querySelectorAll('[data-cand]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-cand'));
      const c = state.candidates[idx];
      if (!c) return;
      void runAction(async () => {
        const r = await app.callServerTool({
          name: 'ue_focus_asset',
          arguments: { nodeId: c.nodeId, packagePath: c.packagePath, bringToFront: true },
        });
        if (r?.structuredContent) applyStructuredState(r.structuredContent);
      });
    });
  });

  document.querySelectorAll('[data-reveal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.getAttribute('data-reveal');
      if (!p) return;
      void runAction(async () => {
        await app.callServerTool({ name: 'reveal_in_explorer', arguments: { fsPath: p } });
        showToast('已在资源管理器中显示');
      });
    });
  });

  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.getAttribute('data-copy');
      if (p) void copyText(p);
    });
  });

  document.getElementById('jump-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('jump-input');
    const val = input?.value?.trim();
    if (!val) return;
    void runAction(async () => {
      const r = await app.callServerTool({
        name: 'ue_jump_input',
        arguments: { inputPath: val, nodeId: state.nodeId, bringToFront: true },
      });
      if (r?.structuredContent) {
        applyStructuredState(r.structuredContent);
      }
    });
  });
}

let fallbackTimer = null;
let gotToolResult = false;
let connected = false;
let pendingFallback = null;

async function triggerFallbackLookup(fileName, resUri) {
  if (gotToolResult) return;
  try {
    const r = await app.callServerTool({
      name: 'ue_retry_file',
      arguments: { filename: fileName, resourceUri: resUri },
    });
    if (!gotToolResult && r?.structuredContent) {
      applyStructuredState(r.structuredContent);
    }
  } catch (err) {
    if (!gotToolResult) {
      state.status = 'error';
      state.message = `定位失败：${err?.message || err}`;
      render();
    }
  }
}

// Register handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  const fileName = args?.file?.name || args?.name || '';
  const resUri = args?.file?.resourceUri || args?.resourceUri || '';
  if (fileName) {
    gotToolResult = false;
    if (fallbackTimer) clearTimeout(fallbackTimer);
    pendingFallback = null;
    state.filename = fileName;
    state.resourceUri = resUri;
    state.status = 'loading';
    state.message = `正在 UE 中定位 ${fileName}…`;
    render();
    fallbackTimer = setTimeout(() => {
      if (gotToolResult) return;
      if (connected) {
        void triggerFallbackLookup(fileName, resUri);
      } else {
        pendingFallback = { fileName, resUri };
      }
    }, 4500);
  } else if (args?.path) {
    state.filename = args.path;
    state.status = 'loading';
    state.message = `正在 UE 中定位 ${args.path}…`;
    render();
  }
};

app.ontoolresult = (result) => {
  gotToolResult = true;
  if (fallbackTimer) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  pendingFallback = null;
  if (result?.structuredContent) {
    applyStructuredState(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

render();

app.connect().then(() => {
  connected = true;
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (pendingFallback && !gotToolResult) {
    const { fileName, resUri } = pendingFallback;
    pendingFallback = null;
    void triggerFallbackLookup(fileName, resUri);
  }
}).catch((err) => {
  state.status = 'error';
  state.message = `连接 Antigravity 宿主失败：${err?.message || err}`;
  render();
});
