// Only pages opened on this computer may use the agent. Browsers send the page's address as
// "Origin" with every WebSocket and upload; without this check, any website you visit could
// connect to the agent on localhost and use the app (and your API key), for example to make it
// read pages on your private network and tell that website what they say.
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export function originAllowed(origin) {
  if (!origin) return true; // not a web page (for example curl or a script on this computer)
  return localOrigin(origin) !== null;
}

// The allowed origin rebuilt from known values (scheme, one of LOCAL_HOSTS and a port number),
// so a CORS header never echoes the request's own text back. Null when it isn't a local page.
export function localOrigin(origin) {
  let url;
  try { url = new URL(origin); } catch { return null; }
  const scheme = { "http:": "http", "https:": "https" }[url.protocol];
  const host = LOCAL_HOSTS.find((h) => h === url.hostname);
  if (!scheme || !host) return null;
  const port = url.port ? Number(url.port) : 0;
  const suffix = port ? ":" + port : "";
  return scheme + "://" + host + suffix;
}
