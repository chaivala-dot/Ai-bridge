/**
 * AI Bridge - Browser Extension Background Service Worker
 * =========================================================
 * Maintains the persistent WebSocket connection to the local relay server.
 * Forwards incoming messages to the active AI tab via content.js.
 * Sends responses from content.js back through the WebSocket.
 */

const SERVER_URL = "ws://localhost:8080";
const RECONNECT_DELAY_MS = 3000; // Wait 3 s before reconnecting

let socket = null;
let isConnected = false;
let reconnectTimer = null;
let pendingQuery = false; // tracks whether a query is awaiting a response

// ──────────────────────────────────────────
// Keepalive: ping every 20 s to prevent Chrome from suspending the service worker
// Chrome MV3 suspends SWs after ~30 s of inactivity, killing the WebSocket.
// ──────────────────────────────────────────
chrome.alarms.create("keepAlive", { periodInMinutes: 0.33 }); // ~20 seconds

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "keepAlive") return;
  if (socket && socket.readyState === WebSocket.OPEN) {
    // Send a ping to keep both the SW and connection alive
    socket.send(JSON.stringify({ type: "ping" }));
  } else if (!isConnected) {
    // Reconnect if the connection dropped while SW was suspended
    connect();
  }
});

// ──────────────────────────────────────────
// WebSocket connection management
// ──────────────────────────────────────────

function connect() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return; // Already connecting or connected
  }

  console.log("[AI Bridge BG] Connecting to server at", SERVER_URL);

  if (socket) {
    // Clean up old socket just in case
    socket.onclose = null;
    socket.onerror = null;
    socket.onopen = null;
    socket.onmessage = null;
    try { socket.close(); } catch (e) {}
  }

  try {
    socket = new WebSocket(SERVER_URL);
  } catch (err) {
    console.error("[AI Bridge BG] Failed to create WebSocket:", err);
    scheduleReconnect();
    return;
  }

  // ── OPEN ─────────────────────────────────
  socket.addEventListener("open", (event) => {
    isConnected = true;
    console.log("[AI Bridge BG] ✅ Connected to AI Bridge server.");

    // Identify ourselves as the browser extension
    event.target.send(JSON.stringify({ type: "identify", client: "browser" }));

    // Update the extension badge to show green ✓
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#22c55e" });

    // Broadcast which AI tabs are open to VS Code
    setTimeout(async () => {
      const ais = await getOpenAITabs();
      // FIX: use sendToServer (compressed) so the server can relay it to VS Code
      sendToServer({ type: "available_ais", ais });
      console.log("[AI Bridge BG] Sent available_ais:", ais);
    }, 800);
  });

  // ── MESSAGE ───────────────────────────────
  socket.addEventListener("message", async (event) => {
    let msgStr;
    try {
      // Decompress incoming Blob/Buffer using DecompressionStream
      const ds = new DecompressionStream('gzip');
      if (typeof event.data === 'string') {
        msgStr = event.data;
      } else {
        const decompressedStream = event.data.stream().pipeThrough(ds);
        msgStr = await new Response(decompressedStream).text();
      }
    } catch (err) {
      console.error("[AI Bridge BG] Decompression error:", err);
      // Fallback
      msgStr = typeof event.data === 'string' ? event.data : await event.data.text();
    }

    let msg;
    try {
      msg = JSON.parse(msgStr);
    } catch {
      console.warn("[AI Bridge BG] Non-JSON message received:", msgStr);
      return;
    }

    console.log("[AI Bridge BG] Message from server:", msg.type);

    if (msg.type === "ack" || msg.type === "status") {
      // Informational only, nothing to forward
      return;
    }

    // When VS Code connects, send it the current available AI tabs
    if (msg.type === "identify" && msg.client === "vscode") {
      const ais = await getOpenAITabs();
      // FIX: use sendToServer (compressed) so the server can relay it to VS Code
      sendToServer({ type: "available_ais", ais });
      console.log("[AI Bridge BG] VS Code identified — sent available_ais:", ais);
      return;
    }

    if (msg.type === "query") {
      // Forward the query to the active AI tab
      await sendQueryToAITab(msg);
    }
  });

  // ── CLOSE ─────────────────────────────────
  socket.addEventListener("close", () => {
    isConnected = false;
    console.log("[AI Bridge BG] 🔴 Disconnected from server. Reconnecting...");
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#ef4444" });
    scheduleReconnect();
  });

  // ── ERROR ─────────────────────────────────
  socket.addEventListener("error", (err) => {
    console.error("[AI Bridge BG] WebSocket error:", err);
    // The close event fires right after, which triggers reconnect
  });
}

function scheduleReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    console.log("[AI Bridge BG] Attempting to reconnect...");
    connect();
  }, RECONNECT_DELAY_MS);
}

// ──────────────────────────────────────────
// Forward a query to the active AI tab
// ──────────────────────────────────────────

// Map target names → URL match patterns
const TARGET_PATTERNS = {
  claude:  "https://claude.ai/*",
  chatgpt: "https://chatgpt.com/*",
  gemini:  "https://gemini.google.com/*",
};

const TARGET_LABELS = {
  claude:  "claude.ai",
  chatgpt: "chatgpt.com",
  gemini:  "gemini.google.com",
};

// ──────────────────────────────────────────
// Check which AI tabs are currently open in Chrome
// ──────────────────────────────────────────

async function getOpenAITabs() {
  const result = {};
  for (const [name, pattern] of Object.entries(TARGET_PATTERNS)) {
    const tabs = await chrome.tabs.query({ url: pattern });
    result[name] = tabs.length > 0;
  }
  return result; // e.g. { claude: true, chatgpt: false, gemini: false }
}

const TARGET_URLS = {
  claude:  "https://claude.ai/new",
  chatgpt: "https://chatgpt.com/",
  gemini:  "https://gemini.google.com/app",
};

// All supported patterns (used when no target is specified)
const ALL_AI_PATTERNS = Object.values(TARGET_PATTERNS);

async function sendQueryToAITab(msg) {
  const target = msg.target; // "claude" | "chatgpt" | "gemini" | undefined

  let tabs = [];

  if (target && TARGET_PATTERNS[target]) {
    // Route to the specific AI the user chose
    tabs = await chrome.tabs.query({ url: TARGET_PATTERNS[target] });

    if (tabs.length === 0) {
      const label = TARGET_LABELS[target];
      console.log(`[AI Bridge BG] No ${label} tab found. Auto-opening...`);
      sendToServer({ type: "status", message: `Auto-opening ${label}...` });
      
      const newTab = await chrome.tabs.create({ url: TARGET_URLS[target] });
      
      // Wait for the new tab to finish loading
      await new Promise((resolve) => {
        chrome.tabs.onUpdated.addListener(function listener(tabId, info) {
          if (tabId === newTab.id && info.status === "complete") {
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }
        });
      });
      
      // Give SPA frameworks a moment to initialize DOM elements
      await new Promise((r) => setTimeout(r, 1500));
      tabs = [newTab];
    }
  } else {
    // No specific target — use the first open AI tab we find
    for (const pattern of ALL_AI_PATTERNS) {
      const found = await chrome.tabs.query({ url: pattern });
      if (found.length > 0) {
        tabs = found;
        break;
      }
    }

    if (tabs.length === 0) {
      sendError("No AI website tab found. Please open an AI tab in Chrome.");
      return;
    }
  }

  const targetTab = tabs[0];
  console.log("[AI Bridge BG] Routing query to tab:", targetTab.url);

  // Wake up the tab — bring it to the foreground so it's fully active.
  try {
    await chrome.windows.update(targetTab.windowId, { focused: true });
    await chrome.tabs.update(targetTab.id, { active: true });
    await new Promise((r) => setTimeout(r, 800));
    console.log("[AI Bridge BG] Tab awakened, sending query...");
  } catch (e) {
    console.warn("[AI Bridge BG] Could not focus tab/window:", e.message);
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: targetTab.id },
      files: ["content.js"]
    });
  } catch {
    // Content script already injected — fine to ignore
  }

  pendingQuery = true;
  chrome.tabs.sendMessage(targetTab.id, {
    type: "query",
    text: msg.text,
    agentMode: !!msg.agentMode,
    target: msg.target || null
  });
  console.log("[AI Bridge BG] Query sent to content script (agentMode:", !!msg.agentMode, ").");
}

// ──────────────────────────────────────────
// Listen for responses sent back by content.js via chrome.runtime.sendMessage
//
// FIX: Merged the two duplicate onMessage listeners into one.
// Previously there were two listeners, both handling "response" and "error",
// which caused every message to be forwarded to VS Code TWICE.
// ──────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Handle status queries from popup (no sender.tab)
  if (msg.type === "get_status") {
    sendResponse({ connected: isConnected });
    return true;
  }

  // Only handle messages from content scripts (tabs)
  if (!sender.tab) return;

  if (msg.type === "partial_response") {
    // Stream partial AI response to VS Code panel in real time
    sendToServer({ type: "partial_response", text: msg.text });
    return;
  }

  if (msg.type === "response" && pendingQuery) {
    pendingQuery = false;

    // Refocus VS Code after response received
    chrome.windows.getAll().then(allWindows => {
      const vsCodeWin = allWindows.find(w => w.type === "normal" && !w.focused);
      if (vsCodeWin) {
        chrome.windows.update(vsCodeWin.id, { focused: true });
        console.log("[AI Bridge BG] Refocused VS Code window.");
      }
    }).catch(e => console.warn("[AI Bridge BG] Could not refocus VS Code:", e.message));

    console.log("[AI Bridge BG] Got response from content script, forwarding to VS Code.");
    sendToServer(msg);

  } else if (msg.type === "error" && pendingQuery) {
    pendingQuery = false;

    // Refocus VS Code on error too
    chrome.windows.getAll().then(allWindows => {
      const vsCodeWin = allWindows.find(w => w.type === "normal" && !w.focused);
      if (vsCodeWin) chrome.windows.update(vsCodeWin.id, { focused: true });
    }).catch(() => {});

    console.error("[AI Bridge BG] Content script returned error:", msg.message);
    sendError(msg.message);
  }

  return true; // Keep message channel open for async sendResponse
});

// ──────────────────────────────────────────
// Helper: send a compressed message to the server
// ──────────────────────────────────────────

async function sendToServer(payload) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    try {
      const jsonStr = JSON.stringify(payload);
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      writer.write(new TextEncoder().encode(jsonStr));
      writer.close();
      const compressedBuffer = await new Response(cs.readable).arrayBuffer();
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(compressedBuffer);
      } else {
        console.warn("[AI Bridge BG] Socket disconnected during compression.");
      }
    } catch (err) {
      console.error("[AI Bridge BG] Compression error:", err);
      // Fallback to uncompressed
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(payload));
      } else {
        console.warn("[AI Bridge BG] Socket disconnected during compression error handling.");
      }
    }
  } else {
    console.warn("[AI Bridge BG] Cannot send — not connected to server.");
  }
}

function sendError(message) {
  sendToServer({ type: "error", message });
}

// ──────────────────────────────────────────
// Global Error Handling
// ──────────────────────────────────────────
self.addEventListener("error", (event) => {
  const msg = `[Browser BG Error] ${event.message} at ${event.filename}:${event.lineno}`;
  console.error(msg);
  sendError(msg);
});

self.addEventListener("unhandledrejection", (event) => {
  const msg = `[Browser BG Promise Error] ${event.reason?.message || event.reason}`;
  console.error(msg);
  sendError(msg);
});

// ──────────────────────────────────────────
// Start
// ──────────────────────────────────────────
connect();