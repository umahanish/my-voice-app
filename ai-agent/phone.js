// npm run phone — start the voice app and give it a secure https:// link for your phone.
//
// Phones only allow the microphone on https:// pages. This starts the app on your computer,
// opens a free temporary Cloudflare tunnel (no account needed) and prints the link as a QR code.
// A random access key is added to the link so other people who find the address can't use it.
import crypto from "node:crypto";
import fs from "node:fs";
import qrcode from "qrcode-terminal";
import { Tunnel, bin, install } from "cloudflared";

process.env.ACCESS_KEY ||= crypto.randomBytes(9).toString("base64url");
const PORT = Number(process.env.PORT || 3001);
await import("./server.js"); // starts the voice app

if (!fs.existsSync(bin)) {
  console.log("Downloading cloudflared (one time only)…");
  await install(bin);
}

console.log("Opening a secure link for your phone…");
const t = Tunnel.quick(`http://localhost:${PORT}`);
let gotUrl = false;
t.on("url", (url) => {
  // Only a real quick-tunnel address (the library also reports api.trycloudflare.com from error messages).
  if (gotUrl || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(url) || url.startsWith("https://api.")) return;
  gotUrl = true;
  const link = `${url}/?key=${process.env.ACCESS_KEY}`;
  setTimeout(() => { // give the tunnel a moment to finish connecting
    console.log("\n📱 Scan this with your phone's camera:\n");
    qrcode.generate(link, { small: true });
    console.log(`\n   ${link}\n`);
    console.log(`   Live transcript: ${url}/dashboard?key=${process.env.ACCESS_KEY}`);
    console.log(`   Laptop: http://localhost:${PORT}/?key=${process.env.ACCESS_KEY}`);
    console.log("\n   The link works while this window is open. Press Ctrl+C to stop.\n");
  }, 2500);
});
let lastError = "";
t.on("stderr", (line) => { if (/failed|error/i.test(line)) lastError = line.trim(); });
t.on("error", (err) => { lastError = err.message; });
t.on("exit", () => {
  if (!gotUrl) {
    console.log(`\n⚠️  Couldn't open the secure phone link${lastError ? `:\n   ${lastError}` : "."}
   Check your internet connection (some office networks block Cloudflare) and try again.
   Meanwhile the app keeps running here: on this computer at http://localhost:${PORT}/?key=${process.env.ACCESS_KEY}\n`);
    return; // keep the app running for the laptop
  }
  console.log("The phone link has closed.");
  process.exit(0);
});
const stop = () => { t.stop(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
