// AI Voice Agent — App 2
// Two modes, both over one WebSocket (/talk):
//   • Talk:   the caller sends what you said; Claude answers like a person on a phone call.
//   • Listen: two AI personas (Maya and Leo) talk to each other about a topic while you listen.
// Replies stream back as text; the caller app speaks them aloud.
//
// Which AI answers:
//   npm start        Claude (needs an API key or `ant auth login`). CLAUDE_MODEL picks the model.
//   npm run local    a free model on this computer through Ollama (no key, no cost; see local-model.js).
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import Anthropic from "@anthropic-ai/sdk";
import { localModelName, checkLocalModel, streamLocalReply } from "./local-model.js";

const PORT = Number(process.env.PORT || 3001);
// Only this computer can open the app (no phones or other devices on the network).
const HOST = "127.0.0.1";
const here = path.dirname(fileURLToPath(import.meta.url));

const USE_LOCAL = process.argv.includes("--local");

// Claude model. Cheaper options for long nonstop listening:
//   CLAUDE_MODEL=claude-sonnet-5-5  (about half the price)   CLAUDE_MODEL=claude-haiku-5-5  (cheapest)
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || "claude-opus-5-5";
const client = USE_LOCAL ? null : new Anthropic(); // reads ANTHROPIC_API_KEY (or an `ant auth login` profile)
const aiName = () => (USE_LOCAL ? `free local model (${localModelName()})` : `Claude (${CLAUDE_MODEL})`);

// ---------------------------------------------------------------------------
// How the AI should sound. Shared by both modes.
// ---------------------------------------------------------------------------
const VOICE_RULES = `Because your words are spoken aloud by a text-to-speech voice:
- Speak, don't write. Use contractions and everyday words, vary your sentence length, and sound like a person thinking out loud rather than reading an article.
- Never use markdown, lists, headings, emoji, links, stage directions, or citation markers.
- Say numbers, dates, symbols and abbreviations the way a person would say them out loud.
${USE_LOCAL ? `
Staying honest:
- You can't look things up. If something depends on recent events or details you're unsure of, say so naturally ("I might be out of date on this, but…") rather than making things up.` : `
Staying current:
- If something depends on recent events, or on details you aren't sure about, use web search. Before searching, say a quick natural line like "Hmm, let me check what's new on that." Then talk about what you found conversationally. Don't read out sources or URLs, though you can mention where something came from in passing ("the authors said…").
- If you already know it well, just talk without searching.`}`;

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
- This conversation keeps going for as long as people are listening, so keep it fresh: move on to new angles, related subtopics, stories, examples, what it means for ordinary people, what you'd watch for next. Never wrap up or say goodbye, and don't repeat points already made.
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
// Server-side refusal fallback is available on Opus and Sonnet, not Haiku.
const FALLBACKS = CLAUDE_MODEL.includes("haiku")
  ? {}
  : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };

function streamReply(args) {
  return USE_LOCAL ? streamLocalReply(args) : streamClaudeReply(args);
}

async function streamClaudeReply({ system, messages, onText, onSearch, signal }) {
  const added = [];
  let text = "";
  let containerId; // web search runs in a container; keep it across resumes
  for (let attempt = 0; ; attempt++) {
    const stream = client.beta.messages.stream(
      {
        model: CLAUDE_MODEL,
        max_tokens: 64000,
        output_config: { effort: "low" }, // quick, conversational turns
        ...FALLBACKS, // if the model declines, the API retries on a fallback model
        // Prompt caching: the instructions and the conversation so far are mostly the same on
        // every turn, so they're cached and re-read at a small fraction of the normal price.
        cache_control: { type: "ephemeral" }, // caches the growing conversation
        system: [
          { type: "text", text: system, cache_control: { type: "ephemeral" } }, // caches the instructions
          { type: "text", text: todayLine() },
        ],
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
    if (process.env.SHOW_USAGE) console.log("usage:", JSON.stringify(final.usage));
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

// Turns an error into a plain explanation with what to do about it.
function explainError(err) {
  if (err?.userMessage) return err.userMessage; // local model errors already explain themselves
  const msg = String(err?.message || err);
  const restart = "then stop the app (Ctrl+C) and run npm start again.";
  if (err instanceof Anthropic.AuthenticationError || /resolve authentication|api key|apiKey/i.test(msg))
    return `Claude couldn't sign in: no valid API key was found. Run "ant auth login" or set ANTHROPIC_API_KEY, ${restart} To use the free local model instead, run npm run local.`;
  if (err instanceof Anthropic.PermissionDeniedError)
    return `This Claude account isn't allowed to do that (${msg.slice(0, 120)}).`;
  if (err instanceof Anthropic.NotFoundError)
    return `The model ${CLAUDE_MODEL} isn't available to your Claude account. Try another one, for example CLAUDE_MODEL=claude-sonnet-5-5.`;
  if (err?.status === 402 || /credit balance|billing/i.test(msg))
    return "Your Claude account is out of credit. Add credit at platform.claude.com, or run npm run local to use the free local model.";
  if (err instanceof Anthropic.RateLimitError)
    return "Claude's usage limit was reached for now (too many requests, or a spending limit). Wait a minute and try again.";
  if (err instanceof Anthropic.APIConnectionError)
    return "Can't reach Claude. Check your internet connection.";
  return `The AI had a problem: ${msg.slice(0, 200)}`;
}

// Build one persona's view of the Listen-mode transcript: their own lines are
// "assistant", the other persona's lines are "user".
function duoMessages(meIndex, topic, lines, total) {
  const other = PERSONAS[1 - meIndex];
  const messages = [{
    role: "user",
    content: lines.length === 0
      ? `(The recording has started. Open the conversation about: ${topic}. Greet ${other.name} briefly and kick things off.)`
      : total > lines.length
        ? `(Topic: ${topic}. You two have been talking for a while; below is only the most recent part. Don't greet each other again, and bring up things you haven't covered yet.)`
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
// The caller page is served here too, so everything works from one address.
// The live transcript dashboard is at /dashboard.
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
  const role = new URL(req.url, "http://x").searchParams.get("role");
  if (role === "watch") {
    watchers.add(ws);
    ws.on("close", () => watchers.delete(ws));
    return;
  }

  console.log("Caller connected");
  ws.send(JSON.stringify({ type: "info", ai: aiName() }));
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
          messages: duoMessages(speaker, topic, lines, Number(msg.total) || lines.length),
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
    const reason = explainError(err);
    console.error(`AI error: ${err?.message || err}\n   → ${reason}`);
    // `text` is spoken; `detail` (the reason and how to fix it) is shown on the page.
    send({ type: "error", id: turnId, text: "Sorry, something's wrong. The reason is on the screen.", detail: reason });
    broadcast({ type: "status", text: "Error: " + reason });
  }

  ws.on("close", () => {
    current?.abort();
    console.log("Caller disconnected");
    broadcast({ type: "status", text: "Caller disconnected" });
  });
});

server.listen(PORT, HOST, async () => {
  if (USE_LOCAL) {
    const { problem } = await checkLocalModel();
    if (problem) console.log(`\n⚠️  ${problem}\n   (The app is running; it will work as soon as this is fixed.)`);
  } else {
    // A quick free check that the Claude login works (listing a model doesn't cost anything).
    try { await client.models.retrieve(CLAUDE_MODEL); }
    catch (err) { console.log(`\n⚠️  ${explainError(err)}`); }
  }
  console.log(`\nVoice app ready, using ${aiName()}:
  Open:             http://localhost:${PORT}
  Live transcript:  http://localhost:${PORT}/dashboard\n`);
});
