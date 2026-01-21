// Live Translator - Electron main process (dev-friendly)
// Shows splash immediately, then loads the Vite-backed UI once the local server is reachable.
// No external dependencies.

const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const childProcess = require("child_process");
const Module = require("module");

// ---- Shared external node_modules support (Windows shortcut friendly) ----
// Your projects use a node_modules shortcut that points to a shared external folder.
// Node/Electron won't always resolve packages through .lnk automatically, so we inject NODE_PATH.
function __ltAddNodePath(p) {
  try {
    if (!p) return;
    const abs = path.resolve(p);
    if (!fs.existsSync(abs)) return;

    const parts = (process.env.NODE_PATH || "").split(path.delimiter).filter(Boolean);
    if (!parts.includes(abs)) {
      parts.unshift(abs);
      process.env.NODE_PATH = parts.join(path.delimiter);
    }

    // Refresh Node's global search paths
    Module._initPaths();
  } catch {}
}

function __ltResolveShortcutTarget(filePath) {
  try {
    // Use PowerShell COM shortcut resolver on Windows
    if (process.platform !== "win32") return null;
    const cmd = `powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${filePath.replace(/'/g, "''")}'); $s.TargetPath"`;
    const out = childProcess.execSync(cmd, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
      .toString("utf8")
      .trim();
    return out || null;
  } catch {
    return null;
  }
}

function __ltInitSharedNodeModules() {
  try {
    const root = __dirname;
    const lnk1 = path.join(root, "node_modules.lnk");
    const lnk2 = path.join(root, "node_modules");
    const shortcut = fs.existsSync(lnk1) ? lnk1 : (fs.existsSync(lnk2) ? lnk2 : null);
    if (!shortcut) return;
    const target = __ltResolveShortcutTarget(shortcut);
    if (!target) return;
    __ltAddNodePath(target);
  } catch {}
}

__ltInitSharedNodeModules();

let __ltServerProc = null;
let __ltPortInUse = null;
let __ltQuitting = false;

function __ltTaskkillTree(pid) {
  try {
    if (!pid) return;
    const p = Number(pid);
    if (!Number.isFinite(p) || p <= 0) return;

    if (process.platform === "win32") {
      try {
        const k = childProcess.spawn("taskkill", ["/PID", String(p), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        k.on?.("error", () => {});
      } catch {}
      return;
    }

    try { process.kill(p, "SIGTERM"); } catch {}
    setTimeout(() => { try { process.kill(p, "SIGKILL"); } catch {} }, 750).unref?.();
  } catch {}
}

function __ltHttpShutdown(port) {
  return new Promise((resolve) => {
    try {
      const req = http.request(
        { method: "POST", host: "127.0.0.1", port, path: "/__shutdown", timeout: 450 },
        (res) => { res.resume(); resolve(true); }
      );
      req.on("timeout", () => { try { req.destroy(); } catch {} resolve(false); });
      req.on("error", () => resolve(false));
      req.end();
    } catch {
      resolve(false);
    }
  });
}

const APP_ROOT = __dirname;
const PORT_FILE = path.join(APP_ROOT, ".livetranslator-port");

function readPortFile() {
  try {
    const raw = fs.readFileSync(PORT_FILE, "utf8").trim();
    const p = parseInt(raw, 10);
    return Number.isFinite(p) ? p : null;
  } catch {
    return null;
  }
}

function httpGet(url, timeoutMs = 500) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve({ ok: res.statusCode && res.statusCode >= 200 && res.statusCode < 500, status: res.statusCode || 0 });
    });
    req.on("error", () => resolve({ ok: false, status: 0 }));
    req.setTimeout(timeoutMs, () => {
      try { req.destroy(); } catch {}
      resolve({ ok: false, status: 0 });
    });
  });
}

async function isServerUp(port) {
  const r = await httpGet(`http://127.0.0.1:${port}/health`, 600);
  return r.ok;
}

async function waitForServer(port, totalMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < totalMs) {
    if (await isServerUp(port)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function findRunningPort() {
  const fromFile = readPortFile();
  if (fromFile && await isServerUp(fromFile)) return fromFile;

  const candidates = [5300, 5301, 5302, 5303, 5304, 5305, 5200, 5101];
  for (const p of candidates) {
    if (await isServerUp(p)) return p;
  }
  return null;
}

function spawnServer(portHint) {
  const nodeExe = process.env.NODE || process.execPath;
  const serverEntry = path.join(APP_ROOT, "server", "index.js");

  const env = { ...process.env, LIVETRANSLATOR_PARENT_PID: String(process.pid) };
  if (portHint) env.PORT = String(portHint);

  const child = childProcess.spawn(nodeExe || "node", [serverEntry], {
    cwd: APP_ROOT,
    env,
    stdio: "ignore",
    windowsHide: true,
  });

  __ltServerProc = child;
  try { child.unref(); } catch {}
  return child;
}

function createSplash() {
  const win = new BrowserWindow({
    width: 640,
    height: 360,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: "#00000000",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(APP_ROOT, "preload.cjs"),
    },
  });

  win.loadFile(path.join(APP_ROOT, "splash.html")).catch(() => {});
  win.once("ready-to-show", () => {
    try { win.maximize(); } catch {}
    win.show();
  });
  return win;
}

function createMainWindow(port) {
  __ltPortInUse = port;
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    show: false,
    backgroundColor: "#0b0f19",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(APP_ROOT, "preload.cjs"),
    },
  });

  const url = `http://localhost:${port}/`;
  win.loadURL(url).catch(() => {});
  win.once("ready-to-show", () => {
    try { win.maximize(); } catch {}
    win.show();
  });
  return win;
}

app.whenReady().then(async () => {
  const splash = createSplash();

  let port = await findRunningPort();

  if (!port) {
    const preferred = parseInt(process.env.PORT || "5300", 10);
    spawnServer(Number.isFinite(preferred) ? preferred : 5300);

    const ok = await waitForServer(preferred, 8000);
    port = ok ? preferred : await findRunningPort();
  }

  if (!port) {
    try {
      splash.webContents.executeJavaScript(`
        document.body.innerHTML = '<div style="font-family:system-ui;color:#fff;padding:24px">Live Translator failed to start the local server.</div>';
      `);
    } catch {}
    return;
  }

  const main = createMainWindow(port);

  main.once("ready-to-show", () => {
    setTimeout(() => {
      try { splash.close(); } catch {}
    }, 200);
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow(port);
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  if (__ltQuitting) return;
  __ltQuitting = true;

  const port = __ltPortInUse;
  if (port) {
    __ltHttpShutdown(port).finally(() => {
      if (__ltServerProc && __ltServerProc.pid) __ltTaskkillTree(__ltServerProc.pid);
    });
  } else {
    if (__ltServerProc && __ltServerProc.pid) __ltTaskkillTree(__ltServerProc.pid);
  }
});
