import { useEffect, useMemo, useRef, useState } from "react";
import { apiGet, apiPost } from "./api.js";
import "./styles/app.css";

const LS_KEY = "livetranslator_history_v1";

function loadHistory() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveHistory(items) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(items.slice(0, 50)));
  } catch {
    // ignore
  }
}

export default function App() {
  const [text, setText] = useState("");
  const [sourceLanguage, setSourceLanguage] = useState("English");
  const [targetLanguage, setTargetLanguage] = useState("Spanish");
  const [translatedText, setTranslatedText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [history, setHistory] = useState(() => loadHistory());

  // Discord voice translator state
  const [discord, setDiscord] = useState({ ok: false, bot: { running: false }, myLanguage: "English", users: {} });
  const [speakTranslations, setSpeakTranslations] = useState(() => {
    try { return localStorage.getItem("lt_speak_translations") === "1"; } catch { return false; }
  });

  const [guilds, setGuilds] = useState([]);
  const [channels, setChannels] = useState([]);
  const [guildId, setGuildId] = useState("");
  const [channelId, setChannelId] = useState("");
  const [discordError, setDiscordError] = useState("");
  const [liveFeed, setLiveFeed] = useState([]); // newest first
  const lastEventIdRef = useRef(0);
  const usersRef = useRef({});

  function langNameToBCP47(name) {
    const n = String(name || "").trim().toLowerCase();
    if (!n) return "en-US";
    const map = {
      english: "en-US",
      spanish: "es-ES",
      french: "fr-FR",
      german: "de-DE",
      italian: "it-IT",
      japanese: "ja-JP",
      chinese: "zh-CN",
      korean: "ko-KR",
      russian: "ru-RU",
      portuguese: "pt-BR",
      arabic: "ar-SA",
    };
    return map[n] || "en-US";
  }

  function speakText(textToSpeak, languageName) {
    try {
      const t = String(textToSpeak || "").trim();
      if (!t) return;
      if (typeof window === "undefined" || !window.speechSynthesis) return;
      const u = new SpeechSynthesisUtterance(t);
      u.lang = langNameToBCP47(languageName);
      window.speechSynthesis.speak(u);
    } catch {}
  }


  useEffect(() => {
    saveHistory(history);
  }, [history]);

  useEffect(() => {
    try { localStorage.setItem("lt_speak_translations", speakTranslations ? "1" : "0"); } catch {}
  }, [speakTranslations]);

  useEffect(() => {
    // keep ref in sync (used by poll)
    usersRef.current = discord?.users || {};
  }, [discord]);

  async function refreshDiscordStatus() {
    try {
      const st = await apiGet("/api/discord/status");
      setDiscord(st);
      setDiscordError("");
    } catch (e) {
      setDiscordError(String(e?.message || e));
    }
  }

  // Token is loaded from your env / env shortcut automatically.

  async function restartDiscordBot() {
    setDiscordError("");
    try {
      await apiPost("/api/discord/restart", {});
      await refreshDiscordStatus();
    } catch (e) {
      setDiscordError(String(e?.message || e));
    }
  }

  async function pollDiscordEvents() {
    try {
      const since = lastEventIdRef.current || 0;
      const r = await apiGet(`/api/discord/events?since=${since}`);
      const events = Array.isArray(r?.events) ? r.events : [];
      if (typeof r?.lastId === "number") lastEventIdRef.current = r.lastId;

      if (events.length) {
        const translated = events.filter((e) => e?.type === "segment_translated");
        if (translated.length) {
          // Optional: speak the translation
          if (speakTranslations) {
            try {
              const ordered = [...translated].sort((a, b) => (a.ts || 0) - (b.ts || 0));
              for (const t of ordered) {
                const payload = t.payload || {};
                speakText(payload.translatedText, payload.to || discord?.myLanguage || "English");
              }
            } catch {}
          }

          setLiveFeed((prev) => {
            const next = [...translated.map((t) => ({
              ts: t.ts,
              id: t.payload?.id,
              userId: t.payload?.userId,
              username: t.payload?.username,
              from: t.payload?.from,
              to: t.payload?.to,
              transcript: t.payload?.transcript,
              translatedText: t.payload?.translatedText,
            })), ...prev].slice(0, 50);
            return next;
          });

          // auto-add unknown users with Auto language
          const current = usersRef.current || {};
          let changed = false;
          const nextUsers = { ...current };
          for (const t of translated) {
            const uid = t.payload?.userId;
            if (!uid) continue;
            if (!nextUsers[uid]) {
              nextUsers[uid] = { language: "Auto", username: t.payload?.username || uid };
              changed = true;
            } else if (!nextUsers[uid]?.username && t.payload?.username) {
              nextUsers[uid] = { ...nextUsers[uid], username: t.payload.username };
              changed = true;
            }
          }
          if (changed) {
            await apiPost("/api/discord/settings", { myLanguage: discord?.myLanguage || "English", users: nextUsers });
            await refreshDiscordStatus();
          }
        }
      }
    } catch {
      // ignore poll errors
    }
  }

  useEffect(() => {
    refreshDiscordStatus();
    const t = setInterval(() => {
      pollDiscordEvents();
    }, 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadGuilds() {
    setDiscordError("");
    if (!discord?.tokenPresent) {
      setDiscordError("DISCORD_BOT_TOKEN is not set");
      return;
    }
    try {
      const r = await apiGet("/api/discord/guilds");
      setGuilds(Array.isArray(r?.guilds) ? r.guilds : []);
    } catch (e) {
      setDiscordError(String(e?.message || e));
    }
  }

  async function loadVoiceChannels(nextGuildId) {
    const g = String(nextGuildId || "");
    if (!g) return;
    setDiscordError("");
    if (!discord?.tokenPresent) {
      setDiscordError("DISCORD_BOT_TOKEN is not set");
      return;
    }
    try {
      const r = await apiGet(`/api/discord/voice-channels?guildId=${encodeURIComponent(g)}`);
      setChannels(Array.isArray(r?.channels) ? r.channels : []);
    } catch (e) {
      setDiscordError(String(e?.message || e));
    }
  }

  async function joinVoice() {
    setDiscordError("");
    if (!discord?.tokenPresent) {
      setDiscordError("DISCORD_BOT_TOKEN is not set");
      return;
    }
    try {
      await apiPost("/api/discord/join", { guildId, channelId });
      await refreshDiscordStatus();
    } catch (e) {
      setDiscordError(String(e?.message || e));
    }
  }

  async function leaveVoice() {
    setDiscordError("");
    try {
      await apiPost("/api/discord/leave", {});
      await refreshDiscordStatus();
    } catch (e) {
      setDiscordError(String(e?.message || e));
    }
  }

  async function updateDiscordSettings(nextMyLang, nextUsers) {
    setDiscordError("");
    try {
      await apiPost("/api/discord/settings", {
        myLanguage: nextMyLang,
        users: nextUsers,
      });
      await refreshDiscordStatus();
    } catch (e) {
      setDiscordError(String(e?.message || e));
    }
  }

  const canTranslate = useMemo(() => {
    return text.trim().length > 0 && sourceLanguage.trim() && targetLanguage.trim();
  }, [text, sourceLanguage, targetLanguage]);

  async function onTranslate() {
    if (!canTranslate) return;
    setLoading(true);
    setError("");
    setTranslatedText("");

    try {
      const r = await apiPost("/api/live-translator/translate", {
        text,
        sourceLanguage,
        targetLanguage,
      });

      if (r?.translatedText) {
        setTranslatedText(r.translatedText);
        const entry = {
          ts: Date.now(),
          sourceLanguage,
          targetLanguage,
          text,
          translatedText: r.translatedText,
        };
        setHistory((prev) => [entry, ...prev].slice(0, 50));
      } else {
        throw new Error(r?.error || "Translation failed");
      }
    } catch (e) {
      setError(String(e?.message || e));
    } finally {
      setLoading(false);
    }
  }

  function onPickHistory(h) {
    setSourceLanguage(h.sourceLanguage || "English");
    setTargetLanguage(h.targetLanguage || "Spanish");
    setText(h.text || "");
    setTranslatedText(h.translatedText || "");
    setError("");
  }

  function clearHistory() {
    setHistory([]);
    try { localStorage.removeItem(LS_KEY); } catch {}
  }

  return (
    <div className="app">
      <div className="card">
        <div className="header">
          <div>
            <div className="title">Live Translator</div>
            <div className="subtitle">
              Local standalone tool. Uses Groq if <span className="mono">GROQ_API_KEY</span> is set.
            </div>
          </div>
          <div className="badge">Standalone</div>
        </div>

        <div className="hr" />

        <div className="sectionTitle">Discord Voice Translator (Bot)</div>
        <div className="note" style={{ marginTop: 6 }}>
          Uses <span className="mono">DISCORD_BOT_TOKEN</span> from your <span className="mono">.env</span> / env shortcut (and <span className="mono">GROQ_API_KEY</span> for speech → text).
        </div>

        <div className="row" style={{ marginTop: 10, gap: 10, flexWrap: "wrap" }}>
          <div className="badge" title={discord?.bot?.lastError || ""}>
            Bot: {!discord?.tokenPresent ? "Needs Token" : (discord?.bot?.running ? "Running" : "Stopped")}
          </div>
          <button className="btn" onClick={refreshDiscordStatus}>Refresh</button>
          <button className="btn" onClick={restartDiscordBot}>Restart bot</button>
          <button className="btn" onClick={loadGuilds} disabled={!discord?.tokenPresent}>Load servers</button>
        </div>

        <div className="formRow" style={{ marginTop: 10 }}>
          <div className="field col">
            <div className="label">My language (what I hear)</div>
            <div className="note" style={{ marginTop: 6, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                <input type="checkbox" checked={speakTranslations} onChange={(e) => setSpeakTranslations(e.target.checked)} />
                <span>Speak translations</span>
              </label>
            </div>
            <input
              className="input"
              value={discord?.myLanguage || "English"}
              onChange={(e) => updateDiscordSettings(e.target.value, discord?.users || {})}
              placeholder="English"
            />
          </div>
        </div>

        <div className="formRow" style={{ marginTop: 10 }}>
          <div className="field col">
            <div className="label">Server</div>
            <select
              className="input"
              value={guildId}
              disabled={!discord?.tokenPresent}
              onChange={async (e) => {
                const g = e.target.value;
                setGuildId(g);
                setChannelId("");
                setChannels([]);
                await loadVoiceChannels(g);
              }}
            >
              <option value="">Select…</option>
              {guilds.map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
          </div>

          <div className="field col">
            <div className="label">Voice channel</div>
            <select
              className="input"
              value={channelId}
              onChange={(e) => setChannelId(e.target.value)}
              disabled={!guildId || !discord?.tokenPresent}
            >
              <option value="">Select…</option>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>

          <div className="field" style={{ minWidth: 220 }}>
            <div className="label">&nbsp;</div>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn btnPrimary" onClick={joinVoice} disabled={!guildId || !channelId || !discord?.tokenPresent}>
                Join
              </button>
              <button className="btn" onClick={leaveVoice}>
                Leave
              </button>
            </div>
          </div>
        </div>

        {discordError ? (
          <div className="errorRow">
            <div className="error" style={{ flex: 1 }}>{discordError}</div>
          </div>
        ) : (!discordError && discord?.bot?.lastError ? (
          <div className="errorRow">
            <div className="error" style={{ flex: 1 }}>{String(discord.bot.lastError).slice(0, 220)}</div>
          </div>
        ) : null)}

        <div className="row" style={{ marginTop: 10, alignItems: "flex-start" }}>
          <div className="col" style={{ flex: 1 }}>
            <div className="label">Friends (set their spoken language)</div>
            <div className="note" style={{ marginTop: 6 }}>
              When a friend speaks, they will show up here.
            </div>
          </div>
        </div>

        <div style={{ marginTop: 10, display: "grid", gap: 10 }}>
          {Object.keys(discord?.users || {}).length === 0 ? (
            <div className="note">No speakers yet.</div>
          ) : (
            Object.entries(discord.users).map(([uid, u]) => (
              <div key={uid} className="quadBtn" style={{ cursor: "default" }}>
                <div className="quadTitle">{u?.username || uid}</div>
                <div className="row" style={{ gap: 10, marginTop: 8, flexWrap: "wrap" }}>
                  <div className="field col" style={{ minWidth: 220 }}>
                    <div className="label">Their language</div>
                    <input
                      className="input"
                      value={u?.language || "Auto"}
                      onChange={(e) => {
                        const nextUsers = { ...(discord.users || {}) };
                        nextUsers[uid] = { ...(nextUsers[uid] || {}), language: e.target.value, username: u?.username || uid };
                        updateDiscordSettings(discord?.myLanguage || "English", nextUsers);
                      }}
                      placeholder="Auto / Japanese / ..."
                    />
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="hr" />

        <div className="label">Live translated feed (last 50)</div>
        <div style={{ marginTop: 10, display: "grid", gap: 10 }}>
          {liveFeed.length === 0 ? (
            <div className="note">No translated speech yet.</div>
          ) : (
            liveFeed.map((f) => (
              <div key={String(f.ts) + String(f.id || "")} className="quadBtn" style={{ cursor: "default" }}>
                <div className="quadTitle">{f.username || f.userId}</div>
                <div className="quadSub">{new Date(f.ts).toLocaleTimeString()} • {f.from || "Auto"} → {f.to || "English"}</div>
                <div className="note" style={{ marginTop: 8, whiteSpace: "pre-wrap" }}>
                  {f.translatedText || ""}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="hr" />

        <div className="formRow">
          <div className="field col">
            <div className="label">Source language</div>
            <input
              className="input"
              value={sourceLanguage}
              onChange={(e) => setSourceLanguage(e.target.value)}
              placeholder="English"
            />
          </div>

          <div className="field col">
            <div className="label">Target language</div>
            <input
              className="input"
              value={targetLanguage}
              onChange={(e) => setTargetLanguage(e.target.value)}
              placeholder="Spanish"
            />
          </div>

          <div className="field" style={{ minWidth: 180 }}>
            <div className="label">&nbsp;</div>
            <button className="btn btnPrimary" onClick={onTranslate} disabled={!canTranslate || loading}>
              {loading ? "Translating…" : "Translate"}
            </button>
          </div>
        </div>

        <div className="field">
          <div className="label">Input</div>
          <textarea
            className="textarea"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Type or paste speech/text here…"
          />
        </div>

        {error ? (
          <div className="errorRow">
            <div className="error" style={{ flex: 1 }}>{error}</div>
          </div>
        ) : null}

        <div className="field">
          <div className="label">Output</div>
          <textarea className="textarea" value={translatedText} readOnly placeholder="Translated text shows here…" />
        </div>

        <div className="hr" />

        <div className="row" style={{ alignItems: "flex-start" }}>
          <div className="col">
            <div className="label">History (last 50)</div>
            <div className="note" style={{ marginTop: 6 }}>
              Click an item to re-load it.
            </div>
          </div>
          <div>
            <button className="btn" onClick={clearHistory} disabled={history.length === 0}>
              Clear history
            </button>
          </div>
        </div>

        <div style={{ marginTop: 10, display: "grid", gap: 10 }}>
          {history.length === 0 ? (
            <div className="note">No history yet.</div>
          ) : (
            history.map((h) => (
              <button
                key={h.ts}
                className="quadBtn"
                onClick={() => onPickHistory(h)}
                title="Load this translation"
              >
                <div className="quadTitle">
                  {h.sourceLanguage} → {h.targetLanguage}
                </div>
                <div className="quadSub">
                  {new Date(h.ts).toLocaleString()} • {String(h.text || "").slice(0, 120)}
                </div>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
