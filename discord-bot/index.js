import fs from "fs";
import path from "path";
import http from "http";
import { fileURLToPath } from "url";
import { execSync } from "child_process";
import Module, { createRequire } from "module";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// -----------------------------
// Minimal .env loader (no deps)
// Supports env.lnk / .env.lnk shortcuts used in StreamDachi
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
    const explicit = process.env.LIVETRANSLATOR_ENV_PATH ? String(process.env.LIVETRANSLATOR_ENV_PATH) : "";
    const candidates = [];
    if (explicit) candidates.push(explicit);
    candidates.push(findInParents(__dirname, "env.lnk"));
    candidates.push(findInParents(__dirname, "env"));
    candidates.push(findInParents(__dirname, ".env.lnk"));
    candidates.push(findInParents(__dirname, ".env"));
    if (process.platform === "win32") candidates.push("C:\\Bots\\.env");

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

loadEnvIfPresent();

// -----------------------------
// Node module resolution fix for Windows shortcut-based node_modules
// Many StreamDachi setups use a node_modules shortcut (.lnk), which Node cannot
// resolve like a real folder. We bridge that by setting NODE_PATH to the real
// target folder and re-initializing module search paths.
// -----------------------------
function ensureNodePathFromShortcut() {
  try {
    if (process.env.NODE_PATH) {
      Module._initPaths();
      return;
    }
    if (process.platform !== "win32") return;
    // The shortcut may appear as "node_modules" in Explorer, but is really node_modules.lnk
    const lnk = findInParents(__dirname, "node_modules.lnk");
    if (!lnk) return;
    const target = tryResolveWindowsShortcutTarget(lnk);
    if (!target) return;
    if (!fs.existsSync(target)) return;
    process.env.NODE_PATH = target;
    Module._initPaths();
  } catch {}
}

ensureNodePathFromShortcut();

// Require deps AFTER NODE_PATH has been prepared
const require = createRequire(import.meta.url);
const { Client, GatewayIntentBits, ChannelType } = require("discord.js");
const { joinVoiceChannel, getVoiceConnection, EndBehaviorType } = require("@discordjs/voice");
const prism = require("prism-media");

const TOKEN =
  process.env.DISCORD_BOT_TOKEN ||
  // common typo seen in local env files
  process.env.DICORD_BOT_TOKEN ||
  process.env.LIVETRANSLATOR_DISCORD_BOT_TOKEN ||
  "";
const PORT = parseInt(process.env.DISCORD_BOT_PORT || "5310", 10);
const RECORDINGS_DIR = path.join(__dirname, "recordings");

if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR, { recursive: true });

function out(type, payload) {
  try {
    process.stdout.write(JSON.stringify({ type, payload }) + "\n");
  } catch {}
}

function writeWav(filePath, pcmBuf, sampleRate = 48000, channels = 1) {
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const dataSize = pcmBuf.length;

  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);

  fs.writeFileSync(filePath, Buffer.concat([header, pcmBuf]));
}

const state = {
  ready: false,
  userTag: "",
  joined: { guildId: "", channelId: "", channelName: "" },
};

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

client.on("ready", () => {
  state.ready = true;
  state.userTag = client.user?.tag || "";
  out("status", { ready: true, userTag: state.userTag, joined: state.joined });
});

client.on("error", (e) => {
  out("discord_error", { error: String(e?.message || e) });
});

async function listGuilds() {
  const g = await client.guilds.fetch();
  const arr = [];
  for (const [id, guild] of g) arr.push({ id, name: guild.name });
  return arr.sort((a, b) => a.name.localeCompare(b.name));
}

async function listVoiceChannels(guildId) {
  const guild = await client.guilds.fetch(guildId);
  const chans = await guild.channels.fetch();
  const arr = [];
  for (const [, ch] of chans) {
    if (!ch) continue;
    if (ch.type === ChannelType.GuildVoice) {
      arr.push({ id: ch.id, name: ch.name });
    }
  }
  return arr.sort((a, b) => a.name.localeCompare(b.name));
}

async function join(guildId, channelId) {
  const guild = await client.guilds.fetch(guildId);
  const channel = await guild.channels.fetch(channelId);
  if (!channel || channel.type !== ChannelType.GuildVoice) throw new Error("VOICE_CHANNEL_NOT_FOUND");

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: true,
  });

  state.joined = { guildId: guild.id, channelId: channel.id, channelName: channel.name };
  out("status", { ready: true, userTag: state.userTag, joined: state.joined });

  const receiver = connection.receiver;

  receiver.speaking.on("start", (userId) => {
    // subscribe per burst; end when silence
    try {
      const opusStream = receiver.subscribe(userId, {
        end: {
          behavior: EndBehaviorType.AfterSilence,
          duration: 800,
        },
      });

      const decoder = new prism.opus.Decoder({ rate: 48000, channels: 1, frameSize: 960 });
      const chunks = [];

      opusStream.pipe(decoder);

      let total = 0;
      decoder.on("data", (d) => {
        if (!d) return;
        chunks.push(d);
        total += d.length;
        // hard cap ~20s mono pcm16 at 48k: 48000*2*20=1,920,000 bytes
        if (total > 2_000_000) {
          try { opusStream.destroy(); } catch {}
        }
      });

      decoder.on("end", async () => {
        try {
          if (total < 20000) return; // too small
          const username = (await client.users.fetch(userId).catch(() => null))?.username || userId;
          const pcmBuf = Buffer.concat(chunks);
          const filePath = path.join(RECORDINGS_DIR, `${Date.now()}_${userId}.wav`);
          writeWav(filePath, pcmBuf);
          out("segment", {
            userId,
            username,
            filePath,
            guildId: state.joined.guildId,
            channelId: state.joined.channelId,
          });
        } catch (e) {
          out("segment_write_error", { error: String(e?.message || e) });
        }
      });

      decoder.on("error", () => {});
      opusStream.on("error", () => {});
    } catch (e) {
      out("receiver_error", { error: String(e?.message || e) });
    }
  });

  return { ok: true, joined: state.joined };
}

async function leave() {
  const conn = state.joined.guildId ? getVoiceConnection(state.joined.guildId) : null;
  try { conn?.destroy(); } catch {}
  state.joined = { guildId: "", channelId: "", channelName: "" };
  out("status", { ready: state.ready, userTag: state.userTag, joined: state.joined });
  return { ok: true };
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    return res.end();
  }

  try {
    if (req.method === "GET" && u.pathname === "/status") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ ok: true, ready: state.ready, userTag: state.userTag, joined: state.joined }));
    }

    if (req.method === "GET" && u.pathname === "/guilds") {
      const data = await listGuilds();
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ ok: true, guilds: data }));
    }

    if (req.method === "GET" && u.pathname === "/voice-channels") {
      const guildId = String(u.searchParams.get("guildId") || "");
      const data = await listVoiceChannels(guildId);
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ ok: true, channels: data }));
    }

    if (req.method === "POST" && u.pathname === "/join") {
      const body = await new Promise((resolve) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); }
        });
      });
      const data = await join(String(body.guildId || ""), String(body.channelId || ""));
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify(data));
    }

    if (req.method === "POST" && u.pathname === "/leave") {
      const data = await leave();
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify(data));
    }

    res.statusCode = 404;
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify({ error: "NOT_FOUND" }));
  } catch (e) {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
});

if (!TOKEN) {
  out("status", { ready: false, userTag: "", joined: state.joined, error: "NO_DISCORD_BOT_TOKEN" });
} else {
  client.login(TOKEN).catch((e) => {
    out("discord_login_error", { error: String(e?.message || e) });
  });
}

server.listen(PORT, "127.0.0.1", () => {
  out("bot_http_listening", { port: PORT });
});
