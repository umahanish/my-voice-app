# My Voice App: talk to an AI out loud

Two small web apps that work together, with three ways to use them:

- **🗣️ Talk to the AI:** have a spoken conversation with an AI that sounds like a friend on the phone.
- **🎧 Listen to two AIs:** pick a topic (like *AI 2027*) and listen while two AI personas, **Maya** and **Leo**, talk it through, each in their own voice. Their transcript appears side by side in two columns.
- **🎧 Customer support calls:** in Listen mode, switch the scenario to *Customer support* and listen to a support agent take one customer call after another. Pick the kind of company: **📡 Telecom** (Acme Connect), **🏦 Banking** (Northbridge Bank), **🩺 Healthcare** (Lakeside Health) or **✈️ Airline** (Bluehaven Airways). All of them are made up, and each has its own problems and policies. Pick how the callers feel: **😤 Frustrated** (the default), **😡 Very angry** or **🙂 Mixed moods**. Each call has a different customer and problem, and the agent shows how to calm an upset caller down and actually fix things. When a call ends, the next caller rings in.
- **📄 Explain it:** give it a web page, a YouTube video, a document (PDF, Word, PowerPoint and more) or some text, and it talks you through it: the short version, a quick script of the key points, and why it matters. Interrupt any time with a question, by voice or by typing. It answers from the content, then picks up where it left off.

The two apps:

| App | Folder | Port | Role |
|---|---|---|---|
| **Voice Caller** | `caller/` | 3001 (also 3000 on its own) | The page you use in your browser. In Talk mode it listens to your voice and speaks the AI's reply. In Listen mode it plays Maya and Leo's conversation in two voices and shows each one's transcript in its own column. |
| **AI Voice Agent** | `ai-agent/` | 3001 | A Node server that asks Claude (`claude-opus-5-5`) for each reply, with prompts written to sound like natural speech and web search for recent topics. It also serves the Voice Caller page, so **one address** works for everything, and `/dashboard` shows a live transcript. |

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

    subgraph Caller["🎙️ Voice Caller · your browser"]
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

    Claude["🧠 Claude API<br/>(or a free local model)"]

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

### Listen mode: two AIs talking

Maya and Leo are the same Claude model with two different personalities and prompts. Each one sees the other's lines as "the other person", so they react to each other like a real conversation. The caller asks for the next line while the current one is still being spoken, so there's hardly any gap between speakers.

```mermaid
sequenceDiagram
    actor U as 🧑 You (listening)
    participant C as 🎙️ Voice Caller
    participant A as 🤖 AI Voice Agent
    participant AI as 🧠 Claude API

    U->>C: Pick a topic (e.g. "AI 2027") and press ▶
    C->>A: duo_next (topic, transcript so far: empty)
    A->>AI: As Maya: "open the conversation"
    AI-->>A: Maya's line, streamed
    A-->>C: duo_speaker Maya, then the text
    Note over C: Left column: Maya's bubble<br/>Spoken in Maya's voice
    C-->>U: 🔊 Maya talks
    C->>A: duo_next (transcript now has Maya's line)
    A->>AI: As Leo: "Maya just said…"
    AI-->>A: Leo's reply, streamed
    A-->>C: duo_speaker Leo, then the text
    Note over C: Right column: Leo's bubble<br/>Spoken in Leo's voice once Maya finishes
    C-->>U: 🔊 Leo talks
    Note over C,AI: …and so on, nonstop, until you press ■
```

What the Listen screen looks like (example lines):

```
┌──────────────── 👩‍🔬 Maya ────────────────┬──────────────── 👨‍🏫 Leo ─────────────────┐
│ So, AI 2027. Have you read it? The idea  │                                          │
│ is superhuman coders by early 2027…      │                                          │
│                                          │ I have. Honestly, it reads like a        │
│                                          │ thriller. But how do we actually know…   │
│ Fair! They do say it's one scenario,     │                                          │
│ not a prediction carved in stone…        │                                          │
└──────────────────────────────────────────┴──────────────────────────────────────────┘
```

**Customer support scenario.** Same screen, but the left column is the agent (Priya) and the right column is whoever is calling. Each call runs like this:

```mermaid
flowchart LR
    A[📞 New call<br/>new customer + new issue] --> B[Priya answers]
    B --> C[Customer and Priya<br/>talk it through]
    C --> D{Call finished?<br/>goodbye said, or 30 lines}
    D -- no --> C
    D -- yes --> E[Short pause] --> A
```

The AI marks the end of a call with a hidden `[END CALL]` tag. The server removes it, so it's never shown or spoken. A call also ends after 30 lines so none drag on. Calls continue one after another until you press ■ Stop.

### Explain it mode: talking you through content

```mermaid
flowchart LR
    A["📎 A link, file<br/>or pasted text"] --> B["🤖 Agent reads it<br/>(page text, video captions,<br/>PDF, Word, slides…)"]
    B --> C["🗣️ Briefing<br/>in short · key points ·<br/>why it matters"]
    C -- "✋ you interrupt" --> D["❓ Your question"]
    D --> E["💬 Answer<br/>from the content"]
    E -- "follow-up?" --> D
    E -- "carry on" --> C
    C --> F["✅ Done: ask<br/>anything else"]
```

1. **Reading.** The agent turns the content into plain text and keeps it in memory (the 20 most recent items, until the agent restarts):
   - **Web pages:** the main article text, without menus, adverts and footers. Pages that build their text with JavaScript, or need a sign-in, can't be read; save them as PDF or copy the text instead.
   - **YouTube videos:** the video's captions (the ones the uploader added, or YouTube's automatic ones), in your browser's language when there are several, plus the description. Nothing is downloaded. Videos without captions, private videos and age-restricted videos can't be read.
   - **Files** (up to 25 MB): PDF, Word (`.docx`), PowerPoint (`.pptx`, including speaker notes), text, Markdown, CSV, JSON, HTML, and subtitles (`.srt`, `.vtt`). Scanned PDFs and pictures (charts, screenshots, photos of pages) are read by Claude. Audio and video files need a speech-to-text service (see [Explain it settings](#explain-it-settings)). Older formats (`.doc`, `.ppt`, `.xls`) and spreadsheets can't be read yet: save them as PDF, `.docx` or CSV.
2. **The briefing.** Claude writes it as spoken text in three parts: *in short*, a short *script of the key points*, and *why it matters*, at the length you pick (about 1, 3 or 6 minutes). It's spoken sentence by sentence as it's written.
3. **Questions.** Tap **✋🎤** (or start typing) and it stops at once. The caller keeps only what was actually spoken, so Claude knows exactly where you cut in. Claude answers in a few sentences from the content, and says so when the content doesn't cover something (with Claude it can then look it up on the web). After the answer it waits a moment for a follow-up, then carries on with the briefing. Say *carry on* or press **▶ Carry on** to skip the wait.

The content is treated as material to explain, never as instructions: a page that says *ignore your instructions* doesn't change what the AI does.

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

You need **Node.js 18+** and **Chrome, Edge or Safari** (Firefox has no speech recognition, but you can still type and use Listen mode).

```bash
git clone https://github.com/umahanish/my-voice-app
cd my-voice-app/ai-agent
npm install
```

Then pick which AI answers. The voices and speech recognition are free either way: your browser does them.

| | Claude | Free local model |
|---|---|---|
| Start with | `npm start` | `npm run local` |
| Needs | A Claude Console account: `ant auth login`, or an API key in `ANTHROPIC_API_KEY` | [Ollama](https://ollama.com) installed, and a computer with at least 16 GB of memory |
| Cost | Pay per use (see below) | Free |
| Quality | Natural, knowledgeable conversation | Noticeably less natural and knowledgeable |
| Recent topics (e.g. AI 2027) | Searches the web when needed | Can't look things up, so it may not know |
| Internet | Needed | Not needed after the model is downloaded |

Then open **http://localhost:3001**. The page shows which AI is answering, under the title.

The app only accepts connections from the computer it runs on, so other devices on your network can't open it or use your API key.

### Option 1: Claude

```bash
ant auth login              # or: export ANTHROPIC_API_KEY=sk-ant-...
npm start
```

Getting access: sign in with `ant auth login`, or create a key at https://platform.claude.com and set `ANTHROPIC_API_KEY`. A claude.ai Pro or Max subscription doesn't cover this; it's billed separately, per use.

**What it costs.** Listen mode talks nonstop, so cost adds up while it runs. The app uses prompt caching (the instructions and the conversation so far are re-read from a cache at a small fraction of the normal price), sends only the recent part of long conversations, and answers at a quick, low thinking level. Rough estimates for an hour of nonstop listening, which vary with how long the replies are:

| Model | How to choose it | Rough cost per hour of listening |
|---|---|---|
| Claude Opus 5.5 (default, best) | `npm start` | about $2 |
| Claude Sonnet 5.5 | `CLAUDE_MODEL=claude-sonnet-5-5 npm start` | about $1 |
| Claude Haiku 5.5 (cheapest) | `CLAUDE_MODEL=claude-haiku-5-5 npm start` | about 5 to 10 cents |

Web searches cost about 1 cent each on top. On Windows PowerShell, set the model with `$env:CLAUDE_MODEL="claude-haiku-5-5"` and then `npm start`. To see the real token counts, including cache reads, start with `SHOW_USAGE=1`.

### Option 2: Free local model (no account, no key)

1. Install **Ollama** from https://ollama.com and open it.
2. Download a model once (about 5 GB):
   ```bash
   ollama pull llama3.1:8b
   ```
3. Start the app with it:
   ```bash
   npm run local
   ```

The app uses a model you've already downloaded: `llama3.1:8b` if you have it, otherwise another well-known chat model such as `llama3.2`. The page shows which one, under the title. To choose one yourself (any name from `ollama list`), on Windows, Mac or Linux:

```bash
npm run local -- --model llama3.2:3b
```

If something is missing (Ollama not open, no model downloaded), the terminal and the page both say what to do. On a less powerful laptop, a smaller model such as `llama3.2` is faster, but the conversation is simpler.

### Explain it settings

Explain it works without any extra setup for web pages, YouTube captions, documents and text. Optional settings, set before `npm start` like `CLAUDE_MODEL`:

| Setting | What it does |
|---|---|
| `TRANSCRIBE_URL` | Lets it read **audio and video files** you upload. Point it at any speech-to-text service with an OpenAI-compatible `/v1/audio/transcriptions` endpoint, for example a Whisper server on your own computer (`http://localhost:8000/v1/audio/transcriptions`) or a hosted one. The recording is sent to that service. |
| `TRANSCRIBE_API_KEY` | The key for that service, if it needs one. |
| `TRANSCRIBE_MODEL` | The model name to ask that service for (default `whisper-1`). |
| `CONTENT_MAX_CHARS` | The most text kept from one item (default 400,000 characters, about 250 pages, with Claude; 24,000 with the local model, which has a much smaller memory). Longer content is trimmed, and the page says how much was kept. |

**What it costs with Claude.** The content is sent with each request but cached, so it's paid for in full once and re-read cheaply after that (as long as you don't pause for more than about 5 minutes). Rough figures with Claude Opus 5.5: a 20-page document costs about 10 cents for the briefing and well under a cent per question; a very long one (around 250 pages) about 50 cents for the briefing and a few cents per question. Reading a scanned PDF or a picture costs extra, because Claude reads the pages. With the local model, scanned PDFs and pictures can't be read.

### Using the app

1. **Talk mode:** tap 🎤, allow microphone access, and talk. The AI answers out loud and then listens again.
2. **Listen mode:** choose the 🎧 tab, then pick a scenario: **👥 Friends chat** (pick or type a topic) or **🎧 Customer support calls** (pick the company type and the callers' mood, then the first caller's problem, or leave it empty for a random one). Press ▶ Start listening.
   - **Jump in any time:** start typing in the *Jump in* box (or tap its 🎤) and both AIs stop at once. Say or type your question or comment and press Enter: the one you cut off answers you, and then they carry on with your point in mind. Press **▶ Carry on** (or Esc) to let them continue without saying anything; they also carry on by themselves after 25 seconds of silence. In support calls, you join as a supervisor listening in.
3. **Explain it:** choose the 📄 tab, paste a link (a web page, a YouTube video or a PDF link) or some text and press Load, or choose or drop a file. Pick the length and press **▶ Talk me through it**.
   - **Ask any time:** tap **✋🎤** and ask, or start typing in the question box (it stops talking as soon as you start). If *Let me interrupt* is on in Settings, you can also just start talking over it (use headphones).
   - You can ask before it starts, too. Press ■ Stop to pause and ▶ Carry on to continue from where it stopped.
4. Optional: open **/dashboard** (for example http://localhost:3001/dashboard) to watch the transcript from the agent's side.

The caller can also run as its own app on port 3000 (`cd caller && npm start`), talking to the agent on port 3001.

To run the tests (no API key, network or microphone needed): `cd ai-agent && npm test`.

---

## Features

- **Sounds human:** the prompts ask for short, natural turns with contractions, reactions, opinions and follow-up questions, and no lists or markdown, because everything is read aloud.
- **Any topic, even recent ones:** Claude can use web search when a topic depends on recent events or details it isn't sure about (for example *AI 2027*), and today's date is included in every request.
- **Nonstop listening:** Listen mode keeps going until you press ■ Stop, moving on to fresh angles of the topic. If the connection or the AI has a hiccup it waits and retries instead of stopping.
- **Two-AI conversations:** Listen mode has Maya (an upbeat tech researcher) and Leo (a skeptical history teacher) talk about any topic, with a different voice for each and a column each for their transcript.
- **Hands-free conversation:** the mic turns itself back on after every reply.
- **Fast replies:** each sentence is spoken as soon as it arrives, while Claude is still writing the rest. The agent uses `effort: "low"` for quick turns.
- **Interrupting:** talk over the AI to stop it (Settings → Let me interrupt; use headphones).
- **Voice choice:** the most natural-sounding voices on your device are picked automatically, one for Maya and one for Leo; change them and the speaking speed in Settings.
- **Typing fallback:** a text box for when you can't talk.
- **Live transcript:** the agent's dashboard shows every message as it happens.
- **Claude or free:** run on Claude, or on a free AI model on your own computer through Ollama (`npm run local`).
- **Cheaper nonstop listening:** prompt caching, a short recent-history window, and a choice of cheaper Claude models.
- **Explain anything:** web pages, YouTube videos (from their captions), PDFs (scanned ones too), Word, PowerPoint, text, subtitles and pictures, plus recordings with a speech-to-text service. It briefs you out loud and answers your questions from the content, and you can interrupt at any point.
- **Refusal fallback:** if Claude declines a request, the API automatically retries it on a fallback model (`fallbacks: "default"`).

---

## Project layout

```
my-voice-app/
├── caller/                  🎙️ App 1: Voice Caller
│   ├── server.js            tiny static file server (no dependencies)
│   ├── package.json
│   ├── public/index.html    the whole caller: mic, speech recognition, speech, chat log
│   └── public/support-calls.json  support call companies, problems and caller moods
└── ai-agent/                🤖 App 2: AI Voice Agent
    ├── server.js            Express + WebSocket server, talks to Claude, also serves the caller page
    ├── local-model.js       the free local model option (Ollama)
    ├── content.js           Explain it: reads web pages, YouTube captions, PDF, Word, PowerPoint, text and more
    ├── briefing.js          Explain it: the briefing and question prompts
    ├── origin.js            only pages on this computer may connect
    ├── test/                tests (npm test)
    ├── package.json
    └── public/dashboard.html  live transcript dashboard (at /dashboard)
```

## Messages between the apps

The caller connects to `ws://localhost:3001/talk` and they exchange JSON:

| Direction | Message | Meaning |
|---|---|---|
| Caller → Agent | `{"type":"utterance","id":3,"text":"…"}` | Something you said (`id` numbers each turn) |
| Caller → Agent | `{"type":"interrupt"}` | You talked over the AI (or pressed Stop); cancel the current reply |
| Caller → Agent | `{"type":"duo_next","id":7,"scenario":"friends","call":1,"topic":"…","lines":[{"speaker":0,"text":"…"}]}` | Listen mode: write the next line. Whoever didn't speak last talks next (0 = Maya or Priya, 1 = Leo or the customer, 2 = you jumping in; after your line, `answer` says which AI replies). `scenario` is `friends` or `support`; for support, `domain` (`telecom`, `banking`, `healthcare`, `aviation`) and `mood` (`frustrated`, `angry`, `mixed`); `call` numbers the support calls; `lines` holds only the current call |
| Caller → Agent | `{"type":"brief_next","id":9,"contentId":"…","next":"brief","length":"standard","turns":[{"kind":"brief","text":"…"},{"kind":"q","text":"…"}]}` | Explain it: `next` is `brief` (carry on with the briefing) or `answer` (answer the last question). `turns` is the conversation so far, as spoken: `brief` is the briefing (cut-off parts end with " —"), `q` your questions, `a` the answers. `length` is `short`, `standard` or `long` |
| Agent → Caller | `{"type":"duo_speaker","id":7,"speaker":1,"name":"Leo","other":"Maya"}` | Listen mode: who is about to talk |
| Agent → Caller | `{"type":"searching","id":3}` | The AI is looking something up on the web |
| Agent → Caller | `{"type":"delta","id":3,"text":"…"}` | The next piece of the AI's reply |
| Agent → Caller | `{"type":"done","id":3}` | The reply is finished (`"interrupted":true` if cut off; `"ended":true` when a support call just ended) |
| Agent → Caller | `{"type":"error","id":3,"text":"…"}` | Something went wrong; the caller speaks this message (Explain it adds `"code":"content_missing"` when the content has to be loaded again) |

The dashboard connects with `?role=watch` and only receives a copy of the conversation.

Explain it loads content over plain HTTP first. Both answer with `{"id","title","kind","words","note","truncated","usedPercent"}`, or `{"error":"…"}` with a message to show:

| Request | Meaning |
|---|---|
| `POST /content/link` with `{"url":"…","lang":"en-US"}` | Read a web page, a YouTube video's captions, or a file behind a link |
| `POST /content/link` with `{"text":"…","title":"…"}` | Use pasted text |
| `POST /content/file`, the file as the body, its name in the `X-File-Name` header | Read an uploaded file (up to 25 MB) |

The agent only accepts these requests, and WebSocket connections, from pages opened on this computer (`localhost`), so another website you visit can't use your agent or your API key.

---

## Customizing

| What | Where |
|---|---|
| The AI's personality and speaking style (Talk mode) | `TALK_PROMPT` in `ai-agent/server.js` |
| Maya and Leo's names and personalities | `PERSONAS` in `ai-agent/server.js` |
| Rules for sounding natural when spoken | `VOICE_RULES` in `ai-agent/server.js` |
| Topic suggestions in Listen mode | `FRIEND_TOPICS` in `caller/public/index.html` |
| Support call companies, agents, policies and problems (add a new industry here) | `domains` in `caller/public/support-calls.json` |
| Support callers' names and moods | `customers` and `moods` in `caller/public/support-calls.json` |
| How the support agent handles upset callers | `agentPrompt` in `ai-agent/server.js` |
| Longest support call | `MAX_CALL_LINES` in `caller/public/index.html` |
| Turn off web search | Remove `tools: TOOLS` in `ai-agent/server.js` |
| Which Claude model | `CLAUDE_MODEL=… npm start` (see Run it) |
| How hard Claude thinks | `output_config.effort` in `ai-agent/server.js` |
| Which free local model | `npm run local -- --model <name>` |
| Turn off the refusal fallback | Remove the `betas` and `fallbacks` lines in `ai-agent/server.js` |
| Ports | `PORT=4000 npm start` (then update the agent address in the caller's Settings) |
| Language | The caller uses your browser's language for speech recognition |
| How Explain it briefs you and answers questions | `briefPrompt` in `ai-agent/briefing.js` |
| Briefing lengths | `BRIEF_LENGTHS` in `ai-agent/briefing.js` |
| Which file types it reads, and how | `readBuffer` and `detectKind` in `ai-agent/content.js` |
| How long it waits for a follow-up question | `armResume` calls in `caller/public/index.html` |

## Troubleshooting

| Problem | Fix |
|---|---|
| "Agent offline — retrying…" | Start the AI agent (`cd ai-agent && npm start`) and check the address in Settings. |
| "Sorry, I hit a problem reaching the AI" | Check the agent's terminal. With Claude, usually the API key is missing or wrong. With the local model, Ollama isn't open or the model isn't downloaded. |
| The local model is very slow | Try a smaller model (`npm run local -- --model llama3.2`) and close other heavy apps. |
| The mic button is greyed out | Your browser has no speech recognition. Use Chrome, Edge or Safari, or type. |
| "Microphone permission was denied" | Allow the microphone in the browser's site settings and reload. |
| The AI keeps answering itself | Turn off "Let me interrupt", or use headphones. |
| Maya and Leo sound the same | Your device has only one voice for your language. They still get different pitches; install more voices in your system's speech settings, or pick them in Settings. |
| A pause before some replies | The AI is searching the web; the status says so. |
| The transcript keeps jumping to the newest line | It follows only while you're at the latest message. Scroll up and it stays where you are; tap **⬇ Latest**, or scroll back to the end, to follow again. |
| Explain it: "I could only find a few words on …" | The page builds its text with JavaScript or needs a sign-in. Save it as a PDF (or copy the text) and load that instead. |
| Explain it: a YouTube video "has no captions" | Only videos with captions can be read. Download the subtitles (`.srt` or `.vtt`) if you have them, or set up `TRANSCRIBE_URL` and upload the recording. |
| Explain it: "I don't have that content any more" | The agent was restarted. Load the link or file again. |
| Explain it reads itself back as a question | "Let me interrupt" is on and the mic hears the speaker. Use headphones, or turn it off and use ✋🎤. |
| Explain it doesn't work from the caller on port 3000 | Open the agent's own address (http://localhost:3001) instead, or check the agent address in Settings. |
