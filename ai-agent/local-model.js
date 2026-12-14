// Free local AI model through Ollama (https://ollama.com): no account, no API key, no cost.
// Used when the agent is started with `npm run local`.
//
// Setup once:  install Ollama, then run   ollama pull llama3.1:8b
// Use another model with:  LOCAL_MODEL=<name> npm run local   (any model from `ollama list`)

export const OLLAMA_URL = (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
export const LOCAL_MODEL = process.env.LOCAL_MODEL || "llama3.1:8b";

const HELP = `To use the free local model:
  1. Install Ollama from https://ollama.com and open it.
  2. In a terminal, run:  ollama pull ${LOCAL_MODEL}
  3. Start this app again with:  npm run local`;

// Checked at startup, so problems show up in the terminal straight away.
export async function checkLocalModel() {
  let tags;
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`);
    tags = await res.json();
  } catch {
    return `⚠️  Ollama isn't running at ${OLLAMA_URL}.\n${HELP}`;
  }
  const names = (tags.models || []).map((m) => m.name);
  const wanted = LOCAL_MODEL.includes(":") ? LOCAL_MODEL : `${LOCAL_MODEL}:latest`;
  if (!names.includes(wanted)) {
    return `⚠️  The model "${LOCAL_MODEL}" isn't downloaded yet. Run:  ollama pull ${LOCAL_MODEL}` +
      (names.length ? `\n   (Models you have: ${names.join(", ")}. Pick one with LOCAL_MODEL=<name> npm run local)` : "");
  }
  return null;
}

// Some local models "think out loud" inside <think>…</think> before answering. That must not be
// spoken, so it's filtered out as the text streams in (a tag can be split across chunks).
function thinkFilter() {
  let inThink = false, held = "";
  return (chunk) => {
    let s = held + chunk, out = "";
    held = "";
    while (s) {
      const tag = inThink ? "</think>" : "<think>";
      const i = s.indexOf(tag);
      if (i >= 0) {
        if (!inThink) out += s.slice(0, i);
        s = s.slice(i + tag.length);
        inThink = !inThink;
        continue;
      }
      // Hold back a possible partial tag at the end, e.g. "<thi".
      let keep = 0;
      for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) if (tag.startsWith(s.slice(-k))) { keep = k; break; }
      if (!inThink) out += s.slice(0, s.length - keep);
      held = s.slice(s.length - keep);
      break;
    }
    return out;
  };
}

// Same shape as the Claude version in server.js: streams text to onText and returns
// the assistant message(s) to keep in the conversation history.
export async function streamLocalReply({ system, messages, onText, signal }) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      model: LOCAL_MODEL,
      stream: true,
      options: { temperature: 0.8 },
      messages: [
        { role: "system", content: system },
        ...messages.map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content : textOf(m.content) })),
      ],
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Ollama returned ${res.status}: ${detail.slice(0, 200)}`);
  }

  const filter = thinkFilter();
  const decoder = new TextDecoder();
  let text = "", buffer = "";
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const data = JSON.parse(line);
      if (data.error) throw new Error(`Ollama: ${data.error}`);
      const piece = filter(data.message?.content || "");
      if (piece) { text += piece; onText(piece); }
    }
  }
  return { added: [{ role: "assistant", content: text }], text };
}

const textOf = (blocks) => blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
