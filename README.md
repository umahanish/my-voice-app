# My Voice App: talk to an AI out loud

Two small web apps that work together so you can hold a spoken conversation with an AI:

| App | Folder | Port | Role |
|---|---|---|---|
| **Voice Caller** | `caller/` | 3000 | The page you talk to. It listens to your voice, sends what you said to the agent, and speaks the agent's reply. |
| **AI Voice Agent** | `ai-agent/` | 3001 | A Node server that remembers the conversation and asks Claude (`claude-opus-5-5`) for each reply. Its own page is a live transcript of the call. |

Speech recognition and the spoken voice both run **in your browser**. Only text travels between the apps and Claude.

---

## How it works

### The conversation loop

```mermaid
flowchart LR
    A["🧑 You speak"] --> B["🎙️ Caller<br/>turns speech into text"]
    B --> C["🤖 Agent<br/>adds it to the conversation"]
    C --> D["🧠 Claude<br/>writes a reply"]
    D --> E["🤖 Agent<br/>streams the reply back"]
    E --> F["🎙️ Caller<br/>reads it aloud, sentence by sentence"]
    F --> G["🧑 You hear it<br/>and the mic turns back on"]
    G --> A
```

### Inside the two apps

```mermaid
flowchart LR
    You((🧑 You))

    subgraph Caller["🎙️ Voice Caller · browser · port 3000"]
        direction TB
        Mic["🎤 Microphone"] --> STT["Speech recognition<br/>speech → text"]
        TTS["Speech synthesis<br/>text → speech"] --> Speaker["🔊 Speaker"]
    end

    subgraph Agent["🤖 AI Voice Agent · Node server · port 3001"]
        direction TB
        WS["WebSocket /talk"]
        Memory[("Conversation<br/>history")]
        Dash["📺 Live transcript page"]
        WS <--> Memory
        WS -. "copy of every message" .-> Dash
    end

    Claude["🧠 Claude API<br/>claude-opus-5-5"]

    You -- "1 · speaks" --> Mic
    STT -- "2 · your words (text)" --> WS
    WS -- "3 · history + system prompt" --> Claude
    Claude -- "4 · reply, streamed" --> WS
    WS -- "5 · reply text, streamed" --> TTS
    Speaker -- "6 · hears" --> You
```

### One turn of the conversation, step by step

```mermaid
sequenceDiagram
    autonumber
    actor U as 🧑 You
    participant C as 🎙️ Voice Caller (browser)
    participant A as 🤖 AI Voice Agent (server)
    participant AI as 🧠 Claude API

    U->>C: Tap 🎤 and speak
    Note over C: Browser speech recognition<br/>shows your words live
    C->>A: {"type":"utterance","text":"What's the weather like on Mars?"}
    Note over C: Status: "Thinking…"
    A->>A: Add your words to the conversation history
    A->>AI: Stream request (history + voice-friendly system prompt)
    loop While Claude is writing
        AI-->>A: Next few words
        A-->>C: {"type":"delta","text":"…"}
        Note over C: When a full sentence has arrived,<br/>speak it right away
        C-->>U: 🔊 Sentence 1… sentence 2…
    end
    A->>A: Save Claude's reply to the history
    A-->>C: {"type":"done"}
    Note over C: When speaking ends,<br/>the mic turns back on
    C->>U: "Listening…": your turn again
```

### Interrupting the AI (barge-in)

With **Settings → Let me interrupt** turned on (use headphones), you can talk over the AI:

```mermaid
sequenceDiagram
    actor U as 🧑 You
    participant C as 🎙️ Voice Caller
    participant A as 🤖 AI Voice Agent
    participant AI as 🧠 Claude API

    AI-->>A: …still streaming a reply
    A-->>C: delta, delta…
    C-->>U: 🔊 AI is talking
    U->>C: You start speaking
    C->>C: Stop the AI's voice immediately
    C->>A: {"type":"interrupt"}
    A->>AI: Cancel the reply in progress
    A->>A: Save the part already said, marked "…"
    C->>A: {"type":"utterance","text":"your new words"}
    Note over A,AI: A normal turn starts again
```

Without that setting, the mic is paused while the AI speaks so it can't hear (and answer) itself.

### What the Voice Caller is doing at any moment

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Listening: tap 🎤
    Listening --> Thinking: you finish a sentence
    Thinking --> Speaking: first sentence of the reply arrives
    Speaking --> Speaking: more sentences arrive
    Speaking --> Listening: reply done and spoken
    Speaking --> Listening: you interrupt (barge-in on)
    Thinking --> Listening: error message spoken
    Listening --> Idle: tap ■
    Speaking --> Idle: tap ■
```

---

## Run it

You need **Node.js 18+** and **Chrome, Edge or Safari**. Firefox has no speech recognition, but you can still type.

```bash
git clone https://github.com/umahanish/my-voice-app
cd my-voice-app

# 1) Start the AI agent
cd ai-agent
npm install
ant auth login              # or: export ANTHROPIC_API_KEY=sk-ant-...
npm start                   # → http://localhost:3001

# 2) Start the caller (in a second terminal)
cd my-voice-app/caller
npm start                   # → http://localhost:3000
```

1. Open **http://localhost:3000**, tap the 🎤 button and allow microphone access.
2. Talk. The AI answers out loud and then listens again.
3. Optional: open **http://localhost:3001** in another tab to watch the transcript from the agent's side.

Getting a Claude API key: sign in with `ant auth login`, or create a key at https://platform.claude.com and set `ANTHROPIC_API_KEY`.

---

## Features

- **Hands-free conversation:** the mic turns itself back on after every reply.
- **Fast replies:** each sentence is spoken as soon as it arrives, while Claude is still writing the rest. The agent uses `effort: "low"` for quick turns.
- **Interrupting:** talk over the AI to stop it (Settings → Let me interrupt; use headphones).
- **Voice choice:** pick any voice installed on your device (Settings → Voice).
- **Typing fallback:** a text box for when you can't talk.
- **Live transcript:** the agent's dashboard shows every message as it happens.
- **Refusal fallback:** if Claude declines a request, the API automatically retries it on a fallback model (`fallbacks: "default"`).

---

## Project layout

```
my-voice-app/
├── caller/                  🎙️ App 1: Voice Caller
│   ├── server.js            tiny static file server (no dependencies)
│   ├── package.json
│   └── public/index.html    the whole caller: mic, speech recognition, speech, chat log
└── ai-agent/                🤖 App 2: AI Voice Agent
    ├── server.js            Express + WebSocket server, talks to Claude
    ├── package.json
    └── public/index.html    live transcript dashboard
```

## Messages between the apps

The caller connects to `ws://<agent-host>:3001/talk` and they exchange JSON:

| Direction | Message | Meaning |
|---|---|---|
| Caller → Agent | `{"type":"utterance","id":3,"text":"…"}` | Something you said (`id` numbers each turn) |
| Caller → Agent | `{"type":"interrupt"}` | You talked over the AI; cancel the current reply |
| Agent → Caller | `{"type":"delta","id":3,"text":"…"}` | The next piece of the AI's reply |
| Agent → Caller | `{"type":"done","id":3}` | The reply is finished (`"interrupted":true` if cut off) |
| Agent → Caller | `{"type":"error","id":3,"text":"…"}` | Something went wrong; the caller speaks this message |

The dashboard connects with `?role=watch` and only receives a copy of the conversation.

---

## Customizing

| What | Where |
|---|---|
| The AI's personality and speaking style | `SYSTEM_PROMPT` in `ai-agent/server.js` |
| Which Claude model / how hard it thinks | `model` and `output_config.effort` in `ai-agent/server.js` |
| Turn off the refusal fallback | Remove the `betas` and `fallbacks` lines in `ai-agent/server.js` |
| Ports | `PORT=4000 npm start` (then update the agent address in the caller's Settings) |
| Language | The caller uses your browser's language for speech recognition |

## Using it from a phone

Browsers only allow the microphone on `https://` pages or `localhost`. To use a phone, put both apps behind HTTPS (for example a tunnel such as ngrok or Cloudflare Tunnel). Then, in the caller's **Settings**, set the agent address to the agent's `wss://…/talk` URL.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Agent offline — retrying…" | Start the AI agent (`cd ai-agent && npm start`) and check the address in Settings. |
| "Sorry, I hit a problem reaching the AI" | Check the agent's terminal. Usually the API key is missing or wrong. |
| The mic button is greyed out | Your browser has no speech recognition. Use Chrome, Edge or Safari, or type. |
| "Microphone permission was denied" | Allow the microphone in the browser's site settings and reload. |
| The AI keeps answering itself | Turn off "Let me interrupt", or use headphones. |
