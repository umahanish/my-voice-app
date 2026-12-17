// Free local AI model through Ollama (https://ollama.com): no account, no API key, no cost.
// Used when the agent is started with `npm run local`.
//
// Setup once:  install Ollama, then run   ollama pull llama3.1:8b
// It uses a model you've already downloaded; to choose one:  npm run local -- --model <name>

export const OLLAMA_URL = (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
// Choose a model with  npm run local -- --model llama3.2  (works on Windows, Mac and Linux)
// or the LOCAL_MODEL environment variable. If neither is set, one you've downloaded is picked.
const argIndex = process.argv.indexOf("--model");
const WANTED = (argIndex > 0 && process.argv[argIndex + 1]) || process.env.LOCAL_MODEL || "";
// Well-known chat models, best first, used when picking automatically.
const FAMILIES = ["llama3.1:8b", "llama3.1", "llama3.2", "llama3.3", "llama3", "qwen3", "qwen2.5", "gemma3", "gemma2", "mistral", "phi4", "phi3", "llama"];
const PREFERRED = "llama3.1:8b";
let current = null; // the model actually in use, once found

export const localModelName = () => current || WANTED || PREFERRED;

// An error with a plain-language explanation for the page.
export class LocalModelError extends Error {
  constructor(userMessage) { super(userMessage); this.userMessage = userMessage; }
}

const NOT_RUNNING = `Ollama isn't running. Open the Ollama app (or run "ollama serve" in a terminal), then try again.`;

async function installedModels() {
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`);
    const tags = await res.json();
    return (tags.models || []).map((m) => m.name);
  } catch {
    throw new LocalModelError(NOT_RUNNING);
  }
}

// Picks the model to use: the one you chose, otherwise the best well-known chat model you've
// downloaded (llama3.1:8b first), otherwise any downloaded model that can chat.
async function resolveModel() {
  const names = await installedModels();
  if (!names.length) throw new LocalModelError(`Ollama has no models downloaded yet. In a terminal, run:  ollama pull ${PREFERRED}`);
  let match;
  if (WANTED) {
    match = names.find((n) => n === WANTED || n === `${WANTED}:latest`);
    if (!match) throw new LocalModelError(`The model "${WANTED}" isn't downloaded in Ollama. Run:  ollama pull ${WANTED}   (models you have: ${names.join(", ")}; or leave out --model to pick one automatically)`);
  } else {
    for (const family of FAMILIES) {
      match = names.find((n) => n === family || n.startsWith(family + ":") || n.startsWith(family + "-"));
      if (match) break;
    }
    // Otherwise any model that can chat (embedding-only models can't).
    match ||= names.find((n) => !/embed|nomic|bge|minilm|rerank/i.test(n));
    if (!match) throw new LocalModelError(`Your Ollama models (${names.join(", ")}) can't chat. Run:  ollama pull ${PREFERRED}`);
  }
  current = match;
  return match;
}

// Checked at startup, so problems show up in the terminal straight away.
export async function checkLocalModel() {
  try {
    return { model: await resolveModel() };
  } catch (err) {
    return { problem: err.userMessage || String(err) };
  }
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
export async function streamLocalReply(args, retried = false) {
  const { system, messages, onText, signal, numCtx } = args;
  if (!current) await resolveModel();
  let res;
  try {
    res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      model: current,
      stream: true,
      // num_ctx: how much text the model can take in; Explain it mode asks for more room.
      options: { temperature: 0.8, ...(numCtx ? { num_ctx: numCtx } : {}) },
      messages: [
        { role: "system", content: system },
        ...messages.map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content : textOf(m.content) })),
      ],
    }),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    current = null;
    throw new LocalModelError(NOT_RUNNING);
  }
  if (res.status === 404 && !retried) {
    // The model was removed or renamed since we picked it: pick again and retry once.
    current = null;
    return streamLocalReply(args, true);
  }
  if (!res.ok) {
    let detail = await res.text().catch(() => "");
    try { detail = JSON.parse(detail).error || detail; } catch {}
    throw new LocalModelError(`Ollama couldn't run "${current}": ${detail.slice(0, 200)}` +
      (/memory/i.test(detail) ? `  Try a smaller model:  ollama pull llama3.2   then start with:  npm run local -- --model llama3.2` : ""));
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
      if (data.error) throw new LocalModelError(`Ollama: ${data.error}`);
      const piece = filter(data.message?.content || "");
      if (piece) { text += piece; onText(piece); }
    }
  }
  return { added: [{ role: "assistant", content: text }], text };
}

const textOf = (blocks) => blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
