// AI Voice Agent — App 2
// Receives what the caller said (as text) over a WebSocket, asks Claude for a
// reply, and streams the reply back so the caller app can speak it aloud.
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import Anthropic from "@anthropic-ai/sdk";

const PORT = Number(process.env.PORT || 3001);
const here = path.dirname(fileURLToPath(import.meta.url));

const client = new Anthropic(); // reads ANTHROPIC_API_KEY (or an `ant auth login` profile)

const SYSTEM_PROMPT = `You are a friendly voice assistant in a live spoken conversation.
Everything you write is read aloud by a text-to-speech engine, so:
- Reply in one to three short, natural sentences unless the person asks for more detail.
- Never use markdown, bullet points, emoji, code blocks, or URLs.
- Write numbers and symbols the way you would say them.
- The person's words come from speech recognition and may contain mistakes; infer what they meant.`;

const app = express();
app.use(express.static(path.join(here, "public"))); // live dashboard for the agent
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
  broadcast({ type: "status", text: "Caller connected" });
  const history = []; // this call's conversation
  let current = null; // the reply stream in progress, if any
  const send = (msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));

  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    // The caller started talking over the agent: stop the reply in progress.
    if (msg.type === "interrupt") {
      current?.abort();
      return;
    }
    if (msg.type !== "utterance" || !msg.text?.trim()) return;

    current?.abort();
    const text = msg.text.trim();
    history.push({ role: "user", content: text });
    broadcast({ type: "user", text });

    const turnId = msg.id;
    let reply = "";
    const stream = client.beta.messages.stream({
      model: "claude-opus-5-5",
      max_tokens: 64000,
      output_config: { effort: "low" }, // fast turns for conversation
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // if the model declines, the API retries on a fallback model
      system: SYSTEM_PROMPT,
      messages: history,
    });
    current = stream;

    try {
      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          reply += event.delta.text;
          send({ type: "delta", id: turnId, text: event.delta.text });
          broadcast({ type: "delta", text: event.delta.text });
        }
      }
      const final = await stream.finalMessage();
      if (final.stop_reason === "refusal") {
        const sorry = "Sorry, I can't help with that one.";
        send({ type: "delta", id: turnId, text: sorry });
        reply = sorry;
      }
      // Keep the full assistant content so later turns stay valid.
      history.push({ role: "assistant", content: final.content });
      send({ type: "done", id: turnId });
      broadcast({ type: "done" });
    } catch (err) {
      if (stream.controller.signal.aborted) {
        // Interrupted: remember what was said so far, so the history stays user/assistant.
        history.push({ role: "assistant", content: reply ? reply + " …" : "(interrupted)" });
        send({ type: "done", id: turnId, interrupted: true });
        broadcast({ type: "done", interrupted: true });
      } else {
        history.pop(); // drop the user turn that failed
        console.error("Claude error:", err?.message || err);
        send({ type: "error", id: turnId, text: "Sorry, I hit a problem reaching the AI. Please try again." });
        broadcast({ type: "status", text: "Error: " + (err?.message || err) });
      }
    } finally {
      if (current === stream) current = null;
    }
  });

  ws.on("close", () => {
    current?.abort();
    console.log("Caller disconnected");
    broadcast({ type: "status", text: "Caller disconnected" });
  });
});

server.listen(PORT, () => {
  console.log(`AI voice agent listening on http://localhost:${PORT}  (WebSocket: ws://localhost:${PORT}/talk)`);
});
