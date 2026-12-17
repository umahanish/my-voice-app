// Content reader for "Explain it" mode: turns a web page, a YouTube video's captions, or a file
// (PDF, Word, PowerPoint, text, Markdown, HTML, subtitles, audio, video or a picture) into plain
// text that the AI can talk you through and answer questions about.
//
// Everything here runs on this computer. Two optional helpers are passed in by server.js:
//   transcribe(buffer, name, mime)  speech to text for audio and video files (see makeTranscriber)
//   readVisual(buffer, mediaType)   Claude reads a picture or a scanned PDF that has no text layer
import crypto from "node:crypto";
import path from "node:path";
import { parse as parseHtml } from "node-html-parser";
import JSZip from "jszip";

export const MAX_BYTES = 25 * 1024 * 1024; // the largest file or download accepted (25 MB)
const FETCH_TIMEOUT_MS = 30_000;
const UA = "Mozilla/5.0 (compatible; VoiceAppReader/1.0)";

// An error with a plain-language explanation, shown on the page as is.
export class ContentError extends Error {
  constructor(userMessage, status = 422) { super(userMessage); this.userMessage = userMessage; this.status = status; }
}

// ---------------------------------------------------------------------------
// Small text helpers
// ---------------------------------------------------------------------------
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", deg: "°", euro: "€", pound: "£", middot: "·", bull: "•" };
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

// Tidy whitespace but keep paragraph breaks.
export function tidy(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u00a0\t\f\v ]+/g, " ")
    .split("\n").map((line) => line.trim()).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const words = (t) => (t.match(/\S+/g) || []).length;

// Keep the first `max` characters, cut at a paragraph or sentence break where possible.
export function clip(text, max) {
  if (text.length <= max) return { text, truncated: false };
  let cut = text.lastIndexOf("\n\n", max);
  if (cut < max * 0.8) cut = text.lastIndexOf(". ", max) + 1;
  if (cut < max * 0.8) cut = max;
  return { text: text.slice(0, cut).trim(), truncated: true };
}

function decodeText(buffer, charset) {
  try { return new TextDecoder(charset || "utf-8").decode(buffer); }
  catch { return new TextDecoder("utf-8").decode(buffer); }
}
const charsetOf = (type) => /charset=["']?([\w-]+)/i.exec(type || "")?.[1];

// ---------------------------------------------------------------------------
// Web pages
// ---------------------------------------------------------------------------
const NOISE = "script, style, noscript, template, svg, canvas, iframe, object, embed, nav, aside, footer, form, button, select, input, textarea, dialog, [hidden], [aria-hidden=true], [role=navigation], [role=complementary], [role=contentinfo], [role=dialog]";

// Pulls the readable text out of an HTML page: the article or main part if there is one.
export function htmlToText(html) {
  const root = parseHtml(html, { comment: false });
  const meta = (sel) => root.querySelector(sel)?.getAttribute("content")?.trim();
  // The parser decodes entities (&amp; and so on) in text and attributes already.
  const title = meta('meta[property="og:title"]') || root.querySelector("title")?.text?.trim() || root.querySelector("h1")?.text?.trim() || "";
  const description = meta('meta[name="description"]') || meta('meta[property="og:description"]') || "";
  const body = root.querySelector("body") || root;
  for (const n of body.querySelectorAll("script, style, noscript, template")) n.remove();
  const textLen = (n) => n.text.replace(/\s+/g, " ").length;
  // The biggest <article> or <main> wins if it holds a fair share of the page's text.
  const candidates = body.querySelectorAll("article, main, [role=main]");
  let main = candidates.sort((a, b) => textLen(b) - textLen(a))[0];
  if (!main || textLen(main) < Math.min(500, textLen(body) * 0.3)) main = body;
  for (const n of main.querySelectorAll(NOISE)) n.remove();
  if (main === body) for (const n of main.querySelectorAll("header, [role=banner]")) n.remove();
  // Paragraph breaks between block elements, so the AI sees the structure.
  for (const n of main.querySelectorAll("p, div, section, li, h1, h2, h3, h4, h5, h6, tr, br, blockquote, pre, figcaption, dd, dt")) {
    n.insertAdjacentHTML("afterend", "\n\n");
  }
  for (const n of main.querySelectorAll("h1, h2, h3, h4, h5, h6")) n.insertAdjacentHTML("beforebegin", "\n\n");
  const text = tidy(main.textContent);
  return { title: tidy(title), description: tidy(description), text };
}

// ---------------------------------------------------------------------------
// YouTube: reads the video's captions (made by the uploader, or YouTube's automatic ones)
// ---------------------------------------------------------------------------
export function youtubeId(input) {
  let url;
  try { url = new URL(input); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  let id = null;
  if (host === "youtu.be") id = url.pathname.split("/")[1];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = url.pathname === "/watch" ? url.searchParams.get("v") : /^\/(?:shorts|embed|live|v)\/([\w-]{11})/.exec(url.pathname)?.[1];
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

// YouTube caption files come in two XML shapes: <text start dur>…</text> and <p t d><s>…</s></p>.
export function captionsToText(xml) {
  const parts = [];
  for (const m of xml.matchAll(/<(text|p)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
    // Entities are sometimes escaped twice (&amp;#39;), so decode twice.
    const t = decodeEntities(decodeEntities(m[2].replace(/<[^>]+>/g, ""))).replace(/\s+/g, " ").trim();
    if (t && t !== parts.at(-1)) parts.push(t);
  }
  // A paragraph break every so often keeps a long transcript readable.
  const out = [];
  for (let i = 0; i < parts.length; i += 20) out.push(parts.slice(i, i + 20).join(" "));
  return tidy(out.join("\n\n"));
}

// Picks the best caption track: written by people over automatic, the preferred language first.
export function pickCaptionTrack(tracks, lang = "en") {
  const base = (l) => (l || "").toLowerCase().split("-")[0];
  const want = base(lang);
  const human = (t) => t.kind !== "asr";
  const order = [
    (t) => human(t) && base(t.languageCode) === want,
    (t) => !human(t) && base(t.languageCode) === want,
    (t) => human(t) && base(t.languageCode) === "en",
    (t) => !human(t) && base(t.languageCode) === "en",
    human,
    () => true,
  ];
  for (const test of order) { const t = tracks.find(test); if (t) return t; }
  return null;
}

async function readYouTube(id, { fetchImpl, lang }) {
  const headers = { "user-agent": UA, "accept-language": `${lang || "en"},en;q=0.8`, cookie: "CONSENT=YES+1" };
  const watchUrl = `https://www.youtube.com/watch?v=${id}`;
  let page;
  try {
    const res = await fetchImpl(watchUrl, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    page = await res.text();
  } catch { throw new ContentError("I couldn't reach YouTube. Check your internet connection and try again."); }
  const key = /"INNERTUBE_API_KEY":\s*"([\w-]+)"/.exec(page)?.[1];
  if (!key) throw new ContentError("YouTube didn't let me read this video (it may be asking to sign in, or blocking automatic access). Upload the video's subtitles file (.srt or .vtt), or the video or audio file itself if transcription is set up.");
  let player;
  try {
    const res = await fetchImpl(`https://www.youtube.com/youtubei/v1/player?key=${key}&prettyPrint=false`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ context: { client: { clientName: "ANDROID", clientVersion: "20.10.38", hl: lang || "en" } }, videoId: id }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    player = await res.json();
  } catch { throw new ContentError("YouTube didn't answer properly. Try again in a minute."); }
  const status = player?.playabilityStatus;
  if (status?.status && status.status !== "OK") {
    throw new ContentError(`YouTube won't play this video here (${status.reason || status.status}). It may be private, age-restricted or blocked in your region.`);
  }
  const title = player?.videoDetails?.title || "YouTube video";
  const author = player?.videoDetails?.author;
  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  const track = pickCaptionTrack(tracks, lang);
  if (!track) throw new ContentError(`"${title}" has no captions I can read. Download the video or its audio and upload it here (needs transcription, see the README), or upload a subtitles file.`);
  let xml;
  try {
    const res = await fetchImpl(track.baseUrl.replace(/&fmt=[^&]*/, ""), { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    xml = await res.text();
  } catch { throw new ContentError("I found the video's captions but couldn't download them. Try again in a minute."); }
  const text = captionsToText(xml);
  if (words(text) < 20) throw new ContentError(`YouTube returned empty captions for "${title}". Upload a subtitles file or the video's audio instead.`);
  const description = tidy(player?.videoDetails?.shortDescription || "").slice(0, 2000);
  return {
    title, kind: "video", source: watchUrl,
    note: `${track.kind === "asr" ? "Automatic" : "Uploaded"} captions (${track.languageCode})${author ? `, channel: ${author}` : ""}`,
    text: (description ? `Video description:\n${description}\n\nTranscript:\n` : "") + text,
  };
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------
const EXT = {
  pdf: [".pdf"], docx: [".docx"], pptx: [".pptx"],
  html: [".html", ".htm", ".xhtml"],
  subtitles: [".srt", ".vtt"],
  text: [".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".xml", ".log", ".yaml", ".yml", ".rst", ".tex"],
  audio: [".mp3", ".m4a", ".wav", ".ogg", ".oga", ".flac", ".webm", ".mp4", ".mov", ".mpeg", ".mpga", ".m4v", ".aac", ".opus"],
  image: [".png", ".jpg", ".jpeg", ".gif", ".webp"],
  unsupported: [".doc", ".ppt", ".xls", ".xlsx", ".odt", ".odp", ".ods", ".rtf", ".pages", ".key", ".numbers", ".epub", ".zip"],
};
const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

function sniffImage(b) {
  if (b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

// Works out what a file is from its name, its type and its first bytes.
export async function detectKind(buffer, name = "", mime = "") {
  const ext = path.extname(name.split(/[?#]/)[0]).toLowerCase();
  const type = (mime || "").split(";")[0].trim().toLowerCase();
  const head = buffer.subarray(0, 512).toString("latin1");
  if (head.startsWith("%PDF-") || type === "application/pdf") return { kind: "pdf" };
  const image = sniffImage(buffer);
  if (image) return { kind: "image", mediaType: image };
  if (head.startsWith("PK\u0003\u0004")) {
    try {
      const zip = await JSZip.loadAsync(buffer);
      if (zip.file("word/document.xml")) return { kind: "docx" };
      if (zip.file("ppt/presentation.xml")) return { kind: "pptx" };
    } catch {}
    return { kind: "unsupported", ext: ext || ".zip" };
  }
  for (const [kind, exts] of Object.entries(EXT)) if (exts.includes(ext)) return { kind, ext, mediaType: IMAGE_TYPES[ext] };
  if (/^(audio|video)\//.test(type)) return { kind: "audio" };
  if (type.startsWith("image/")) return { kind: "unsupported", ext: type };
  if (type === "text/html" || type === "application/xhtml+xml" || /^\s*(<!doctype html|<html)/i.test(head)) return { kind: "html" };
  if (type === "text/vtt" || head.startsWith("WEBVTT")) return { kind: "subtitles" };
  // Anything else that looks like text (no zero bytes near the start) is read as text.
  if (type.startsWith("text/") || /json|xml|yaml|csv|markdown/.test(type) || !buffer.subarray(0, 8000).includes(0)) return { kind: "text" };
  return { kind: "unsupported", ext: ext || type };
}

// Subtitle files: keep the words, drop numbers, timings and styling.
export function subtitlesToText(s) {
  const lines = s.replace(/\r/g, "").split("\n").filter((l) =>
    l.trim() && l.trim() !== "WEBVTT" && !/^\d+$/.test(l.trim()) && !/-->/.test(l) && !/^(NOTE|STYLE|REGION)\b/.test(l.trim()));
  const out = [];
  for (const l of lines) { const t = decodeEntities(l.replace(/<[^>]+>/g, "")).trim(); if (t && t !== out.at(-1)) out.push(t); }
  return tidy(out.join(" ").replace(/([.!?…]["”’]?) /g, "$1\n"));
}

// PowerPoint: the text on each slide, plus the speaker notes.
export async function pptxToText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const num = (n) => Number(/(\d+)\.xml$/.exec(n)?.[1] || 0);
  const slides = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => num(a) - num(b));
  const paras = (xml) => [...xml.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)]
    .map((p) => decodeEntities([...p[0].matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((t) => t[1]).join("")).trim())
    .filter(Boolean);
  const out = [];
  for (const [i, name] of slides.entries()) {
    const body = paras(await zip.file(name).async("string"));
    // The notes for a slide are linked from the slide's relationships file.
    const rels = await zip.file(name.replace("slides/", "slides/_rels/") + ".rels")?.async("string");
    const notesName = rels && /Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/.exec(rels)?.[1];
    const notes = notesName ? paras(await zip.file(`ppt/notesSlides/${notesName}`)?.async("string") || "").filter((p) => !/^\d+$/.test(p)) : [];
    out.push(`Slide ${i + 1}:\n${body.join("\n")}${notes.length ? `\nSpeaker notes: ${notes.join(" ")}` : ""}`);
  }
  return tidy(out.join("\n\n"));
}

async function pdfToText(buffer) {
  const { getDocumentProxy, extractText, getMeta } = await import("unpdf");
  let pdf;
  try { pdf = await getDocumentProxy(new Uint8Array(buffer)); }
  catch (err) {
    if (/password/i.test(err?.message || "")) throw new ContentError("This PDF is password-protected. Save a copy without the password and try again.");
    throw new ContentError("I couldn't open this PDF. It may be damaged.");
  }
  const { text, totalPages } = await extractText(pdf, { mergePages: true });
  let title;
  try { title = (await getMeta(pdf)).info?.Title; } catch {}
  return { text: tidy(text || ""), pages: totalPages, title: typeof title === "string" ? title.trim() : "" };
}

async function readBuffer(buffer, name, mime, opts) {
  const found = await detectKind(buffer, name, mime);
  const baseTitle = path.basename(name || "").replace(/\.[^.]+$/, "") || "Untitled";
  switch (found.kind) {
    case "pdf": {
      const { text, pages, title } = await pdfToText(buffer);
      if (words(text) >= Math.max(5, pages * 5)) return { title: title || baseTitle, kind: "pdf", text, note: `${pages} page${pages === 1 ? "" : "s"}` };
      // Little or no text: probably scanned pages. Claude can read the pages as pictures.
      if (!opts.readVisual) throw new ContentError("This PDF has no text I can read (it's probably scanned pages). Reading scanned pages needs Claude: start the app with npm start instead of npm run local.");
      if (buffer.length > 22 * 1024 * 1024) throw new ContentError("This scanned PDF is too big for me to read the pages (the limit is about 22 MB). Split it into smaller files and try again.");
      return { title: title || baseTitle, kind: "pdf", text: tidy(await opts.readVisual(buffer, "application/pdf")), note: `${pages} scanned pages, read by Claude` };
    }
    case "docx": {
      const mammoth = (await import("mammoth")).default;
      const { value } = await mammoth.extractRawText({ buffer });
      return { title: baseTitle, kind: "document", text: tidy(value) };
    }
    case "pptx":
      return { title: baseTitle, kind: "slides", text: await pptxToText(buffer) };
    case "html": {
      const page = htmlToText(decodeText(buffer, charsetOf(mime)));
      return { title: page.title || baseTitle, kind: "web page", text: page.text, description: page.description };
    }
    case "subtitles":
      return { title: baseTitle, kind: "transcript", text: subtitlesToText(decodeText(buffer)) };
    case "text":
      return { title: baseTitle, kind: "text", text: tidy(decodeText(buffer, charsetOf(mime))) };
    case "audio": {
      if (!opts.transcribe) {
        throw new ContentError("Audio and video files need a speech-to-text service, which isn't set up. Set TRANSCRIBE_URL (and TRANSCRIBE_API_KEY if it needs one) as the README explains, then restart the app. Or upload a subtitles file (.srt or .vtt) instead.");
      }
      return { title: baseTitle, kind: "recording", text: tidy(await opts.transcribe(buffer, name || "audio", mime)), note: "transcribed from the audio" };
    }
    case "image": {
      if (!opts.readVisual) throw new ContentError("Reading pictures needs Claude: start the app with npm start instead of npm run local.");
      if (buffer.length > 5 * 1024 * 1024) throw new ContentError("This picture is bigger than 5 MB, which is too big for me to read. Save a smaller copy and try again.");
      return { title: baseTitle, kind: "picture", text: tidy(await opts.readVisual(buffer, found.mediaType)), note: "read by Claude" };
    }
    default:
      throw new ContentError(`I can't read ${found.ext ? `${found.ext} files` : "this kind of file"} yet. Try PDF, Word (.docx), PowerPoint (.pptx), a web page, text, Markdown, CSV, subtitles (.srt/.vtt), a picture, or audio/video (with transcription set up). For a spreadsheet, save it as CSV.`);
  }
}

// ---------------------------------------------------------------------------
// Downloading a link
// ---------------------------------------------------------------------------
async function download(url, fetchImpl) {
  const host = new URL(url).hostname;
  let res;
  try {
    res = await fetchImpl(url, {
      headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.9,*/*;q=0.5", "accept-language": "en;q=0.9,*;q=0.5" },
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    if (err?.name === "TimeoutError") throw new ContentError(`${host} took too long to answer. Try again, or save the page as a PDF and upload it.`);
    throw new ContentError(`I couldn't reach ${host}. Check the link and your internet connection.`);
  }
  if (!res.ok) {
    const why = res.status === 401 || res.status === 403 ? "it needs you to sign in, or it blocks automatic reading"
      : res.status === 404 ? "the page wasn't found" : res.status === 429 ? "it's limiting requests right now" : `it answered with error ${res.status}`;
    throw new ContentError(`${host} wouldn't give me that page: ${why}. You can save the page as a PDF (or copy its text) and give me that instead.`);
  }
  if (Number(res.headers.get("content-length")) > MAX_BYTES) throw new ContentError("That file is bigger than 25 MB, which is more than I can read.");
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new ContentError("That file is bigger than 25 MB, which is more than I can read.");
    chunks.push(chunk);
  }
  return { buffer: Buffer.concat(chunks), type: res.headers.get("content-type") || "", finalUrl: res.url || url };
}

// ---------------------------------------------------------------------------
// Public entry points. Each returns { title, kind, source, note, text }.
// opts: { transcribe, readVisual, fetchImpl, lang }
// ---------------------------------------------------------------------------
export async function readLink(input, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  let url;
  try { url = new URL(input.trim()); } catch { throw new ContentError("That doesn't look like a web address.", 400); }
  if (!/^https?:$/.test(url.protocol)) throw new ContentError("Only web addresses that start with http:// or https:// work here.", 400);
  const yt = youtubeId(url.href);
  if (yt) return readYouTube(yt, { fetchImpl, lang: opts.lang });
  const { buffer, type, finalUrl } = await download(url.href, fetchImpl);
  const name = path.basename(new URL(finalUrl).pathname) || new URL(finalUrl).hostname;
  const found = await readBuffer(buffer, name, type, opts);
  if (found.kind === "web page") {
    found.title = found.title || new URL(finalUrl).hostname;
    if (words(found.text) < 60) {
      throw new ContentError(`I could only find a few words on ${new URL(finalUrl).hostname}. The page probably builds its text with JavaScript or needs you to sign in. Save it as a PDF or copy its text, and give me that instead.`);
    }
  }
  return { ...found, source: finalUrl };
}

export async function readFile(buffer, name, mime, opts = {}) {
  if (!buffer?.length) throw new ContentError("That file is empty.", 400);
  return { ...(await readBuffer(buffer, name || "", mime || "", opts)), source: name || "uploaded file" };
}

export function readPastedText(text, title) {
  const t = tidy(String(text || ""));
  return { title: (title || t.split("\n")[0]).slice(0, 80) || "Pasted text", kind: "text", source: "pasted text", text: t };
}

// ---------------------------------------------------------------------------
// Loaded content is kept in memory, so the page only has to send its id with each request.
// ---------------------------------------------------------------------------
export function createContentStore({ max = 20, maxChars = 400_000 } = {}) {
  const items = new Map();
  return {
    add(found) {
      const text = tidy(found.text || "");
      if (words(text) < 5) throw new ContentError("I couldn't find any text to talk about in that.");
      const { text: kept, truncated } = clip(text, maxChars);
      const item = {
        id: crypto.randomUUID(),
        title: tidy(found.title || "Untitled").slice(0, 200),
        kind: found.kind, source: found.source, note: found.note || "",
        text: kept, words: words(kept), truncated,
        usedPercent: truncated ? Math.max(1, Math.round((kept.length / text.length) * 100)) : 100,
      };
      items.set(item.id, item);
      while (items.size > max) items.delete(items.keys().next().value); // forget the oldest
      return item;
    },
    get: (id) => items.get(id),
  };
}

// What the page is told about loaded content (everything except the text itself).
export const summaryOf = ({ text, ...rest }) => rest;

// ---------------------------------------------------------------------------
// Optional speech to text for audio and video files: any service with an OpenAI-compatible
// /v1/audio/transcriptions endpoint (a Whisper server on this computer, or a hosted one).
//   TRANSCRIBE_URL      the full endpoint address
//   TRANSCRIBE_API_KEY  its key, if it needs one
//   TRANSCRIBE_MODEL    the model name it expects (default whisper-1)
// ---------------------------------------------------------------------------
export function makeTranscriber(env = process.env, fetchImpl = fetch) {
  const url = env.TRANSCRIBE_URL;
  if (!url) return null;
  const key = env.TRANSCRIBE_API_KEY;
  const model = env.TRANSCRIBE_MODEL || "whisper-1";
  return async (buffer, name, mime) => {
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: mime || "application/octet-stream" }), name);
    form.append("model", model);
    form.append("response_format", "text");
    let res;
    try {
      res = await fetchImpl(url, { method: "POST", headers: key ? { authorization: `Bearer ${key}` } : {}, body: form, signal: AbortSignal.timeout(15 * 60_000) });
    } catch { throw new ContentError(`I couldn't reach the speech-to-text service at ${new URL(url).host}. Is it running?`); }
    const body = await res.text();
    if (!res.ok) throw new ContentError(`The speech-to-text service couldn't transcribe that (error ${res.status}): ${body.slice(0, 200)}`);
    // Most services answer plain text for response_format=text; some still send JSON.
    try { const j = JSON.parse(body); if (typeof j?.text === "string") return j.text; } catch {}
    return body;
  };
}
