// Only pages opened on this computer may use the agent. Browsers send the page's address as
// "Origin" with every WebSocket and upload; without this check, any website you visit could
// connect to the agent on localhost and use the app (and your API key), for example to make it
// read pages on your private network and tell that website what they say.
export function originAllowed(origin) {
  if (!origin) return true; // not a web page (for example curl or a script on this computer)
  try {
    const { protocol, hostname } = new URL(origin);
    return /^https?:$/.test(protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  } catch { return false; }
}
