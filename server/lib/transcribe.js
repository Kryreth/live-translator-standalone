import fs from "fs";

export async function transcribeWithGroq({ filePath, languageHint }) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    const err = new Error("NO_GROQ_KEY");
    err.code = "NO_GROQ_KEY";
    throw err;
  }

  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error("AUDIO_FILE_NOT_FOUND");
  }

  const buf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append("file", new Blob([buf], { type: "audio/wav" }), "segment.wav");
  form.append("model", process.env.LIVETRANSLATOR_STT_MODEL || "whisper-large-v3");

  // Optional hints
  if (languageHint && languageHint !== "Auto") {
    form.append("language", String(languageHint));
  }

  const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
  });

  if (!r.ok) {
    const t = await r.text().catch(() => "");
    throw new Error(`TRANSCRIBE_FAILED_${r.status}_${String(t).slice(0, 200)}`);
  }

  const json = await r.json();
  const text = json?.text || "";
  return String(text).trim();
}
