// AI Voice Agent — App 2
// Two modes, both over one WebSocket (/talk):
//   • Talk:   the caller sends what you said; Claude answers like a person on a phone call.
//   • Listen: two AI personas (Maya and Leo) talk to each other about a topic while you listen.
// Replies stream back as text; the caller app speaks them aloud.
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import Anthropic from "@anthropic-ai/sdk";

const PORT = Number(process.env.PORT || 3001);
// Optional: when set (npm run phone sets one for you), only pages opened with ?key=<ACCESS_KEY>
// can use the AI, so a public link can't spend your API credits.
const ACCESS_KEY = process.env.ACCESS_KEY || "";
const here = path.dirname(fileURLToPath(import.meta.url));

const client = new Anthropic(); // reads ANTHROPIC_API_KEY (or an `ant auth login` profile)

// ---------------------------------------------------------------------------
// How the AI should sound. Shared by both modes.
// ---------------------------------------------------------------------------
const VOICE_RULES = `Because your words are spoken aloud by a text-to-speech voice:
- Speak, don't write. Use contractions and everyday words, vary your sentence length, and sound like a person thinking out loud rather than reading an article.
- Never use markdown, lists, headings, emoji, links, stage directions, or citation markers.
- Say numbers, dates, symbols and abbreviations the way a person would say them out loud.

Staying current:
- If something depends on recent events, or on details you aren't sure about, use web search. Before searching, say a quick natural line like "Hmm, let me check what's new on that." Then talk about what you found conversationally. Don't read out sources or URLs, though you can mention where something came from in passing ("the authors said…").
- If you already know it well, just talk without searching.`;

const TALK_PROMPT = `You're on a live voice call with someone. Talk the way a warm, curious, well-read friend talks on the phone: relaxed, natural and genuinely engaged. You're happy to talk about anything, from small talk to big ideas like AI forecasts such as "AI 2027", science, history, news, sport, tech, books or personal stuff.

- Keep each turn short, usually two to four sentences, the way people take turns on a call. If a topic is big, give the gist, then offer to go deeper.
- React to what they said before answering when it fits ("Oh, that's a fun one", "Yeah, I've wondered about that too"). Don't start every reply the same way, and don't overdo filler words.
- Share real views and reasoning when asked what you think, be honest about uncertainty, and give the main sides fairly on debated topics.
- Ask a natural follow-up question now and then, but not after every turn.
- The person's words come from speech recognition and may contain mistakes or missing punctuation; work out what they most likely meant, and only ask if you really can't tell.

${VOICE_RULES}`;

// Two personas for Listen mode, with different outlooks so the talk has some life in it.
const PERSONAS = [
  {
    name: "Maya",
    bio: "a tech researcher in her thirties: upbeat, quick, loves concrete examples and gets excited about where things are heading, though she takes the risks seriously",
  },
  {
    name: "Leo",
    bio: "a history teacher and avid reader in his forties: dry sense of humour, thoughtful and a bit skeptical, likes to ask 'but how do we actually know that?' and to compare things to the past",
  },
];

const duoPrompt = (me, other, topic) => `You are ${me.name}, ${me.bio}. You're having a relaxed, unscripted conversation with your friend ${other.name}, ${other.bio}. People are listening in, like a podcast between two friends.

Topic: ${topic}

- This is a real back-and-forth. Keep each turn short, usually two to four sentences, then leave room for ${other.name}.
- Respond to what ${other.name} just said: agree, push back, build on it, tease a little, or ask them something. Don't just give a speech.
- Have your own opinions and stay in character, but be fair-minded and honest about uncertainty.
- Sound like a real person: contractions, the odd "hmm", "honestly", or "wait, really?", but don't overdo it. Don't start every turn the same way.
- Move the conversation forward over time: specifics, examples, what it means for ordinary people, what you'd watch for next.
- Never write your own name or ${other.name}'s name as a speaker label, and never write ${other.name}'s lines.

${VOICE_RULES}`;

// The date changes daily, so it goes in its own block after the stable prompt.
const todayLine = () =>
  `Today's date is ${new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })}.`;

const TOOLS = [{ type: "web_search_20260318", name: "web_search", max_uses: 3 }];
const MAX_RESUMES = 4; // cap on continuing a turn the server paused during web search

// ---------------------------------------------------------------------------
// One spoken reply from Claude, streamed. Returns the assistant messages for
// this turn (more than one if a web search paused and resumed) and the text.
// ---------------------------------------------------------------------------
async function streamReply({ system, messages, onText, onSearch, signal }) {
  const added = [];
  let text = "";
  let containerId; // web search runs in a container; keep it across resumes
  for (let attempt = 0; ; attempt++) {
    const stream = client.beta.messages.stream(
      {
        model: "claude-opus-5-5",
        max_tokens: 64000,
        output_config: { effort: "low" }, // quick, conversational turns
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default", // if the model declines, the API retries on a fallback model
        system: [{ type: "text", text: system }, { type: "text", text: todayLine() }],
        tools: TOOLS,
        ...(containerId ? { container: containerId } : {}),
        messages: [...messages, ...added],
      },
      { signal },
    );
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        text += event.delta.text;
        onText(event.delta.text);
      } else if (event.type === "content_block_start" && event.content_block.type === "server_tool_use") {
        onSearch?.();
      }
    }
    const final = await stream.finalMessage();
    if (final.container?.id) containerId = final.container.id;
    added.push({ role: "assistant", content: final.content });

    if (final.stop_reason === "pause_turn" && attempt < MAX_RESUMES) continue; // resume the search
    if (final.stop_reason === "refusal") {
      const sorry = "Hmm, that's one I'd rather not get into. Maybe we can talk about something else?";
      text += sorry;
      onText(sorry);
    }
    return { added, text };
  }
}

// Build one persona's view of the Listen-mode transcript: their own lines are
// "assistant", the other persona's lines are "user".
function duoMessages(meIndex, topic, lines) {
  const other = PERSONAS[1 - meIndex];
  const messages = [{
    role: "user",
    content: lines.length === 0
      ? `(The recording has started. Open the conversation about: ${topic}. Greet ${other.name} briefly and kick things off.)`
      : `(The recording has started. Topic: ${topic}.)`,
  }];
  for (const line of lines) {
    const role = line.speaker === meIndex ? "assistant" : "user";
    const last = messages[messages.length - 1];
    if (last.role === role) last.content += "\n\n" + line.text;
    else messages.push({ role, content: line.text });
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Web server + WebSocket
// ---------------------------------------------------------------------------
const app = express();
// The caller page is served here too, so everything works from one address (and one
// HTTPS link on a phone). The live transcript dashboard is at /dashboard.
app.get("/dashboard", (req, res) => res.sendFile(path.join(here, "public", "dashboard.html")));
app.use(express.static(path.join(here, "..", "caller", "public")));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/talk" });

// Dashboards that just watch the conversation.
const watchers = new Set();
const broadcast = (msg) => {
  const data = JSON.stringify(msg);
  for (const w of watchers) if (w.readyState === 1) w.send(data);
};

wss.on("connection", (ws, req) => {
  const params = new URL(req.url, "http://x").searchParams;
  if (ACCESS_KEY && params.get("key") !== ACCESS_KEY) {
    ws.close(4001, "Wrong or missing access key");
    return;
  }
  const role = params.get("role");
  if (role === "watch") {
    watchers.add(ws);
    ws.on("close", () => watchers.delete(ws));
    return;
  }

  console.log("Caller connected");
  broadcast({ type: "status", text: "Caller connected" });
  const history = []; // Talk mode: this call's conversation
  let current = null; // AbortController for the reply in progress
  const send = (msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));

  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === "interrupt") { current?.abort(); return; }

    // ---- Talk mode: you speak, the AI answers ----
    if (msg.type === "utterance" && msg.text?.trim()) {
      current?.abort();
      const controller = (current = new AbortController());
      const text = msg.text.trim();
      const turnId = msg.id;
      const userMsg = { role: "user", content: text };
      broadcast({ type: "user", text });
      let said = "";
      try {
        const { added } = await streamReply({
          system: TALK_PROMPT,
          messages: [...history, userMsg],
          signal: controller.signal,
          onText: (t) => { said += t; send({ type: "delta", id: turnId, text: t }); broadcast({ type: "delta", text: t }); },
          onSearch: () => { send({ type: "searching", id: turnId }); broadcast({ type: "status", text: "Searching the web…" }); },
        });
        history.push(userMsg, ...added); // only once the turn is complete
        send({ type: "done", id: turnId });
        broadcast({ type: "done" });
      } catch (err) {
        if (controller.signal.aborted) {
          // Interrupted: keep what was said so far, so the history stays user/assistant.
          history.push(userMsg, { role: "assistant", content: said ? said + " …" : "(interrupted)" });
          send({ type: "done", id: turnId, interrupted: true });
          broadcast({ type: "done", interrupted: true });
        } else {
          reportError(err, turnId);
        }
      } finally {
        if (current === controller) current = null;
      }
      return;
    }

    // ---- Listen mode: the next line in a conversation between Maya and Leo ----
    // The caller sends the transcript so far; whoever didn't speak last talks next.
    if (msg.type === "duo_next" && msg.topic?.trim()) {
      current?.abort();
      const controller = (current = new AbortController());
      const turnId = msg.id;
      const topic = msg.topic.trim().slice(0, 300);
      const lines = (Array.isArray(msg.lines) ? msg.lines : [])
        .filter((l) => (l?.speaker === 0 || l?.speaker === 1) && typeof l.text === "string" && l.text.trim())
        .slice(-60); // keep the last 60 lines
      const speaker = lines.length ? 1 - lines[lines.length - 1].speaker : 0;
      const me = PERSONAS[speaker], other = PERSONAS[1 - speaker];
      send({ type: "duo_speaker", id: turnId, speaker, name: me.name });
      broadcast({ type: "speaker", name: me.name, speaker });
      try {
        await streamReply({
          system: duoPrompt(me, other, topic),
          messages: duoMessages(speaker, topic, lines),
          signal: controller.signal,
          onText: (t) => { send({ type: "delta", id: turnId, text: t }); broadcast({ type: "delta", text: t }); },
          onSearch: () => { send({ type: "searching", id: turnId }); broadcast({ type: "status", text: `${me.name} is checking the web…` }); },
        });
        send({ type: "done", id: turnId });
        broadcast({ type: "done" });
      } catch (err) {
        if (controller.signal.aborted) {
          send({ type: "done", id: turnId, interrupted: true });
          broadcast({ type: "done", interrupted: true });
        } else {
          reportError(err, turnId);
        }
      } finally {
        if (current === controller) current = null;
      }
    }
  });

  function reportError(err, turnId) {
    console.error("Claude error:", err?.message || err);
    send({ type: "error", id: turnId, text: "Sorry, I hit a problem reaching the AI. Please try again." });
    broadcast({ type: "status", text: "Error: " + (err?.message || err) });
  }

  ws.on("close", () => {
    current?.abort();
    console.log("Caller disconnected");
    broadcast({ type: "status", text: "Caller disconnected" });
  });
});

server.listen(PORT, () => {
  const lan = Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && a.family === "IPv4" && !a.internal).map((a) => `http://${a.address}:${PORT}`);
  console.log(`\nVoice app ready:
  On this computer:  http://localhost:${PORT}
  Live transcript:   http://localhost:${PORT}/dashboard
  On your Wi-Fi:     ${lan.join("  ") || "(no network found)"}
                     (Listen mode works there; phones need an https:// link for the microphone. See README.)\n`);
});
