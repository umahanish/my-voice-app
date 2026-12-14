# Voice apps: talk to an AI out loud

Two web apps that talk to each other:

| App | Folder | Port | What it does |
|---|---|---|---|
| **Voice Caller** | `caller/` | 3000 | The page you speak into. The browser turns your speech into text, sends it to the agent, and reads the agent's reply aloud, sentence by sentence as it arrives. |
| **AI Voice Agent** | `ai-agent/` | 3001 | A Node server that keeps the conversation and asks Claude (`claude-opus-5-5`) for each reply, streaming it back over a WebSocket. Its own page at `http://localhost:3001` is a live transcript of the call. |

```
 you 🎤 ──speech-to-text──▶ Caller ──text (WebSocket)──▶ AI Agent ──▶ Claude
 you 🔊 ◀──text-to-speech── Caller ◀──streamed reply──── AI Agent ◀──
```

## Run it

Needs Node 18+ and Chrome, Edge or Safari (for speech recognition).

```bash
# 1. The AI agent
cd ai-agent
npm install
export ANTHROPIC_API_KEY=sk-ant-...      # or: ant auth login
npm start                                # http://localhost:3001

# 2. The caller (another terminal)
cd caller
npm start                                # http://localhost:3000
```

Open http://localhost:3000, tap the mic, allow microphone access, and talk.
Open http://localhost:3001 in another tab to watch the conversation from the agent's side.

## Features

- **Hands-free:** keeps listening after each reply; the mic pauses while the AI speaks so it doesn't hear itself.
- **Interrupting:** in Settings, tick "Let me interrupt" (use headphones). Talking over the AI stops its voice and cancels the reply.
- **Low delay:** the reply is spoken one sentence at a time while Claude is still writing the rest, at `effort: "low"`.
- **Typing:** there's a text box as a fallback.
- **Refusals:** server-side fallbacks are on (`fallbacks: "default"`), so a declined request is retried on a fallback model. Remove those two lines in `ai-agent/server.js` to turn this off.

## Using it from a phone

Browsers only allow the microphone on `https://` or `localhost`. To use a phone, put both apps behind HTTPS (for example a tunnel such as ngrok or Cloudflare Tunnel), then set the agent address in the caller's Settings to the agent's `wss://…/talk` URL.

## Customizing

- The AI's personality: `SYSTEM_PROMPT` in `ai-agent/server.js`.
- The voice: Settings → Voice in the caller (uses your device's built-in voices).
