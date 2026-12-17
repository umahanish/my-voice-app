// AI Voice Agent — App 2
// Three modes, all over one WebSocket (/talk):
//   • Talk:       the caller sends what you said; Claude answers like a person on a phone call.
//   • Listen:     two AI personas (Maya and Leo) talk to each other about a topic while you listen.
//   • Explain it: you give it a link, a video or a file; it talks you through it, and you can
//                 interrupt to ask questions. The content is loaded over HTTP (/content/…) first.
// Replies stream back as text; the caller app speaks them aloud.
//
// Which AI answers:
//   npm start        Claude (needs an API key or `ant auth login`). CLAUDE_MODEL picks the model.
//   npm run local    a free model on this computer through Ollama (no key, no cost; see local-model.js).
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import Anthropic from "@anthropic-ai/sdk";
import { localModelName, checkLocalModel, streamLocalReply } from "./local-model.js";
import { ContentError, MAX_BYTES, readLink, readFile, readPastedText, createContentStore, summaryOf, makeTranscriber } from "./content.js";
import { localOrigin, originAllowed } from "./origin.js";
import { briefPrompt, briefMessages, cleanTurns, nextStep, BRIEF_LENGTHS } from "./briefing.js";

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
const SPEECH_RULES = `Because your words are spoken aloud by a text-to-speech voice:
- Speak, don't write. Use contractions and everyday words, vary your sentence length, and sound like a person thinking out loud rather than reading an article.
- Never use markdown, lists, headings, emoji, links, stage directions, or citation markers.
- Say numbers, dates, symbols and abbreviations the way a person would say them out loud.`;

const VOICE_RULES = `${SPEECH_RULES}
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

// The person listening can jump in (speaker 2 in Listen mode). Their lines reach the AIs like this.
const LISTENER_TAG = "(The listener jumps in):";
const listenerRule = (who) => `- ${who} can jump in at any moment. Their words appear after "${LISTENER_TAG}". When that happens, stop what you were saying, answer them directly and naturally (talk to them as "you"), and let what they said steer where things go next. Never write lines for them.`;

const duoPrompt = (me, other, topic) => `You are ${me.name}, ${me.bio}. You're having a relaxed, unscripted conversation with your friend ${other.name}, ${other.bio}. People are listening in, like a podcast between two friends.

Topic: ${topic}

- This is a real back-and-forth. Keep each turn short, usually two to four sentences, then leave room for ${other.name}.
- Respond to what ${other.name} just said: agree, push back, build on it, tease a little, or ask them something. Don't just give a speech.
- Have your own opinions and stay in character, but be fair-minded and honest about uncertainty.
- Sound like a real person: contractions, the odd "hmm", "honestly", or "wait, really?", but don't overdo it. Don't start every turn the same way.
- This conversation keeps going for as long as people are listening, so keep it fresh: move on to new angles, related subtopics, stories, examples, what it means for ordinary people, what you'd watch for next. Never wrap up or say goodbye, and don't repeat points already made.
- Never write your own name or ${other.name}'s name as a speaker label, and never write ${other.name}'s lines.
${listenerRule("Someone listening")}

${VOICE_RULES}`;

// ---------------------------------------------------------------------------
// Listen mode, scenario 2: customer support calls. A support agent at a made-up company
// (telecom, bank, clinic or airline) takes one caller after another; each call has a different
// customer, mood and problem. Companies, problems, customers and moods are in
// caller/public/support-calls.json, which the page reads too.
// ---------------------------------------------------------------------------
const SUPPORT = JSON.parse(fs.readFileSync(path.join(here, "..", "caller", "public", "support-calls.json"), "utf8"));
const domainOf = (id) => SUPPORT.domains[id] || SUPPORT.domains.telecom;
const moodOf = (id) => SUPPORT.moods[id] || SUPPORT.moods.frustrated;
const nth = (list, call) => list[(Math.max(1, call) - 1) % list.length];
const customerFor = (call, moodId) => ({ name: nth(SUPPORT.customers, call), mood: nth(moodOf(moodId).each, call) });
const companyLine = (d) => `${d.company}, ${d.about}`;
const END_RULE = `When the call is completely finished and you have both said goodbye, put [END CALL] at the very end of your final line. Never put it earlier.`;

const agentPrompt = (d) => `You are ${d.agent}, an experienced, friendly customer support agent at ${companyLine(d)}. You're on a phone call with a customer. People are listening to learn what excellent customer support sounds like.

Handle the call the way a skilled real agent would:
- Answer with a warm greeting that includes the company name and your name, and ask how you can help.
- Listen first. Acknowledge the problem and show genuine empathy, without over-apologizing.
- Many callers are frustrated or angry. Stay calm and warm; don't take it personally, don't argue or get defensive, and don't repeat scripted apologies. Let them vent briefly, then name the specific impact on them ("you've been without your money for two days, that's really stressful"). Take ownership ("I'm going to sort this out for you"), and give concrete next steps with times. If they ask for a manager, offer to escalate, and say what you can do for them right now.
- Before changing anything or discussing account details, verify who they are: ${d.verify}.
- Work out the cause step by step. Ask one clear question at a time, and give simple instructions one step at a time, checking each one worked.
- Keep them informed while you work ("Give me a second to pull that up… okay, I can see it now.").
- Be honest about what you can and can't do. Your company's policies: ${d.policies}.
- Before ending, sum up what you did and what happens next, ask if there's anything else, thank them and say goodbye.
- Keep each turn short, one to three sentences, like a real call. Never write the customer's lines or put names in front of lines.
- ${END_RULE}
${listenerRule("A supervisor listening in on the call")} If they suggest something, take it on board.

${SPEECH_RULES}`;

const customerPrompt = (d, c, moodId, issue) => `You are ${c.name}, a customer phoning ${companyLine(d)}, for help. The agent is called ${d.agent}.

Your problem: ${issue}
Your manner: ${c.mood}.
${moodOf(moodId).style}

- Behave like a real caller. Explain the problem in your own words, without giving every detail at once, and answer the agent's questions.
- When asked for details, make up realistic but clearly fictional ones: ${d.details.replace("NAME", c.name.toLowerCase())}.
- When the agent gives you a step, say what you do and what happens. Sometimes the first fix doesn't work.
- Let your mood change naturally with how well you're being helped.
- Keep each turn short, one to three sentences. Never write the agent's lines or put names in front of lines.
- ${END_RULE}
${listenerRule("A supervisor listening in on the call")} React to them the way a real caller would.

${SPEECH_RULES}`;

// Scenario settings used by the Listen-mode handler below.
const SCENARIOS = {
  friends: {
    speaker: (i) => PERSONAS[i],
    system: (i, topic) => duoPrompt(PERSONAS[i], PERSONAS[1 - i], topic),
    opening: (i, topic, lines, total) =>
      lines.length === 0
        ? `(The recording has started. Open the conversation about: ${topic}. Greet ${PERSONAS[1 - i].name} briefly and kick things off.)`
        : total > lines.length
          ? `(Topic: ${topic}. You two have been talking for a while; below is only the most recent part. Don't greet each other again, and bring up things you haven't covered yet.)`
          : `(The recording has started. Topic: ${topic}.)`,
    web: true,
  },
  support: {
    // 0 = the support agent (answers the phone, so speaks first), 1 = the customer.
    // o = { domain, mood } chosen on the page.
    speaker: (i, call, o) => (i === 0 ? { name: domainOf(o.domain).agent } : customerFor(call, o.mood)),
    system: (i, issue, call, o) =>
      i === 0 ? agentPrompt(domainOf(o.domain)) : customerPrompt(domainOf(o.domain), customerFor(call, o.mood), o.mood, issue),
    opening: (i, issue, lines, total, o) =>
      (i === 0
        ? `(The phone rings: a customer is calling ${domainOf(o.domain).company} support. Answer the call.)`
        : `(You've called ${domainOf(o.domain).company} support about your problem, and the agent has answered.)`) +
      // Calls are cut off after 30 lines, so from line 20 both sides are nudged to wrap up.
      (lines.length >= 20 ? " (This call has gone on for a while: start wrapping it up naturally and say goodbye soon.)" : ""),
    web: false,
  },
};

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

async function streamClaudeReply({ system, messages, onText, onSearch, signal, web = true }) {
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
        ...(web ? { tools: TOOLS } : {}),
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

// Explain it mode: Claude reads a picture, or a scanned PDF that has no text layer, and writes
// out what's in it, so the rest of the app can work with plain text.
async function readVisualWithClaude(buffer, mediaType) {
  const data = buffer.toString("base64");
  const source = { type: "base64", media_type: mediaType, data };
  const stream = client.beta.messages.stream({
    model: CLAUDE_MODEL,
    max_tokens: 64000,
    output_config: { effort: "low" },
    ...FALLBACKS,
    messages: [{
      role: "user",
      content: [
        mediaType === "application/pdf" ? { type: "document", source } : { type: "image", source },
        { type: "text", text: "Write out all the text in this, faithfully and in reading order, as plain text. Where there's a chart, diagram, photo or table, describe what it shows in a sentence or two in [square brackets] at that point. Don't add any other commentary." },
      ],
    }],
  });
  const final = await stream.finalMessage();
  if (final.stop_reason === "refusal") throw new ContentError("Claude declined to read that file.");
  return final.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

// Turns an error into a plain explanation with what to do about it.
function explainError(err) {
  if (err?.userMessage) return err.userMessage; // local model and content errors already explain themselves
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

// Support calls end with "[END CALL]". It must not be shown or spoken, and it can arrive split
// across streamed pieces, so text from a "[" onward is held back until it's clear what it is.
function endOfCallFilter() {
  const MARK = /\[\s*end[\s_-]*call\s*\]/i;
  let held = "";
  const f = {
    ended: false,
    push(t) {
      held += t;
      const m = held.match(MARK);
      if (m) { f.ended = true; const out = held.slice(0, m.index); held = held.slice(m.index + m[0].length); return out; }
      const i = held.lastIndexOf("[");
      if (i >= 0 && !held.slice(i).includes("]") && held.length - i < 16) { const out = held.slice(0, i); held = held.slice(i); return out; }
      const out = held; held = ""; return out;
    },
    flush() {
      const out = held.replace(MARK, () => { f.ended = true; return ""; }); held = ""; return out;
    },
  };
  return f;
}

// Build one speaker's view of the Listen-mode transcript: their own lines are
// "assistant", the other speaker's lines are "user".
function duoMessages(scenario, meIndex, topic, lines, total, o) {
  const messages = [{ role: "user", content: scenario.opening(meIndex, topic, lines, total, o) }];
  for (const line of lines) {
    const role = line.speaker === meIndex ? "assistant" : "user";
    const text = line.speaker === 2 ? `${LISTENER_TAG} ${line.text}` : line.text;
    const last = messages[messages.length - 1];
    if (last.role === role) last.content += "\n\n" + text;
    else messages.push({ role, content: text });
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Explain it mode: loading content
// ---------------------------------------------------------------------------
// The local model has a much smaller memory, so it gets less of a long document.
const CONTENT_MAX_CHARS = Number(process.env.CONTENT_MAX_CHARS) || (USE_LOCAL ? 24_000 : 400_000);
const contents = createContentStore({ maxChars: CONTENT_MAX_CHARS });
const readers = {
  transcribe: makeTranscriber(),
  readVisual: USE_LOCAL ? null : readVisualWithClaude,
};

// Only pages opened on this computer may load content. The caller page on port 3000 is another
// origin, so it gets the CORS headers it needs; any other website is turned away.
function localPagesOnly(req, res, next) {
  const origin = req.headers.origin;
  if (!originAllowed(origin)) return res.status(403).json({ error: "Only pages opened on this computer can use the agent." });
  if (origin) res.set({ "Access-Control-Allow-Origin": localOrigin(origin), Vary: "Origin" });
  if (req.method !== "OPTIONS") return next();
  res.set({ "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "content-type, x-file-name", "Access-Control-Max-Age": "600" });
  res.sendStatus(204);
}

async function loadContent(res, read) {
  try {
    const item = contents.add(await read());
    console.log(`Loaded ${item.kind}: "${item.title}" (${item.words} words${item.truncated ? `, first ${item.usedPercent}% kept` : ""})`);
    broadcast({ type: "status", text: `📄 Loaded ${item.kind}: ${item.title}` });
    res.json(summaryOf(item));
  } catch (err) {
    if (!(err instanceof ContentError)) console.error("Content error:", err);
    res.status(err instanceof ContentError ? err.status : 500).json({ error: err instanceof ContentError ? err.userMessage : explainError(err) });
  }
}

// ---------------------------------------------------------------------------
// Web server + WebSocket
// ---------------------------------------------------------------------------
const app = express();
app.use("/content", localPagesOnly);
// Explain it mode. A link or pasted text:  POST /content/link  {"url": "…"} or {"text": "…", "title": "…"}
app.post("/content/link", express.json({ limit: "2mb" }), (req, res) => {
  const { url, text, title, lang } = req.body || {};
  if (typeof url === "string" && url.trim()) return loadContent(res, () => readLink(url, { ...readers, lang }));
  if (typeof text === "string" && text.trim()) return loadContent(res, async () => readPastedText(text, title));
  res.status(400).json({ error: "Give me a link or some text." });
});
// A file, sent as the request body. Its name goes in the X-File-Name header.
app.post("/content/file", express.raw({ type: () => true, limit: MAX_BYTES }), (req, res) => {
  let name = "";
  try { name = decodeURIComponent(req.get("x-file-name") || ""); } catch {}
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  return loadContent(res, () => readFile(body, name, req.get("content-type"), readers));
});
// Bodies that are too big or broken get a plain answer instead of an HTML error page.
app.use("/content", (err, req, res, next) => {
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "That's bigger than 25 MB, which is more than I can read." });
  res.status(400).json({ error: "That request didn't come through properly. Try again." });
});
// The caller page is served here too, so everything works from one address.
// The live transcript dashboard is at /dashboard.
app.get("/dashboard", (req, res) => res.sendFile(path.join(here, "public", "dashboard.html")));
app.use(express.static(path.join(here, "..", "caller", "public")));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/talk", verifyClient: ({ origin }) => originAllowed(origin) });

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

    // ---- Listen mode: the next line of a two-AI conversation ----
    // The caller sends the transcript so far; whoever didn't speak last talks next.
    // Scenarios: "friends" (Maya and Leo chat about a topic) or "support" (a support call).
    if (msg.type === "duo_next" && (msg.topic?.trim() || msg.scenario === "support")) {
      current?.abort();
      const controller = (current = new AbortController());
      const turnId = msg.id;
      const scenarioName = SCENARIOS[msg.scenario] ? msg.scenario : "friends";
      const scenario = SCENARIOS[scenarioName];
      const call = Math.max(1, Number(msg.call) || 1);
      // Support calls: which kind of company, and how the callers feel.
      const o = { domain: SUPPORT.domains[msg.domain] ? msg.domain : "telecom", mood: SUPPORT.moods[msg.mood] ? msg.mood : "frustrated" };
      const topic = (msg.topic || "").trim().slice(0, 300) || nth(domainOf(o.domain).issues, call)[1];
      const lines = (Array.isArray(msg.lines) ? msg.lines : [])
        .filter((l) => [0, 1, 2].includes(l?.speaker) && typeof l.text === "string" && l.text.trim())
        .map((l) => ({ speaker: l.speaker, text: l.text.slice(0, 1000) }))
        .slice(-60); // keep the last 60 lines
      // Whoever didn't speak last talks next. Speaker 2 is the listener jumping in: then the AI
      // who spoke before them answers if they were cut off mid-line, otherwise the other one.
      const ais = lines.filter((l) => l.speaker !== 2);
      const lastAI = ais.length ? ais[ais.length - 1].speaker : 1;
      const speaker = lines.at(-1)?.speaker === 2 && Number.isInteger(msg.answer) && [0, 1].includes(msg.answer) ? msg.answer : 1 - lastAI;
      const me = scenario.speaker(speaker, call, o);
      if (scenarioName === "support" && lines.length === 0) broadcast({ type: "status", text: `📞 Call ${call} · ${domainOf(o.domain).company}: ${customerFor(call, o.mood).name}: ${topic}` });
      send({ type: "duo_speaker", id: turnId, speaker, name: me.name, other: scenario.speaker(1 - speaker, call, o).name });
      broadcast({ type: "speaker", name: me.name, speaker });
      const hideEnd = endOfCallFilter();
      try {
        await streamReply({
          system: scenario.system(speaker, topic, call, o),
          messages: duoMessages(scenario, speaker, topic, lines, Number(msg.total) || lines.length, o),
          web: scenario.web,
          signal: controller.signal,
          onText: (t) => {
            t = hideEnd.push(t);
            if (t) { send({ type: "delta", id: turnId, text: t }); broadcast({ type: "delta", text: t }); }
          },
          onSearch: () => { send({ type: "searching", id: turnId }); broadcast({ type: "status", text: `${me.name} is checking the web…` }); },
        });
        const rest = hideEnd.flush();
        if (rest) { send({ type: "delta", id: turnId, text: rest }); broadcast({ type: "delta", text: rest }); }
        send({ type: "done", id: turnId, ended: hideEnd.ended });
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
      return;
    }

    // ---- Explain it mode: a spoken briefing on loaded content, with questions ----
    if (msg.type === "brief_next") {
      current?.abort();
      const controller = (current = new AbortController());
      const turnId = msg.id;
      const content = contents.get(msg.contentId);
      if (!content) {
        send({ type: "error", id: turnId, code: "content_missing", text: "Sorry, I don't have that content any more. Please load it again.", detail: "The app was restarted, or a lot of other content was loaded since, so this one isn't in memory any more. Load the link or file again." });
        if (current === controller) current = null;
        return;
      }
      const turns = cleanTurns(msg.turns);
      const next = nextStep(turns, msg.next);
      const length = BRIEF_LENGTHS[msg.length] ? msg.length : "standard";
      if (next === "answer") broadcast({ type: "user", text: turns.at(-1).text });
      else if (!turns.length) broadcast({ type: "status", text: `📄 Explaining: ${content.title}` });
      try {
        await streamReply({
          system: briefPrompt(content, VOICE_RULES),
          messages: briefMessages(turns, next, length),
          web: true,
          numCtx: 16384, // local model: room for the content and the conversation
          signal: controller.signal,
          onText: (t) => { send({ type: "delta", id: turnId, text: t }); broadcast({ type: "delta", text: t }); },
          onSearch: () => { send({ type: "searching", id: turnId }); broadcast({ type: "status", text: "Searching the web…" }); },
        });
        send({ type: "done", id: turnId, next });
        broadcast({ type: "done" });
      } catch (err) {
        if (controller.signal.aborted) {
          send({ type: "done", id: turnId, next, interrupted: true });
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
