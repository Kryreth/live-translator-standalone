export async function translateWithGroq({ text, sourceLanguage, targetLanguage, model }) {
  const key = process.env.GROQ_API_KEY || process.env.GROQ_KEY || "";
  if (!key) {
    const err = new Error("GROQ_API_KEY is not set");
    err.code = "NO_GROQ_KEY";
    throw err;
  }

  const m = model || process.env.GROQ_MODEL || "llama-3.3-70b-versatile";

  const body = {
    model: m,
    messages: [
      {
        role: "system",
        content:
          "You are a streaming-friendly translation engine. " +
          "Translate user speech as cleanly and naturally as possible while preserving meaning, emotion, and style. " +
          "Do not add explanations or commentary. Output only the translated text.",
      },
      {
        role: "user",
        content: `Translate from ${sourceLanguage} to ${targetLanguage}: ${text}`,
      },
    ],
    temperature: 0.2,
    max_tokens: 512,
  };

  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  });

  if (!r.ok) {
    const raw = await r.text().catch(() => "");
    const e = new Error(`Groq request failed: ${r.status}`);
    e.status = r.status;
    e.raw = raw;
    throw e;
  }

  const json = await r.json();
  const out = json?.choices?.[0]?.message?.content;
  return String(out || "").trim();
}
