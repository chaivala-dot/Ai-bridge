/**
 * AI Bridge - WebSocket Relay Server
 * ====================================
 * Runs on localhost:8080
 * Relays messages between the VS Code extension and the browser extension.
 *
 * Client identification:
 *   - VS Code extension sends: { type: "identify", client: "vscode" }
 *   - Browser extension sends: { type: "identify", client: "browser" }
 *
 * Message flow:
 *   VS Code → server → browser (forward query)
 *   Browser → server → VS Code (forward AI response / available_ais)
 */

const WebSocket = require("ws");
const zlib = require("zlib");

const PORT = 8080;

// Track the two client connections
let vscodeClient = null;
let browserClient = null;

// Create the WebSocket server
const wss = new WebSocket.Server({ port: PORT }, () => {
  console.log(`\n✅ AI Bridge server running on ws://localhost:${PORT}`);
  console.log("   Waiting for VS Code and Browser extensions to connect...\n");
});

// ──────────────────────────────────────────
// Handle new connections
// ──────────────────────────────────────────
wss.on("connection", (ws, req) => {
  const ip = req.socket.remoteAddress;
  console.log(`🔌 New connection from ${ip}`);

  // A client must identify itself within 5 seconds or it gets a warning
  const identifyTimeout = setTimeout(() => {
    console.warn("⚠️  A client did not identify itself in time.");
  }, 5000);

  // ──────────────────────────────────────────
  // Handle messages from any client
  // ──────────────────────────────────────────
  ws.on("message", (raw) => {
    // Attempt to decompress first
    zlib.unzip(raw, (err, unzipped) => {
      let dataStr = "";
      if (err) {
        dataStr = raw.toString();
      } else {
        dataStr = unzipped.toString();
      }

      let msg;
      try {
        msg = JSON.parse(dataStr);
      } catch (e) {
        console.error("❌ Received non-JSON message:", dataStr);
        return;
      }

      // ── IDENTIFICATION ──────────────────────
      if (msg.type === "identify") {
        clearTimeout(identifyTimeout);

        if (msg.client === "vscode") {
          vscodeClient = ws;
          ws._clientType = "vscode";
          console.log("🖥️  VS Code extension identified and registered.");
          sendCompressed(ws, { type: "ack", message: "VS Code connected to AI Bridge server." });

          // Tell the browser that VS Code just connected so it can send available_ais
          if (browserClient && browserClient.readyState === WebSocket.OPEN) {
            sendCompressed(browserClient, { type: "identify", client: "vscode" });
          }

        } else if (msg.client === "browser") {
          browserClient = ws;
          ws._clientType = "browser";
          console.log("🌐 Browser extension identified and registered.");
          sendCompressed(ws, { type: "ack", message: "Browser extension connected to AI Bridge server." });

        } else {
          console.warn("⚠️  Unknown client type:", msg.client);
        }

        // Notify each side when BOTH are open
        if (vscodeClient && browserClient) {
          const readyMsg = { type: "status", message: "Both clients connected. Ready!" };
          sendCompressed(vscodeClient, readyMsg);
          sendCompressed(browserClient, readyMsg);
          console.log("🚀 Both clients connected. Bridge is ready!\n");
        }

        return;
      }

      // ── QUERY (VS Code → Browser) ────────────
      if (msg.type === "query") {
        console.log(`📤 Forwarding query from VS Code to browser (${msg.text?.length ?? 0} chars)`);

        if (!browserClient || browserClient.readyState !== WebSocket.OPEN) {
          console.error("❌ Browser extension is not connected. Cannot forward query.");
          if (vscodeClient && vscodeClient.readyState === WebSocket.OPEN) {
            sendCompressed(vscodeClient, {
              type: "error",
              message: "Browser extension is not connected. Please open the AI website in Chrome and make sure the extension is running."
            });
          }
          return;
        }

        sendCompressed(browserClient, msg);
        return;
      }

      // ── PARTIAL RESPONSE — streaming (Browser → VS Code) ──
      // Sent repeatedly while the AI is still typing, so the panel
      // can update live instead of waiting for the full response.
      if (msg.type === "partial_response") {
        if (vscodeClient && vscodeClient.readyState === WebSocket.OPEN) {
          sendCompressed(vscodeClient, msg);
        }
        return;
      }

      // ── RESPONSE (Browser → VS Code) ─────────
      if (msg.type === "response") {
        console.log(`📥 Forwarding response from browser to VS Code (${msg.text?.length ?? 0} chars)`);

        if (!vscodeClient || vscodeClient.readyState !== WebSocket.OPEN) {
          console.error("❌ VS Code extension is not connected. Cannot forward response.");
          return;
        }

        sendCompressed(vscodeClient, msg);
        return;
      }

      // ── AVAILABLE AIS (Browser → VS Code) ────
      // FIX: This message type was previously unhandled, so the panel's
      // AI availability indicators never updated. Now we relay it to VS Code.
      if (msg.type === "available_ais") {
        console.log("📡 Forwarding available_ais to VS Code:", msg.ais);

        if (vscodeClient && vscodeClient.readyState === WebSocket.OPEN) {
          sendCompressed(vscodeClient, msg);
        }
        return;
      }

      // ── ERROR (Browser → VS Code) ─────────────
      if (msg.type === "error") {
        console.error(`❌ Error reported by ${ws._clientType}:`, msg.message);

        // Forward errors from browser back to VS Code
        if (ws._clientType === "browser" && vscodeClient && vscodeClient.readyState === WebSocket.OPEN) {
          sendCompressed(vscodeClient, msg);
        }
        return;
      }

      // ── STATUS / PING ─────────────────────────
      if (msg.type === "ping") {
        sendCompressed(ws, { type: "pong" });
        return;
      }

      console.warn("⚠️  Unrecognised message type:", msg.type);
    }); // <-- Close zlib callback
  });

  // ──────────────────────────────────────────
  // Handle disconnections
  // ──────────────────────────────────────────
  ws.on("close", () => {
    if (ws._clientType === "vscode") {
      console.log("🔴 VS Code extension disconnected.");
      vscodeClient = null;
    } else if (ws._clientType === "browser") {
      console.log("🔴 Browser extension disconnected.");
      browserClient = null;
    } else {
      console.log("🔴 Unknown client disconnected.");
    }
  });

  // ──────────────────────────────────────────
  // Handle errors
  // ──────────────────────────────────────────
  ws.on("error", (err) => {
    console.error(`❌ WebSocket error (${ws._clientType ?? "unknown"}):`, err.message);
  });
});

// ──────────────────────────────────────────
// Handle server-level errors
// ──────────────────────────────────────────
wss.on("error", (err) => {
  console.error("❌ Server error:", err.message);
  if (err.code === "EADDRINUSE") {
    console.error(`   Port ${PORT} is already in use. Is another AI Bridge server running?`);
    process.exit(1);
  }
});

// ──────────────────────────────────────────
// Helper: Compress and Send payload
// ──────────────────────────────────────────
function sendCompressed(ws, data) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const jsonStr = JSON.stringify(data);
  zlib.gzip(jsonStr, (err, compressed) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!err) {
      ws.send(compressed);
    } else {
      console.error("❌ Compression error:", err);
      ws.send(jsonStr); // fallback to uncompressed
    }
  });
}

// Graceful shutdown on Ctrl+C
process.on("SIGINT", () => {
  console.log("\n👋 Shutting down AI Bridge server...");
  wss.close(() => {
    console.log("   Server closed. Goodbye!");
    process.exit(0);
  });
});