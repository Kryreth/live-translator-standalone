import express from "express";
import path from "path";
import fs from "fs";
import http from "http";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { fileURLToPath } from "url";
import { execSync } from "child_process";

import { translateWithGroq } from "./lib/translate.js";
import { transcribeWithGroq } from "./lib/transcribe.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_ROOT = path.resolve(__dirname, "..");
const PORT_FILE = path.join(APP_ROOT, ".livetranslator-port");
const DISCORD_BOT_DIR = path.join(APP_ROOT, "discord-bot");
const DISCORD_BOT_PORT = parseInt(process.env.LIVETRANSLATOR_DISCORD_BOT_PORT || "5310", 10);
const CONFIG_FILE = path.join(APP_ROOT, ".livetranslator-config.json");

function readLiveTranslatorConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return {};
    const raw = fs.readFileSync(CONFIG_FILE, "utf8");
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeLiveTranslatorConfig(next) {
  try {
    const safe = next && typeof next === "object" ? next : {};
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(safe, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

function getDiscordToken() {
  return (
    process.env.DISCORD_BOT_TOKEN ||
    // common typo seen in local env files
    process.env.DICORD_BOT_TOKEN ||
    process.env.LIVETRANSLATOR_DISCORD_BOT_TOKEN ||
    ""
  ).trim();
}

function loadConfigIntoEnv() {
  try {
    const cfg = readLiveTranslatorConfig();
    const token = String(cfg?.discordBotToken || "").trim();
    if (token && !process.env.LIVETRANSLATOR_DISCORD_BOT_TOKEN && !process.env.DISCORD_BOT_TOKEN) {
      process.env.LIVETRANSLATOR_DISCORD_BOT_TOKEN = token;
    }
  } catch {}
}

function setDiscordToken(token) {
  const t = String(token || "").trim();
  if (!t) return false;
  const cfg = readLiveTranslatorConfig();
  cfg.discordBotToken = t;
  const ok = writeLiveTranslatorConfig(cfg);
  if (ok) {
    process.env.LIVETRANSLATOR_DISCORD_BOT_TOKEN = t;
  }
  return ok;
}


// -----------------------------
// Minimal .env loader (no deps)
// Supports .env and .env.lnk (Windows shortcut)
// -----------------------------
function parseDotEnv(text) {
  const out = {};
  const lines = String(text || "").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (!key) continue;
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function tryResolveWindowsShortcutTarget(lnkPath) {
  try {
    if (process.platform !== "win32") return "";
    const ps = `powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${String(lnkPath).replace(/'/g, "''")}'); $s.TargetPath"`;
    const t = String(execSync(ps, { stdio: ["ignore", "pipe", "ignore"] }) || "").trim();
    return t || "";
  } catch {
    return "";
  }
}

function findInParents(startDir, filename) {
  try {
    let cur = path.resolve(startDir);
    for (let i = 0; i < 15; i++) {
      const p = path.join(cur, filename);
      if (fs.existsSync(p)) return p;
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  } catch {}
  return "";
}

function loadEnvIfPresent() {
  try {
    // Allow explicit override
    const explicit = process.env.LIVETRANSLATOR_ENV_PATH ? String(process.env.LIVETRANSLATOR_ENV_PATH) : "";
    const candidates = [];
    if (explicit) candidates.push(explicit);
    // Common local conventions in this repo:
    // - env.lnk (Windows shortcut to centralized env file)
    // - .env / .env.lnk
    // - env (plain text env file)
    candidates.push(findInParents(APP_ROOT, "env.lnk"));
    candidates.push(findInParents(APP_ROOT, "env"));
    candidates.push(findInParents(APP_ROOT, ".env.lnk"));
    candidates.push(findInParents(APP_ROOT, ".env"));

    // Hard fallback for the user's centralized env file
    if (process.platform === "win32") {
      candidates.push("C:\\Bots\\.env");
    }

    for (const c of candidates.filter(Boolean)) {
      let envPath = c;
      if (envPath.toLowerCase().endsWith(".lnk")) {
        const resolved = tryResolveWindowsShortcutTarget(envPath);
        if (resolved) envPath = resolved;
      }
      if (!envPath) continue;
      if (!fs.existsSync(envPath)) continue;
      const txt = fs.readFileSync(envPath, "utf8");
      const parsed = parseDotEnv(txt);
      for (const [k, v] of Object.entries(parsed)) {
        if (process.env[k] == null || process.env[k] === "") process.env[k] = String(v);
      }
      return;
    }
  } catch {}
}

function ensureNodePathFromShortcut() {
  try {
    if (process.env.NODE_PATH) return;
    if (process.platform !== "win32") return;
    const lnk = findInParents(APP_ROOT, "node_modules.lnk");
    if (!lnk) return;
    const target = tryResolveWindowsShortcutTarget(lnk);
    if (!target) return;
    if (!fs.existsSync(target)) return;
    process.env.NODE_PATH = target;
  } catch {}
}

loadEnvIfPresent();
ensureNodePathFromShortcut();
loadConfigIntoEnv();

const isProd = process.env.NODE_ENV === "production";
const REQUESTED_PORT = parseInt(process.env.PORT || "5300", 10);
const HOST = "0.0.0.0";

const app = express();
app.use(express.json({ limit: "2mb" }));

// no-deps CORS (local tool)
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/health", (_req, res) => res.json({ ok: true, name: "Live Translator" }));
app.get("/api/health", (_req, res) => res.json({ ok: true, name: "Live Translator" }));

// -----------------------------
// Discord voice bot bridge
// -----------------------------
let discordBotProc = null;
let discordBotStatus = { running: false, port: DISCORD_BOT_PORT, lastError: "" };

const discordState = {
  myLanguage: "English",
  users: {}, // userId -> { language: "Japanese" }
  events: [], // { id, ts, type, payload }
  nextId: 1,
};

function pushEvent(type, payload) {
  const evt = { id: discordState.nextId++, ts: Date.now(), type, payload };
  discordState.events.push(evt);
  if (discordState.events.length > 200) discordState.events.splice(0, discordState.events.length - 200);
}

function startDiscordBotIfConfigured() {
  const token = getDiscordToken();
  if (!token) {
    discordBotStatus.running = false;
    discordBotStatus.lastError = "DISCORD_BOT_TOKEN is not set";
    return;
  }
  if (discordBotProc) return;

  try {
    // IMPORTANT:
    // In Electron, process.execPath points to the Electron binary, not Node.
    // Spawning Electron to run the bot breaks module resolution.
    // Use the real Node executable from PATH.
    let nodePath = "node";
    if (process.platform === "win32") nodePath = "node.exe";
    try {
      const resolved = String(execSync(process.platform === "win32" ? "where node" : "which node", { stdio: ["ignore", "pipe", "ignore"] }) || "").split(/\r?\n/)[0].trim();
      if (resolved) nodePath = resolved;
    } catch {}

    discordBotProc = spawn(nodePath, [path.join(DISCORD_BOT_DIR, "index.js")], {
      cwd: DISCORD_BOT_DIR,
      env: {
        ...process.env,
        DISCORD_BOT_TOKEN: token,
        DISCORD_BOT_PORT: String(DISCORD_BOT_PORT),
        LIVETRANSLATOR_SERVER_PORT_FILE: PORT_FILE,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    discordBotStatus.running = true;
    discordBotStatus.lastError = "";
    pushEvent("discord_bot_started", { port: DISCORD_BOT_PORT });

    const onLine = (line) => {
      const s = String(line || "").trim();
      if (!s) return;
      try {
        const msg = JSON.parse(s);
        if (msg?.type === "status") {
          discordBotStatus = { ...discordBotStatus, ...msg.payload, running: true, port: DISCORD_BOT_PORT };
          return;
        }
        if (msg?.type === "segment") {
          handleDiscordSegment(msg.payload).catch(() => {});
          return;
        }
        if (msg?.type) pushEvent(msg.type, msg.payload);
      } catch {
        // ignore
      }
    };

    discordBotProc.stdout.on("data", (buf) => {
      const lines = String(buf || "").split(/\r?\n/);
      for (const l of lines) onLine(l);
    });
    discordBotProc.stderr.on("data", (buf) => {
      discordBotStatus.lastError = String(buf || "").slice(-500);
    });
    discordBotProc.on("exit", (code) => {
      discordBotProc = null;
      discordBotStatus.running = false;
      if (code && String(code) !== "0") {
        discordBotStatus.lastError = discordBotStatus.lastError || `Discord bot exited (${code})`;
      }
      pushEvent("discord_bot_stopped", {});
    });
  } catch (e) {
    discordBotStatus.running = false;
    discordBotStatus.lastError = String(e?.message || e);
    pushEvent("discord_bot_error", { error: discordBotStatus.lastError });
  }
}


function stopDiscordBot() {
  try {
    if (!discordBotProc) return;
    try { discordBotProc.kill(); } catch {}
    discordBotProc = null;
    discordBotStatus.running = false;
    pushEvent("discord_bot_stopped", {});
  } catch {}
}

function restartDiscordBot() {
  stopDiscordBot();
  startDiscordBotIfConfigured();
}

async function ensureDiscordBotReady() {
  startDiscordBotIfConfigured();
  const token = getDiscordToken();
  if (!token) throw new Error("DISCORD_BOT_TOKEN is not set");

  // If it just spawned, give it a moment to bind its HTTP port
  const start = Date.now();
  while (Date.now() - start < 2000) {
    try {
      const r = await fetch(`http://127.0.0.1:${DISCORD_BOT_PORT}/status`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(discordBotStatus.lastError || "Discord bot is not reachable");
}

async function callDiscordBot(pathname, opts = {}) {
  const url = `http://127.0.0.1:${DISCORD_BOT_PORT}${pathname}`;
  const r = await fetch(url, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!r.ok) throw new Error(`Discord bot request failed (${r.status})`);
  return await r.json();
}

async function handleDiscordSegment(seg) {
  // seg: { userId, username, filePath, guildId, channelId }
  const id = randomUUID();
  pushEvent("segment_received", { id, ...seg });

  const myLang = discordState.myLanguage || "English";
  const userLang = discordState.users?.[seg.userId]?.language || "Auto";

  let transcript = "";
  let translatedText = "";
  try {
    transcript = await transcribeWithGroq({ filePath: seg.filePath, languageHint: userLang });
  } catch (e) {
    pushEvent("segment_error", { id, userId: seg.userId, error: String(e?.message || e) });
    return;
  }

  try {
    translatedText = await translateWithGroq({
      text: transcript,
      sourceLanguage: userLang === "Auto" ? "Auto" : userLang,
      targetLanguage: myLang,
    });
  } catch (e) {
    pushEvent("segment_error", { id, userId: seg.userId, error: String(e?.message || e) });
    return;
  }

  pushEvent("segment_translated", {
    id,
    userId: seg.userId,
    username: seg.username,
    transcript,
    translatedText,
    to: myLang,
    from: userLang,
  });
}

app.get("/api/discord/status", async (_req, res) => {
  startDiscordBotIfConfigured();
  res.json({
    ok: true,
    bot: discordBotStatus,
    tokenPresent: !!getDiscordToken(),
    myLanguage: discordState.myLanguage,
    users: discordState.users,
  });
});

app.post("/api/discord/token", (req, res) => {
  try {
    const token = String(req.body?.token || "").trim();
    if (!token) return res.status(400).json({ error: "DISCORD_BOT_TOKEN_REQUIRED" });

    const ok = setDiscordToken(token);
    if (!ok) return res.status(500).json({ error: "FAILED_TO_SAVE_TOKEN" });

    restartDiscordBot();

    return res.json({ ok: true, tokenPresent: true, bot: discordBotStatus });
  } catch (e) {
    return res.status(500).json({ error: String(e?.message || e) });
  }
});

app.post("/api/discord/restart", (_req, res) => {
  try {
    restartDiscordBot();
    return res.json({ ok: true, bot: discordBotStatus, tokenPresent: !!getDiscordToken() });
  } catch (e) {
    return res.status(500).json({ error: String(e?.message || e) });
  }
});


app.post("/api/discord/settings", (req, res) => {
  const { myLanguage, users } = req.body || {};
  if (typeof myLanguage === "string" && myLanguage.trim()) discordState.myLanguage = myLanguage.trim();
  if (users && typeof users === "object") discordState.users = users;
  res.json({ ok: true, myLanguage: discordState.myLanguage, users: discordState.users });
});

app.get("/api/discord/events", (req, res) => {
  const since = parseInt(req.query.since || "0", 10) || 0;
  const events = discordState.events.filter((e) => e.id > since);
  res.json({ ok: true, events, lastId: discordState.nextId - 1 });
});

app.get("/api/discord/guilds", async (_req, res) => {
  try {
    await ensureDiscordBotReady();
    const data = await callDiscordBot("/guilds");
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

app.get("/api/discord/voice-channels", async (req, res) => {
  try {
    await ensureDiscordBotReady();
    const guildId = String(req.query.guildId || "");
    const data = await callDiscordBot(`/voice-channels?guildId=${encodeURIComponent(guildId)}`);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

app.post("/api/discord/join", async (req, res) => {
  try {
    await ensureDiscordBotReady();
    const { guildId, channelId } = req.body || {};
    const data = await callDiscordBot("/join", { method: "POST", body: { guildId, channelId } });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

app.post("/api/discord/leave", async (_req, res) => {
  try {
    await ensureDiscordBotReady();
    const data = await callDiscordBot("/leave", { method: "POST" });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
});

app.post("/api/live-translator/translate", async (req, res) => {
  try {
    const { text, sourceLanguage, targetLanguage, model } = req.body || {};

    if (!text || !sourceLanguage || !targetLanguage) {
      return res.status(400).json({
        error: "text, sourceLanguage, and targetLanguage are required",
      });
    }

    const translatedText = await translateWithGroq({
      text: String(text),
      sourceLanguage: String(sourceLanguage),
      targetLanguage: String(targetLanguage),
      model: model ? String(model) : undefined,
    });

    res.json({ translatedText });
  } catch (e) {
    const code = e?.code || "TRANSLATE_FAILED";
    if (code === "NO_GROQ_KEY") {
      return res.status(500).json({
        error: "GROQ_API_KEY is not set (set it in your .env / env shortcut)",
      });
    }
    res.status(500).json({ error: "Failed to translate text" });
  }
});

let server = null;

app.post("/__shutdown", (_req, res) => {
  res.json({ ok: true });
  try {
    setTimeout(() => {
      try { server?.close(() => process.exit(0)); } catch {}
      try { process.exit(0); } catch {}
    }, 50).unref?.();
  } catch {}
});

function writePortFile(p) {
  try { fs.writeFileSync(PORT_FILE, String(p), "utf8"); } catch {}
}

async function start() {
  // Vite dev middleware OR static dist
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      root: path.resolve(APP_ROOT, "client"),
      server: { middlewareMode: true },
      appType: "custom",
      cacheDir: process.env.LIVETRANSLATOR_VITE_CACHE_DIR || path.resolve(APP_ROOT, ".vite-cache"),
    });

    app.use(vite.middlewares);

    app.use("*", async (req, res, next) => {
      try {
        const url = req.originalUrl;
        const indexPath = path.resolve(APP_ROOT, "client", "index.html");
        let template = fs.readFileSync(indexPath, "utf8");
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ "Content-Type": "text/html" }).end(template);
      } catch (err) {
        vite.ssrFixStacktrace(err);
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(APP_ROOT, "client", "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => res.sendFile(path.join(distDir, "index.html")));
  }

  const tryPorts = [REQUESTED_PORT, REQUESTED_PORT + 1, REQUESTED_PORT + 2, REQUESTED_PORT + 3, REQUESTED_PORT + 4, REQUESTED_PORT + 5];

  for (const p of tryPorts) {
    const ok = await new Promise((resolve) => {
      const s = http.createServer(app);
      s.on("error", (err) => {
        if (err && err.code === "EADDRINUSE") return resolve(false);
        return resolve(false);
      });
      s.listen(p, HOST, () => {
        server = s;
        writePortFile(p);
        resolve(true);
      });
    });

    if (ok) return;
  }

  // last resort: let OS pick
  const s = http.createServer(app);
  s.listen(0, HOST, () => {
    server = s;
    const addr = server.address();
    const p = typeof addr === "object" && addr ? addr.port : REQUESTED_PORT;
    writePortFile(p);
  });
}

start();
