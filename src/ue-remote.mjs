import dgram from 'node:dgram';
import net from 'node:net';
import crypto from 'node:crypto';

const PROTOCOL_VERSION = 1;
const PROTOCOL_MAGIC = 'ue_py';
const MULTICAST_GROUP = '239.0.0.1';
const MULTICAST_PORT = 6766;
const BIND_ADDR = '127.0.0.1';
const JSON_SENTINEL = '__UE_ASSET_VIEWER_JSON__:';

function makeMessage(type, source, dest, data) {
  const msg = {
    version: PROTOCOL_VERSION,
    magic: PROTOCOL_MAGIC,
    type,
    source,
  };
  if (dest) msg.dest = dest;
  if (data !== undefined) msg.data = data;
  return Buffer.from(JSON.stringify(msg), 'utf8');
}

function parseMessage(buf) {
  try {
    const obj = JSON.parse(buf.toString('utf8'));
    if (obj.version !== PROTOCOL_VERSION || obj.magic !== PROTOCOL_MAGIC) {
      return null;
    }
    if (!obj.type || !obj.source) return null;
    return obj;
  } catch {
    return null;
  }
}

function createMulticastSocket() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let settled = false;

    const onError = (err) => {
      if (!settled) {
        settled = true;
        try { sock.close(); } catch {}
        reject(err);
      }
    };

    sock.once('error', onError);
    sock.bind(MULTICAST_PORT, BIND_ADDR, () => {
      try {
        sock.setMulticastLoopback(true);
        sock.setMulticastTTL(0);
        sock.setMulticastInterface(BIND_ADDR);
        sock.addMembership(MULTICAST_GROUP, BIND_ADDR);
      } catch (err) {
        onError(err);
        return;
      }
      if (!settled) {
        settled = true;
        sock.removeListener('error', onError);
        sock.on('error', () => {});
        resolve(sock);
      }
    });
  });
}

export async function discoverNodes({ timeoutMs = 600, settleMs = 20, retryMs = 180 } = {}) {
  const localNodeId = crypto.randomUUID();
  let sock;
  try {
    sock = await createMulticastSocket();
  } catch (err) {
    console.error('[ue-remote] UDP multicast bind failed:', err.message);
    return [];
  }

  return new Promise((resolve) => {
    const nodes = new Map();
    let finished = false;
    let settleTimer = null;
    let retryTimer = null;
    let maxTimer = null;

    const finish = () => {
      if (finished) return;
      finished = true;
      if (settleTimer) clearTimeout(settleTimer);
      if (retryTimer) clearTimeout(retryTimer);
      if (maxTimer) clearTimeout(maxTimer);
      try { sock.close(); } catch {}
      resolve(Array.from(nodes.values()));
    };

    sock.on('message', (buf) => {
      const msg = parseMessage(buf);
      if (!msg) return;
      if (msg.source === localNodeId) return;
      if (msg.dest && msg.dest !== localNodeId) return;
      if (msg.type === 'pong') {
        const isFirst = nodes.size === 0;
        nodes.set(msg.source, {
          nodeId: msg.source,
          ...(msg.data || {}),
        });
        if (isFirst) {
          settleTimer = setTimeout(finish, settleMs);
        }
      }
    });

    const pingBuf = makeMessage('ping', localNodeId);
    sock.send(pingBuf, MULTICAST_PORT, MULTICAST_GROUP, () => {});
    retryTimer = setTimeout(() => {
      if (!finished && nodes.size === 0) {
        sock.send(pingBuf, MULTICAST_PORT, MULTICAST_GROUP, () => {});
      }
    }, retryMs);

    maxTimer = setTimeout(finish, timeoutMs);
  });
}

// Serialize TCP command sessions per UE nodeId (UE Remote Execution handles one active TCP command session per editor)
const nodeRunQueues = new Map();

export function runPython(nodeId, pythonCode, options = {}) {
  const prev = nodeRunQueues.get(nodeId) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => runPythonImmediate(nodeId, pythonCode, options));
  const tracked = next.finally(() => {
    if (nodeRunQueues.get(nodeId) === tracked) {
      nodeRunQueues.delete(nodeId);
    }
  });
  nodeRunQueues.set(nodeId, tracked);
  return next;
}

async function runPythonImmediate(nodeId, pythonCode, { timeoutMs = 8000, connectTimeoutMs = 0 } = {}) {
  const localNodeId = crypto.randomUUID();
  const udpSock = await createMulticastSocket();

  const tcpServer = net.createServer();
  await new Promise((resolve, reject) => {
    tcpServer.once('error', reject);
    tcpServer.listen(0, BIND_ADDR, () => {
      tcpServer.removeListener('error', reject);
      resolve();
    });
  });

  const addr = tcpServer.address();
  const commandPort = typeof addr === 'object' && addr ? addr.port : 0;

  let clientSocket = null;
  let openRetryTimer = null;
  let connectTimer = null;
  let overallTimer = null;

  const cleanup = () => {
    if (openRetryTimer) clearInterval(openRetryTimer);
    if (connectTimer) clearTimeout(connectTimer);
    if (overallTimer) clearTimeout(overallTimer);
    try {
      const closeBuf = makeMessage('close_connection', localNodeId, nodeId);
      udpSock.send(closeBuf, MULTICAST_PORT, MULTICAST_GROUP, () => {
        try { udpSock.close(); } catch {}
      });
    } catch {
      try { udpSock.close(); } catch {}
    }
    if (clientSocket) {
      try { clientSocket.destroy(); } catch {}
    }
    try { tcpServer.close(); } catch {}
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(val);
    };

    overallTimer = setTimeout(() => {
      done(new Error('与 UE 编辑器通信超时（编辑器可能正在编译或未响应）'));
    }, timeoutMs);

    if (connectTimeoutMs > 0) {
      connectTimer = setTimeout(() => {
        if (!clientSocket) {
          done(new Error('UE_CONNECT_TIMEOUT'));
        }
      }, connectTimeoutMs);
    }

    tcpServer.once('connection', (socket) => {
      clientSocket = socket;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (openRetryTimer) {
        clearInterval(openRetryTimer);
        openRetryTimer = null;
      }

      const cmdBuf = makeMessage('command', localNodeId, nodeId, {
        command: pythonCode,
        unattended: true,
        exec_mode: 'ExecuteFile',
      });
      socket.write(cmdBuf);

      const chunks = [];
      socket.on('data', (chunk) => {
        chunks.push(chunk);
        const combined = Buffer.concat(chunks);
        const msg = parseMessage(combined);
        if (msg && msg.source !== localNodeId && (!msg.dest || msg.dest === localNodeId) && msg.type === 'command_result') {
          done(null, msg.data || {});
        }
      });

      socket.on('error', (err) => {
        done(err);
      });

      socket.on('end', () => {
        if (!settled) {
          const combined = Buffer.concat(chunks);
          const msg = parseMessage(combined);
          if (msg && msg.type === 'command_result') {
            done(null, msg.data || {});
          } else {
            done(new Error('UE 编辑器提前关闭了命令连接'));
          }
        }
      });
    });

    const sendOpen = () => {
      if (settled || clientSocket) return;
      const openBuf = makeMessage('open_connection', localNodeId, nodeId, {
        command_ip: BIND_ADDR,
        command_port: commandPort,
      });
      udpSock.send(openBuf, MULTICAST_PORT, MULTICAST_GROUP, () => {});
    };

    sendOpen();
    let attempts = 1;
    openRetryTimer = setInterval(() => {
      if (settled || clientSocket || attempts >= 3) {
        clearInterval(openRetryTimer);
        openRetryTimer = null;
        return;
      }
      attempts += 1;
      sendOpen();
    }, 180);
  });
}

function extractSentinelJson(commandResult) {
  const outputs = Array.isArray(commandResult?.output) ? commandResult.output : [];
  for (let i = outputs.length - 1; i >= 0; i -= 1) {
    const line = String(outputs[i]?.output ?? '').trim();
    const idx = line.indexOf(JSON_SENTINEL);
    if (idx !== -1) {
      const jsonStr = line.slice(idx + JSON_SENTINEL.length).trim();
      return JSON.parse(jsonStr);
    }
  }
  if (!commandResult?.success) {
    throw new Error(commandResult?.result || 'UE Python 执行失败');
  }
  throw new Error('UE Python 未返回结构化结果');
}

const BRING_TO_FRONT_PY = `
def _bring_ue_to_front():
    try:
        import os, sys, ctypes
        if sys.platform != "win32":
            return False
        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        pid = os.getpid()
        primary = []
        fallback = []
        WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
        def _cb(hwnd, lparam):
            if user32.IsWindowVisible(hwnd) and user32.GetWindowTextLengthW(hwnd) > 0:
                lpdw = ctypes.c_ulong()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(lpdw))
                if lpdw.value == pid:
                    owner = user32.GetWindow(hwnd, 4)
                    if not owner:
                        primary.append(hwnd)
                    else:
                        fallback.append(hwnd)
            return True
        user32.EnumWindows(WNDENUMPROC(_cb), 0)
        targets = primary if primary else fallback
        if not targets:
            return False
        hwnd = targets[0]
        fg = user32.GetForegroundWindow()
        fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
        cur_tid = kernel32.GetCurrentThreadId()
        attached = False
        if fg_tid and fg_tid != cur_tid:
            attached = bool(user32.AttachThreadInput(cur_tid, fg_tid, True))
        try:
            if user32.IsIconic(hwnd):
                user32.ShowWindow(hwnd, 9)
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
        finally:
            if attached:
                user32.AttachThreadInput(cur_tid, fg_tid, False)
        return True
    except Exception:
        return False
`;

const COLLECT_ROOTS_PY = `
def _collect_project_roots():
    import os, unreal
    project_file = unreal.Paths.convert_relative_path_to_full(unreal.Paths.get_project_file_path())
    project_dir = unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir())
    content_dir = unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_content_dir())
    plugins_dir = unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_plugins_dir())
    engine_content_dir = unreal.Paths.convert_relative_path_to_full(unreal.Paths.engine_content_dir())
    project_name = os.path.splitext(os.path.basename(project_file))[0] if project_file else os.path.basename(project_dir.rstrip("/\\\\"))
    plugin_roots = []
    skip_dirs = {".git", ".svn", "Binaries", "Intermediate", "Saved", "Source", "Resources", "Content", "ThirdParty", "Shaders", "DerivedDataCache", "node_modules"}
    if plugins_dir and os.path.isdir(plugins_dir):
        base_depth = plugins_dir.rstrip("/\\\\").count(os.sep) + plugins_dir.rstrip("/\\\\").count("/")
        for root, dirs, files in os.walk(plugins_dir):
            uplugins = [f for f in files if f.lower().endswith(".uplugin")]
            if uplugins:
                mount_name = os.path.splitext(uplugins[0])[0]
                p_content = os.path.join(root, "Content")
                if os.path.isdir(p_content):
                    plugin_roots.append({"mountName": mount_name, "contentDir": p_content.replace("\\\\", "/")})
                dirs[:] = []
                continue
            cur_depth = (root.rstrip("/\\\\").count(os.sep) + root.rstrip("/\\\\").count("/")) - base_depth
            if cur_depth >= 3:
                dirs[:] = []
                continue
            dirs[:] = [d for d in dirs if d not in skip_dirs]
    return {
        "projectName": project_name,
        "projectDir": project_dir.replace("\\\\", "/"),
        "contentDir": content_dir.replace("\\\\", "/"),
        "engineContentDir": engine_content_dir.replace("\\\\", "/"),
        "pluginRoots": plugin_roots,
    }
`;

export async function getProjectRoots(nodeId, { connectTimeoutMs = 700 } = {}) {
  const py = `
import json
${COLLECT_ROOTS_PY}
print("${JSON_SENTINEL}" + json.dumps(_collect_project_roots(), ensure_ascii=False))
`;
  const res = await runPython(nodeId, py, { connectTimeoutMs });
  return extractSentinelJson(res);
}

export async function resolveAndFocusByName(
  nodeId,
  filename,
  {
    bringToFront = false,
    autoFocusSingle = true,
    includeRoots = true,
    projectMounts = null,
    connectTimeoutMs = 700,
  } = {},
) {
  const knownMounts = Array.isArray(projectMounts) ? projectMounts : [];
  const py = `
import json, os, unreal
${BRING_TO_FRONT_PY}
${includeRoots ? COLLECT_ROOTS_PY : ''}
raw_name = os.path.basename(${JSON.stringify(String(filename || ''))})
lower_name = raw_name.lower()
want_ext = ""
if lower_name.endswith(".umap"):
    want_ext = ".umap"
    target_stem = lower_name[:-5]
elif lower_name.endswith(".uasset"):
    want_ext = ".uasset"
    target_stem = lower_name[:-7]
else:
    target_stem = lower_name

roots = _collect_project_roots() if ${includeRoots ? 'True' : 'False'} else None
project_mounts = {"/game"}
for m in ${JSON.stringify(knownMounts)}:
    if m:
        project_mounts.add(m.lower() if m.startswith("/") else "/" + m.lower())
if roots:
    for pr in roots.get("pluginRoots", []):
        mn = pr.get("mountName", "")
        if mn:
            project_mounts.add("/" + mn.lower())

ar = unreal.AssetRegistryHelpers.get_asset_registry()
assets = ar.get_all_assets()
seen_pkgs = set()
project_hits = []
other_hits = []

for a in assets:
    pkg = str(a.package_name)
    if pkg.startswith("/Script/") or "/__ExternalActors__/" in pkg or "/__ExternalObjects__/" in pkg:
        continue
    slash_idx = pkg.rfind("/")
    tail = pkg[slash_idx + 1:].lower() if slash_idx != -1 else pkg.lower()
    if tail != target_stem:
        continue
    if pkg in seen_pkgs:
        continue
    cls = ""
    try:
        cls = str(a.asset_class_path.asset_name)
    except Exception:
        try:
            cls = str(a.asset_class)
        except Exception:
            cls = ""
    is_map = (cls == "World")
    if want_ext == ".umap" and not is_map:
        continue
    if want_ext == ".uasset" and is_map:
        continue
    seen_pkgs.add(pkg)
    folder = pkg[:slash_idx] if slash_idx > 0 else "/Game"
    hit = {"packagePath": pkg, "folderPath": folder, "assetClass": cls, "isMap": is_map}
    second_slash = pkg.find("/", 1)
    mount = (pkg[:second_slash] if second_slash != -1 else pkg).lower()
    if mount in project_mounts:
        project_hits.append(hit)
    else:
        other_hits.append(hit)

hits = project_hits if project_hits else other_hits
focused = False
brought = False
if ${autoFocusSingle ? 'True' : 'False'} and len(hits) == 1:
    pkg = hits[0]["packagePath"]
    unreal.EditorAssetLibrary.sync_browser_to_objects([pkg])
    focused = True
    brought = _bring_ue_to_front() if ${bringToFront ? 'True' : 'False'} else False

result = {
    "ok": True,
    "focused": focused,
    "broughtToFront": brought,
    "hits": hits,
}
if roots is not None:
    result["roots"] = roots
print("${JSON_SENTINEL}" + json.dumps(result, ensure_ascii=False))
`;
  const res = await runPython(nodeId, py, { connectTimeoutMs });
  return extractSentinelJson(res);
}

export async function focusPath(nodeId, uePath, { bringToFront = false, connectTimeoutMs = 0 } = {}) {
  const py = `
import json, unreal
${BRING_TO_FRONT_PY}
target = ${JSON.stringify(uePath)}
clean = target.rstrip("/") if target != "/" else target
result = {"ok": False, "target": clean}
if unreal.EditorAssetLibrary.does_asset_exist(clean):
    ad = unreal.EditorAssetLibrary.find_asset_data(clean)
    asset_class = ""
    try:
        asset_class = str(ad.asset_class_path.asset_name)
    except Exception:
        try:
            asset_class = str(ad.asset_class)
        except Exception:
            asset_class = ""
    unreal.EditorAssetLibrary.sync_browser_to_objects([clean])
    parent_folder = clean.rsplit("/", 1)[0] if "/" in clean else "/Game"
    fronted = _bring_ue_to_front() if ${bringToFront ? 'True' : 'False'} else False
    result = {
        "ok": True,
        "kind": "asset",
        "packagePath": clean,
        "folderPath": parent_folder,
        "assetClass": asset_class,
        "broughtToFront": fronted,
    }
elif unreal.EditorAssetLibrary.does_directory_exist(clean):
    unreal.EditorUtilityLibrary.sync_browser_to_folders([clean])
    fronted = _bring_ue_to_front() if ${bringToFront ? 'True' : 'False'} else False
    result = {
        "ok": True,
        "kind": "folder",
        "packagePath": clean,
        "folderPath": clean,
        "assetClass": "Folder",
        "broughtToFront": fronted,
    }
else:
    result = {"ok": False, "error": "UE 资产或目录不存在: " + clean}
print("${JSON_SENTINEL}" + json.dumps(result, ensure_ascii=False))
`;
  const res = await runPython(nodeId, py, { connectTimeoutMs });
  return extractSentinelJson(res);
}

export async function focusFolder(nodeId, folderPath, { bringToFront = false, connectTimeoutMs = 0 } = {}) {
  const py = `
import json, unreal
${BRING_TO_FRONT_PY}
target = ${JSON.stringify(folderPath)}
clean = target.rstrip("/") if target != "/" else target
if unreal.EditorAssetLibrary.does_directory_exist(clean):
    unreal.EditorUtilityLibrary.sync_browser_to_folders([clean])
    fronted = _bring_ue_to_front() if ${bringToFront ? 'True' : 'False'} else False
    result = {"ok": True, "kind": "folder", "folderPath": clean, "broughtToFront": fronted}
else:
    result = {"ok": False, "error": "UE 目录不存在: " + clean}
print("${JSON_SENTINEL}" + json.dumps(result, ensure_ascii=False))
`;
  const res = await runPython(nodeId, py, { connectTimeoutMs });
  return extractSentinelJson(res);
}

export async function openAssetEditor(nodeId, packagePath) {
  const py = `
import json, unreal
${BRING_TO_FRONT_PY}
target = ${JSON.stringify(packagePath)}
if not unreal.EditorAssetLibrary.does_asset_exist(target):
    result = {"ok": False, "error": "资产不存在: " + target}
else:
    ad = unreal.EditorAssetLibrary.find_asset_data(target)
    cls_name = ""
    try:
        cls_name = str(ad.asset_class_path.asset_name)
    except Exception:
        pass
    if cls_name == "World":
        result = {"ok": False, "error": "出于安全考虑，不自动打开关卡资产（.umap），已在 Content Browser 定位。"}
    else:
        asset = unreal.EditorAssetLibrary.load_asset(target)
        if asset is None:
            result = {"ok": False, "error": "无法加载资产: " + target}
        else:
            unreal.AssetToolsHelpers.get_asset_tools().open_editor_for_assets([asset])
            _bring_ue_to_front()
            result = {"ok": True, "packagePath": target, "assetClass": cls_name}
print("${JSON_SENTINEL}" + json.dumps(result, ensure_ascii=False))
`;
  const res = await runPython(nodeId, py);
  return extractSentinelJson(res);
}
