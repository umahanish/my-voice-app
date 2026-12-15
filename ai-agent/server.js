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
// Listen mode, scenario 2: a customer support call. A support agent at a made-up company
// helps one caller after another; each call has a different customer, mood and problem.
// ---------------------------------------------------------------------------
const COMPANY = "Acme Connect";
const COMPANY_ABOUT = `${COMPANY}, a made-up company that provides home internet, mobile phone plans and an online store for gadgets`;
const AGENT = { name: "Priya" };
const CUSTOMERS = [
  { name: "Mark", mood: "frustrated and short on patience at first, but you calm down once someone genuinely helps" },
  { name: "Linda", mood: "friendly and chatty, and not very confident with technology, so you need things explained simply" },
  { name: "Raj", mood: "polite but in a hurry; you want a quick fix and say so" },
  { name: "Sofia", mood: "a little anxious and easily confused; you sometimes ask the agent to repeat a step" },
  { name: "Tom", mood: "calm and precise; you've already tried the obvious fixes and say what you tried" },
  { name: "Grace", mood: "annoyed because this is your second call about the same problem" },
  { name: "Daniel", mood: "skeptical about whether anything will actually change, but fair if the agent is honest" },
  { name: "Aisha", mood: "cheerful and patient, with a sense of humour about the situation" },
];
const customerFor = (call) => CUSTOMERS[(Math.max(1, call) - 1) % CUSTOMERS.length];
const END_RULE = `When the call is completely finished and you have both said goodbye, put [END CALL] at the very end of your final line. Never put it earlier.`;

const agentPrompt = () => `You are ${AGENT.name}, an experienced, friendly customer support agent at ${COMPANY_ABOUT}. You're on a phone call with a customer. People are listening to learn what excellent customer support sounds like.

Handle the call the way a skilled real agent would:
- Answer with a warm greeting that includes the company name and your name, and ask how you can help.
- Listen first. Acknowledge the problem and show genuine empathy, especially if they're frustrated, without over-apologizing.
- Before changing anything on the account, verify it: ask for their name and one detail such as the account email or the last four digits of the phone number on the account.
- Work out the cause step by step. Ask one clear question at a time, and give simple instructions one step at a time, checking each one worked.
- Keep them informed while you work ("Give me a second to pull that up… okay, I can see it now.").
- Be honest about what you can and can't do. Typical policies: refunds within 30 days of purchase; billing mistakes are credited back; a technician visit can be booked for the next free slot; missing parcels are investigated, then replaced or refunded; cancellations take effect at the end of the billing month.
- Before ending, sum up what you did and what happens next, ask if there's anything else, thank them and say goodbye.
- Keep each turn short, one to three sentences, like a real call. Never write the customer's lines or put names in front of lines.
- ${END_RULE}
${listenerRule("A supervisor listening in on the call")} If they suggest something, take it on board.

${SPEECH_RULES}`;

const customerPrompt = (c, issue) => `You are ${c.name}, a customer phoning ${COMPANY_ABOUT}, for help. The agent is called ${AGENT.name}.

Your problem: ${issue}
Your manner: ${c.mood}.

- Behave like a real caller. Explain the problem in your own words, without giving every detail at once, and answer the agent's questions.
- When asked for details, make up realistic but clearly fictional ones: an email like ${c.name.toLowerCase()}@example.com, order numbers, dates, what you've already tried.
- When the agent gives you a step, say what you do and what happens. Sometimes the first fix doesn't work.
- Let your mood change naturally with how well you're being helped.
- Keep each turn short, one to three sentences. Never write the agent's lines or put names in front of lines.
- ${END_RULE}
${listenerRule("A supervisor listening in on the call")} React to them the way a real caller would.

${SPEECH_RULES}`;

// Problems used when you don't pick one; also listed as buttons on the page.
const SUPPORT_ISSUES = [
  "My home internet keeps dropping out every evening",
  "I was charged twice on my last bill",
  "My parcel says delivered but it never arrived",
  "I'm locked out of my online account",
  "I want to cancel my mobile plan",
  "The new headphones I ordered stopped working after a week",
  "My phone has no signal at home since yesterday",
  "I moved house and need my internet moved too",
];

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
    // 0 = the support agent (answers the phone, so speaks first), 1 = the customer
    speaker: (i, call) => (i === 0 ? AGENT : customerFor(call)),
    system: (i, issue, call) => (i === 0 ? agentPrompt() : customerPrompt(customerFor(call), issue)),
    opening: (i, issue, lines) =>
      (i === 0
        ? `(The phone rings: a customer is calling ${COMPANY} support. Answer the call.)`
        : `(You've called ${COMPANY} support about your problem, and the agent has answered.)`) +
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
function duoMessages(scenario, meIndex, topic, lines, total) {
  const messages = [{ role: "user", content: scenario.opening(meIndex, topic, lines, total) }];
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
      const topic = (msg.topic || "").trim().slice(0, 300) || SUPPORT_ISSUES[(call - 1) % SUPPORT_ISSUES.length];
      const lines = (Array.isArray(msg.lines) ? msg.lines : [])
        .filter((l) => [0, 1, 2].includes(l?.speaker) && typeof l.text === "string" && l.text.trim())
        .map((l) => ({ speaker: l.speaker, text: l.text.slice(0, 1000) }))
        .slice(-60); // keep the last 60 lines
      // Whoever didn't speak last talks next. Speaker 2 is the listener jumping in: then the AI
      // who spoke before them answers if they were cut off mid-line, otherwise the other one.
      const ais = lines.filter((l) => l.speaker !== 2);
      const lastAI = ais.length ? ais[ais.length - 1].speaker : 1;
      const speaker = lines.at(-1)?.speaker === 2 && Number.isInteger(msg.answer) && [0, 1].includes(msg.answer) ? msg.answer : 1 - lastAI;
      const me = scenario.speaker(speaker, call);
      if (scenarioName === "support" && lines.length === 0) broadcast({ type: "status", text: `📞 Call ${call}: ${customerFor(call).name}: ${topic}` });
      send({ type: "duo_speaker", id: turnId, speaker, name: me.name, other: scenario.speaker(1 - speaker, call).name });
      broadcast({ type: "speaker", name: me.name, speaker });
      const hideEnd = endOfCallFilter();
      try {
        await streamReply({
          system: scenario.system(speaker, topic, call),
          messages: duoMessages(scenario, speaker, topic, lines, Number(msg.total) || lines.length),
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
