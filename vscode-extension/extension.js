/**
 * AI Bridge - VS Code Extension
 * ==============================
 * Connects to the local WebSocket server at localhost:8080.
 * Adds a command "Send to AI" (Ctrl+Shift+A / right-click menu).
 *
 * Flow:
 *  1. User selects code (or no selection → whole file is used)
 *  2. Extension sends the text to the WebSocket server
 *  3. Server forwards to the browser extension
 *  4. Browser extension interacts with the AI website
 *  5. Response returns through server → extension → webview panel
 */

const vscode = require("vscode");
const WebSocket = require("ws");
const zlib = require("zlib");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

const SERVER_URL = "ws://localhost:8080";
const RECONNECT_DELAY_MS = 3000;

let socket = null;
let isConnected = false;
let reconnectTimer = null;

// Resolve/reject holders for pending queries
let pendingResolve = null;
let pendingReject = null;

// Status bar item showing connection state
let statusBarItem = null;

// Reference to the auto-started server process (null if user started manually)
let managedServerProcess = null;

// Currently selected AI: "claude" | "chatgpt" | "gemini"
let currentAI = "claude";

// Agent mode state
let isAgentMode = false;

/**
 * Called by panel.js when user clicks an AI selector button.
 */
function setCurrentAI(target) {
  currentAI = target;
  console.log("[AI Bridge] Switched target AI to:", target);
}

/**
 * Called by panel.js when agent mode toggle changes.
 */
function setAgentMode(enabled) {
  isAgentMode = enabled;
  console.log("[AI Bridge] Agent mode:", enabled ? "ON" : "OFF");
}

// ──────────────────────────────────────────
// Auto Server Start
// Checks if the server is already running; if not, starts it automatically.
// ──────────────────────────────────────────

/**
 * Try a one-shot WebSocket connection to check if server is up.
 * Resolves true if it connects, false if it fails.
 */
function isServerRunning() {
  return new Promise((resolve) => {
    const testSocket = new WebSocket("ws://localhost:8080");
    const timer = setTimeout(() => {
      testSocket.terminate();
      resolve(false);
    }, 1500);

    testSocket.on("open", () => {
      clearTimeout(timer);
      testSocket.close();
      resolve(true);
    });

    testSocket.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

/**
 * Start the relay server as a child process.
 * Called from activate() when server is not already running.
 */
async function autoStartServer(context) {
  const running = await isServerRunning();

  if (running) {
    console.log("[AI Bridge] Server already running — skipping auto-start.");
    return;
  }

  const serverPath = path.join(__dirname, "..", "server", "server.js");
  console.log("[AI Bridge] Auto-starting server:", serverPath);

  managedServerProcess = spawn("node", [serverPath], {
    detached: false,
    stdio: "pipe",
    windowsHide: true,
  });

  managedServerProcess.stdout.on("data", (data) => {
    console.log("[AI Bridge Server]", data.toString().trim());
  });

  managedServerProcess.stderr.on("data", (data) => {
    console.error("[AI Bridge Server ERR]", data.toString().trim());
  });

  managedServerProcess.on("exit", (code) => {
    console.log("[AI Bridge] Server process exited with code:", code);
    managedServerProcess = null;
  });

  // Register cleanup: kill server when VS Code closes
  context.subscriptions.push({
    dispose: () => {
      if (managedServerProcess) {
        console.log("[AI Bridge] Killing managed server process...");
        managedServerProcess.kill();
        managedServerProcess = null;
      }
    },
  });

  // Give server a moment to boot then notify user
  await new Promise((r) => setTimeout(r, 1000));
  vscode.window.showInformationMessage(
    "✅ AI Bridge Server started automatically on port 8080!"
  );
  console.log("[AI Bridge] Server auto-started successfully.");
}

// ──────────────────────────────────────────
// Extension activation
// ──────────────────────────────────────────

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  console.log("[AI Bridge] Extension activating...");

  // Create status bar item (bottom bar)
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.text = "$(sync~spin) AI Bridge: Connecting...";
  statusBarItem.tooltip = "AI Bridge WebSocket status";
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Auto-start server if not already running, then connect
  autoStartServer(context).then(() => {
    connectToServer();
  });

  // Register the main command
  const sendCommand = vscode.commands.registerCommand("aiBridge.sendToAI", handleSendToAI);
  context.subscriptions.push(sendCommand);

  // Clean up WebSocket on deactivation
  context.subscriptions.push({
    dispose: () => {
      if (socket) {
        socket.removeAllListeners();
        try { socket.close(); } catch (e) {}
      }
    },
  });
}

function deactivate() {
  if (socket) {
    socket.removeAllListeners();
    try { socket.close(); } catch (e) {}
  }
  if (managedServerProcess) {
    managedServerProcess.kill();
    managedServerProcess = null;
  }
}

// ──────────────────────────────────────────
// WebSocket connection logic
// ──────────────────────────────────────────

function connectToServer() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return; // Already open or connecting
  }

  updateStatus("connecting");

  if (socket) {
    socket.removeAllListeners();
    try { socket.close(); } catch (e) {}
  }

  try {
    socket = new WebSocket(SERVER_URL);
  } catch (err) {
    console.error("[AI Bridge] Failed to create WebSocket:", err.message);
    scheduleReconnect();
    return;
  }

  socket.on("open", function() {
    isConnected = true;
    console.log("[AI Bridge] ✅ Connected to AI Bridge server.");
    updateStatus("connected");

    // Announce ourselves using `this` to ensure we send on the opened socket
    sendCompressed(this, { type: "identify", client: "vscode" });

    // Update panel
    if (module.exports.chatProvider) module.exports.pushStatusToPanel();
  });

  socket.on("message", (raw) => {
    // Attempt decompression first
    zlib.unzip(raw, (err, unzipped) => {
      let dataStr = "";
      if (err) {
        // Fallback or uncompressed error handling
        dataStr = raw.toString();
      } else {
        dataStr = unzipped.toString();
      }

      let msg;
      try {
        msg = JSON.parse(dataStr);
      } catch {
        console.warn("[AI Bridge] Non-JSON message:", dataStr);
        return;
      }

    if (msg.type === "ack" || msg.type === "status") {
      console.log("[AI Bridge]", msg.message);
      return;
    }

    if (msg.type === "partial_response") {
      // Live streaming: update the panel with partial text as AI types
      if (module.exports.chatProvider) {
        module.exports.chatProvider.postMessage({ type: "partial_response", text: msg.text });
      }
      return;
    }

    if (msg.type === "available_ais") {
      // Forward to panel so availability indicators update
      if (module.exports.chatProvider) {
        module.exports.chatProvider.postMessage({ type: "available_ais", ais: msg.ais });
      }
      return;
    }

    if (msg.type === "response") {
      // Resolve any pending QuickPick-style query
      if (pendingResolve) {
        pendingResolve(msg.text);
        pendingResolve = null;
        pendingReject = null;
      }

      // Auto-handle artifacts (code files from Claude's Artifact panel)
      if (msg.artifacts && msg.artifacts.length > 0) {
        handleArtifacts(msg.artifacts, msg.text);
      }

      if (msg.agentMode) {
        // Agent mode: parse JSON and execute actions
        let parsed;
        try { parsed = JSON.parse(msg.text); } catch {
          const match = msg.text.match(/\{[\s\S]*\}/);
          if (match) { try { parsed = JSON.parse(match[0]); } catch {} }
        }
        if (!parsed) {
          parsed = { thoughts: "Could not parse response", plan: [], actions: [{ type: "message", content: msg.text }] };
        }
        executeAgentResponse(parsed);
      } else {
        // Normal mode: show as chat message
        if (module.exports.chatProvider) {
          module.exports.chatProvider.postMessage({
            type: 'response',
            text: msg.text,
            artifacts: msg.artifacts || [],
          });
        }
        updateStatus("connected");
      }
      return;
    }

    if (msg.type === "error") {
      console.error("[AI Bridge] Error from server/browser:", msg.message);
      if (pendingReject) {
        pendingReject(new Error(msg.message));
        pendingResolve = null;
        pendingReject = null;
      }
      if (module.exports.chatProvider) {
        module.exports.chatProvider.postMessage({ type: 'error', text: msg.message });
      }
      return;
    }
    }); // <-- Close the zlib.unzip callback
  });

  socket.on("close", () => {
    isConnected = false;
    console.log("[AI Bridge] 🔴 Disconnected from server.");
    updateStatus("disconnected");

    if (module.exports.chatProvider) module.exports.pushStatusToPanel();

    if (pendingReject) {
      pendingReject(new Error("Connection to AI Bridge server was lost."));
      pendingResolve = null;
      pendingReject = null;
    }

    scheduleReconnect();
  });

  socket.on("error", (err) => {
    console.error("[AI Bridge] WebSocket error:", err.message);
    // close event fires right after
  });
}

function scheduleReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  updateStatus("reconnecting");
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    console.log("[AI Bridge] Reconnecting...");
    connectToServer();
  }, RECONNECT_DELAY_MS);
}

function updateStatus(state) {
  if (!statusBarItem) return;
  switch (state) {
    case "connected":
      statusBarItem.text = "$(check) AI Bridge: Ready";
      statusBarItem.backgroundColor = undefined;
      break;
    case "disconnected":
      statusBarItem.text = "$(circle-slash) AI Bridge: Disconnected";
      statusBarItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      break;
    case "reconnecting":
      statusBarItem.text = "$(sync~spin) AI Bridge: Reconnecting...";
      statusBarItem.backgroundColor = undefined;
      break;
    case "connecting":
      statusBarItem.text = "$(sync~spin) AI Bridge: Connecting...";
      statusBarItem.backgroundColor = undefined;
      break;
    case "sending":
      statusBarItem.text = "$(loading~spin) AI Bridge: Waiting for AI...";
      statusBarItem.backgroundColor = undefined;
      break;
  }
  
  // Also push this update to the sidebar if it's open
  pushStatusToPanel();
}

// ──────────────────────────────────────────
// AI options for the QuickPick selector
// ──────────────────────────────────────────

const AI_OPTIONS = [
  {
    label:       "$(globe) Claude",
    description: "claude.ai",
    detail:      "Anthropic's Claude — great for code review and explanations",
    target:      "claude",
  },
  {
    label:       "$(sparkle) ChatGPT",
    description: "chatgpt.com",
    detail:      "OpenAI's ChatGPT — versatile general-purpose AI",
    target:      "chatgpt",
  },
  {
    label:       "$(star) Gemini",
    description: "gemini.google.com",
    detail:      "Google's Gemini — excellent for long context and analysis",
    target:      "gemini",
  },
];

// Remember the last AI chosen so it's pre-selected next time
let lastChosenTarget = null;

// ──────────────────────────────────────────
// Command handler: Send to AI
// ──────────────────────────────────────────

async function handleSendToAI() {
  // 1. Check connection
  if (!isConnected || !socket || socket.readyState !== WebSocket.OPEN) {
    vscode.window.showErrorMessage(
      "AI Bridge: Not connected to server. Please start the server with `npm start` in the ai-bridge folder."
    );
    return;
  }

  // 2. Get text from editor
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showErrorMessage("AI Bridge: No active editor found.");
    return;
  }

  let text = editor.document.getText(editor.selection);
  if (!text || text.trim() === "") {
    text = editor.document.getText();
  }

  if (!text.trim()) {
    vscode.window.showWarningMessage("AI Bridge: The file is empty. Nothing to send.");
    return;
  }

  // 3. Show AI selector QuickPick
  // Pre-select the last used AI so repeat queries are instant
  const sortedOptions = lastChosenTarget
    ? [...AI_OPTIONS].sort((a) => (a.target === lastChosenTarget ? -1 : 1))
    : AI_OPTIONS;

  const picked = await vscode.window.showQuickPick(sortedOptions, {
    title:             "AI Bridge — Choose AI",
    placeHolder:       "Which AI should receive this query?",
    matchOnDescription: true,
    matchOnDetail:     true,
  });

  if (!picked) return; // User dismissed

  lastChosenTarget = picked.target;
  const aiLabel = picked.description; // e.g. "claude.ai"

  // 4. Send the query with target
  updateStatus("sending");
  vscode.window.showInformationMessage(`AI Bridge: Sending to ${aiLabel}… please wait.`);

  const queryPayload = { type: "query", text, target: picked.target, agentMode: isAgentMode };
  sendCompressed(socket, queryPayload);

  // 5. Wait for response (with timeout)
  let responseText = "";
  try {
    responseText = await new Promise((resolve, reject) => {
      pendingResolve = resolve;
      pendingReject = reject;

      // 3-minute safety timeout
      setTimeout(() => {
        if (pendingReject) {
          pendingReject(new Error("Timed out waiting for AI response (3 minutes)."));
          pendingResolve = null;
          pendingReject = null;
        }
      }, 180000);
    });
  } catch (err) {
    updateStatus("connected");
    vscode.window.showErrorMessage("AI Bridge: " + err.message);
    return;
  }

  updateStatus("connected");

  // 6. Show the response in a Webview panel
  showResponsePanel(text, responseText, editor, aiLabel);
}

// ──────────────────────────────────────────
// Sidebar Chat UI Integration
// ──────────────────────────────────────────

function pushStatusToPanel() {
  if (module.exports.chatProvider) {
    module.exports.chatProvider.postMessage({
      type: "status",
      connected: isConnected,
    });
  }
}

// ──────────────────────────────────────────
// Agent Mode Helpers
// ──────────────────────────────────────────

// ──────────────────────────────────────────
// Artifact Handler — auto-create files from Claude Artifact panel
// ──────────────────────────────────────────

// Maps common language names / extensions to file extensions
const LANG_TO_EXT = {
  html: "html", css: "css", javascript: "js", js: "js",
  typescript: "ts", ts: "ts", python: "py", py: "py",
  jsx: "jsx", tsx: "tsx", json: "json", markdown: "md",
  md: "md", sql: "sql", shell: "sh", bash: "sh",
  yaml: "yaml", yml: "yml", rust: "rs", go: "go",
  java: "java", cpp: "cpp", c: "c", php: "php",
};

function guessExtension(artifact) {
  if (artifact.title) {
    // If title already has an extension, use it
    const extMatch = artifact.title.match(/\.(\w+)$/);
    if (extMatch) return extMatch[1];
  }
  if (artifact.lang) {
    return LANG_TO_EXT[artifact.lang.toLowerCase()] || artifact.lang.toLowerCase();
  }
  // Sniff the code itself
  const code = artifact.code;
  if (code.startsWith("<!DOCTYPE") || code.startsWith("<html")) return "html";
  if (code.includes("import React") || code.includes("jsx")) return "jsx";
  if (code.startsWith("{") || code.startsWith("[")) return "json";
  return "txt";
}

function guessFilename(artifact, index) {
  if (artifact.title && artifact.title.match(/\.\w+$/)) return artifact.title;
  const ext = guessExtension(artifact);
  const base = artifact.title
    ? artifact.title.replace(/[^a-zA-Z0-9_\-]/g, "_").toLowerCase()
    : `ai_file_${index + 1}`;
  return `${base}.${ext}`;
}

async function handleArtifacts(artifacts, responseText) {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return;
  const rootPath = folders[0].uri.fsPath;

  for (let i = 0; i < artifacts.length; i++) {
    const artifact = artifacts[i];
    const suggestedName = guessFilename(artifact, i);

    // Ask the user what to do with each artifact
    const choice = await vscode.window.showInformationMessage(
      `🤖 AI Bridge: Claude created "${suggestedName}" (${artifact.code.length} chars). What would you like to do?`,
      { modal: false },
      "✅ Create File",
      "📋 Copy to Clipboard",
      "👁 Preview",
      "❌ Skip"
    );

    if (choice === "✅ Create File") {
      // Let user confirm/change the filename
      const filename = await vscode.window.showInputBox({
        prompt: "File name to create in workspace root",
        value: suggestedName,
        validateInput: v => v.trim() ? null : "Filename cannot be empty",
      });
      if (!filename) continue;

      const fullPath = path.join(rootPath, filename);
      try {
        // Check if file exists — show diff if so
        if (fs.existsSync(fullPath)) {
          const existing = fs.readFileSync(fullPath, "utf8");
          const approved = await showDiffAndAsk(fullPath, existing, artifact.code, filename);
          if (!approved) {
            sendToPanel("action", `❌ Skipped overwrite: ${filename}`);
            continue;
          }
        }
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, artifact.code, "utf8");
        const doc = await vscode.workspace.openTextDocument(fullPath);
        await vscode.window.showTextDocument(doc, { preview: false });
        sendToPanel("action", `✅ Created: ${filename}`);
        vscode.window.showInformationMessage(`✅ AI Bridge: Created ${filename}`);
      } catch (e) {
        sendToPanel("action", `❌ Failed to create ${filename}: ${e.message}`);
      }

    } else if (choice === "📋 Copy to Clipboard") {
      await vscode.env.clipboard.writeText(artifact.code);
      vscode.window.showInformationMessage(`📋 Copied ${suggestedName} to clipboard.`);

    } else if (choice === "👁 Preview") {
      // Show code in a temporary untitled document
      const doc = await vscode.workspace.openTextDocument({
        content: artifact.code,
        language: artifact.lang || guessExtension(artifact),
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }
    // "❌ Skip" — do nothing
  }
}

/** Send a typed message to the sidebar panel */
function sendToPanel(type, content) {
  if (module.exports.chatProvider) {
    module.exports.chatProvider.postMessage({ type, content });
  }
}

/** Scan the workspace directory tree (max depth 3) */
function getProjectContext() {
  const rootPath = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
  if (!rootPath) return "";

  const IGNORED = ["node_modules", ".git", "dist", "build", ".next", ".vscode", "out"];
  let structure = "## Project Structure\n";

  function scanDir(dirPath, depth = 0) {
    if (depth > 2) return; // max depth 3 levels (0, 1, 2)
    try {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (IGNORED.includes(entry.name)) continue;
        const indent = "  ".repeat(depth);
        if (entry.isDirectory()) {
          structure += indent + "📁 " + entry.name + "\n";
          scanDir(path.join(dirPath, entry.name), depth + 1);
        } else {
          structure += indent + "📄 " + entry.name + "\n";
        }
      }
    } catch {}
  }

  scanDir(rootPath);
  return structure;
}

/** Show a diff and ask user to approve or reject */
async function showDiffAndAsk(filePath, oldContent, newContent, label) {
  const tempPath = filePath + ".ai-proposed";
  fs.writeFileSync(tempPath, newContent, "utf8");
  try {
    await vscode.commands.executeCommand(
      "vscode.diff",
      vscode.Uri.file(filePath),
      vscode.Uri.file(tempPath),
      `🤖 AI Proposed Changes: ${label}`
    );
  } catch {}

  const choice = await vscode.window.showInformationMessage(
    `Apply AI changes to ${label}?`,
    { modal: true },
    "✅ Apply",
    "❌ Reject"
  );
  try { fs.unlinkSync(tempPath); } catch {}
  return choice === "✅ Apply";
}

/** Execute a structured agent response (JSON with actions array) */
async function executeAgentResponse(jsonResponse) {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    sendToPanel("action", "❌ No workspace folder open.");
    return;
  }
  const rootPath = folders[0].uri.fsPath;

  // Show thoughts
  if (jsonResponse.thoughts) {
    sendToPanel("thinking", jsonResponse.thoughts);
  }
  // Show plan
  if (jsonResponse.plan?.length > 0) {
    sendToPanel("plan", jsonResponse.plan);
  }

  const actions = jsonResponse.actions || [];
  for (const action of actions) {

    // CREATE FILE
    if (action.type === "create_file") {
      try {
        const fullPath = path.join(rootPath, action.path);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, action.content || "", "utf8");
        const doc = await vscode.workspace.openTextDocument(fullPath);
        await vscode.window.showTextDocument(doc, { preview: false });
        sendToPanel("action", "✅ Created: " + action.path);
      } catch (e) {
        sendToPanel("action", "❌ Failed to create " + action.path + ": " + e.message);
      }
    }

    // EDIT FILE
    if (action.type === "edit_file") {
      try {
        const fullPath = path.join(rootPath, action.path);
        const content = fs.readFileSync(fullPath, "utf8");
        if (!content.includes(action.diff.old)) {
          sendToPanel("action", "⚠️ Could not find target code in: " + action.path);
          continue;
        }
        const newContent = content.split(action.diff.old).join(action.diff.new);
        const approved = await showDiffAndAsk(fullPath, content, newContent, action.path);
        if (approved) {
          fs.writeFileSync(fullPath, newContent, "utf8");
          sendToPanel("action", "✅ Edited: " + action.path);
        } else {
          sendToPanel("action", "❌ Rejected: " + action.path);
        }
      } catch (e) {
        sendToPanel("action", "❌ Failed to edit " + action.path + ": " + e.message);
      }
    }

    // DELETE FILE
    if (action.type === "delete_file") {
      const confirm = await vscode.window.showWarningMessage(
        `Delete ${action.path}?`, { modal: true }, "Yes, Delete", "Cancel"
      );
      if (confirm === "Yes, Delete") {
        try {
          fs.unlinkSync(path.join(rootPath, action.path));
          sendToPanel("action", "🗑️ Deleted: " + action.path);
        } catch (e) {
          sendToPanel("action", "❌ Failed to delete " + action.path + ": " + e.message);
        }
      } else {
        sendToPanel("action", "❌ Delete cancelled: " + action.path);
      }
    }

    // RUN COMMAND
    if (action.type === "run_command") {
      const DANGEROUS = ["rm -rf", "format c:", "del /f", "rmdir /s", "rd /s", "shutdown", ":(){ :|:& };"];
      if (DANGEROUS.some(d => action.command.toLowerCase().includes(d))) {
        sendToPanel("action", "🚫 Blocked dangerous command: " + action.command);
        continue;
      }
      const terminal = vscode.window.createTerminal("🤖 AI Bridge Agent");
      terminal.show();
      terminal.sendText(action.command);
      sendToPanel("action", "⚡ Ran: " + action.command);
    }

    // MESSAGE (plain response, no file changes)
    if (action.type === "message") {
      sendToPanel("message", action.content);
    }
  }
}

async function handleChatInput(text, attachedFiles = []) {
  if (!isConnected || !socket || socket.readyState !== WebSocket.OPEN) {
    if (module.exports.chatProvider) {
      module.exports.chatProvider.postMessage({
        type: "error",
        text: "AI Bridge is not connected. Please start the server with `npm start`."
      });
    }
    return;
  }
  
  // Use currently selected target from the panel selector
  const target = currentAI || undefined;
  
  let finalText = text;

  // In agent mode, prepend project structure as context
  if (isAgentMode) {
    const context = getProjectContext();
    finalText = context + "\n## Task\n" + text;
  }

  // Append any attached files
  if (attachedFiles && attachedFiles.length > 0) {
    finalText += "\n\n---\n";
    for (const file of attachedFiles) {
      try {
        const uri = vscode.Uri.file(file.fsPath);
        const uint8Array = await vscode.workspace.fs.readFile(uri);
        const fileContent = new TextDecoder().decode(uint8Array);
        
        finalText += `\nFile: ${file.name}\n\`\`\`\n${fileContent}\n\`\`\`\n`;
      } catch (err) {
        console.error(`[AI Bridge] Could not read attached file ${file.name}:`, err);
        finalText += `\nFile: ${file.name}\n[Error reading file]\n`;
      }
    }
  }

  const queryPayload = { type: "query", text: finalText, target, agentMode: isAgentMode };
  updateStatus("sending");
  sendCompressed(socket, queryPayload);
}

// Helper function to compress WebSocket payloads
function sendCompressed(ws, data) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const jsonStr = JSON.stringify(data);
  zlib.gzip(jsonStr, (err, compressed) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!err) {
      ws.send(compressed);
    } else {
      console.error("[AI Bridge] Compression error:", err);
      ws.send(jsonStr); // fallback to uncompressed
    }
  });
}

// ──────────────────────────────────────────
// Webview panel for displaying AI response
// ──────────────────────────────────────────

function activate_wrapper(context) {
  activate(context);
  
  // Register Sidebar Chat Provider here, where module.exports is fully formed
  const ChatViewProvider = require("./panel/panel");
  const chatProvider = new ChatViewProvider(context, module.exports);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("aiBridge.chatView", chatProvider)
  );
  module.exports.chatProvider = chatProvider;
}

// Track the existing panel so we can reuse it
let responsePanel = null;

function showResponsePanel(queryText, responseText, editor, aiLabel) {
  // Reuse or create the panel
  if (responsePanel) {
    responsePanel.reveal(vscode.ViewColumn.Beside, true);
  } else {
    responsePanel = vscode.window.createWebviewPanel(
      "aiBridgeResponse",
      "AI Bridge Response",
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );

    responsePanel.onDidDispose(() => {
      responsePanel = null;
    });

    responsePanel.webview.onDidReceiveMessage(async (msg) => {
      if (msg.type === "insert") {
        const activeEditor = vscode.window.activeTextEditor;
        if (!activeEditor) {
          vscode.window.showErrorMessage("AI Bridge: No active editor to insert into.");
          return;
        }
        await activeEditor.edit((editBuilder) => {
          const pos = activeEditor.selection.active;
          editBuilder.insert(pos, "\n\n" + msg.text);
        });
        vscode.window.showInformationMessage("AI Bridge: Response inserted into file.");
      }
    });
  }

  // Update panel title to show which AI responded
  responsePanel.title = `AI Bridge — ${aiLabel || "Response"}`;

  // Build the HTML content for the webview
  responsePanel.webview.html = buildWebviewHtml(queryText, responseText, aiLabel);
}

// ──────────────────────────────────────────
// Webview HTML builder
// ──────────────────────────────────────────

function buildWebviewHtml(queryText, responseText, aiLabel) {
  // Escape HTML to prevent XSS
  const esc = (s) =>
    s.replace(/&/g, "&amp;")
     .replace(/</g, "&lt;")
     .replace(/>/g, "&gt;")
     .replace(/"/g, "&quot;");

  const displayQuery = esc(queryText.length > 300 ? queryText.substring(0, 300) + "..." : queryText);
  const displayResponse = esc(responseText);
  const fullResponseJson = JSON.stringify(responseText);
  const aiName = aiLabel || "AI Website";

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AI Bridge Response</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --card: var(--vscode-editorWidget-background, #1e293b);
      --border: var(--vscode-widget-border, #334155);
      --accent: var(--vscode-button-background, #6366f1);
      --accent-hover: var(--vscode-button-hoverBackground, #4f46e5);
      --btn-fg: var(--vscode-button-foreground, #fff);
      --pre-bg: var(--vscode-textBlockQuote-background, #0f172a);
      --font: var(--vscode-editor-font-family, "Consolas", monospace);
    }

    * { margin: 0; padding: 0; box-sizing: border-box; }

    body {
      background: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 14px;
      line-height: 1.6;
      padding: 24px;
      max-width: 900px;
    }

    h1 {
      font-size: 20px;
      font-weight: 700;
      margin-bottom: 4px;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .subtitle {
      font-size: 12px;
      opacity: 0.5;
      margin-bottom: 24px;
    }

    section {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
      margin-bottom: 20px;
    }

    section h2 {
      font-size: 12px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      opacity: 0.5;
      margin-bottom: 12px;
    }

    pre {
      background: var(--pre-bg);
      border-radius: 6px;
      padding: 12px;
      font-family: var(--font);
      font-size: 13px;
      white-space: pre-wrap;
      word-break: break-word;
      overflow: hidden;
      max-height: 200px;
      overflow-y: auto;
    }

    .response-text {
      white-space: pre-wrap;
      word-break: break-word;
      line-height: 1.7;
      font-size: 14px;
    }

    .actions {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      margin-top: 16px;
    }

    button {
      background: var(--accent);
      color: var(--btn-fg);
      border: none;
      border-radius: 6px;
      padding: 8px 16px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }

    button:hover { background: var(--accent-hover); }

    button.secondary {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--fg);
    }

    button.secondary:hover { background: var(--card); }

    #copyFeedback {
      font-size: 12px;
      opacity: 0;
      transition: opacity 0.3s;
      align-self: center;
    }

    #copyFeedback.show { opacity: 1; }
  </style>
</head>
<body>
  <h1>🤖 AI Bridge Response</h1>
  <p class="subtitle">Response from <strong>${aiName}</strong> via your browser extension</p>

  <section>
    <h2>📤 Your Query</h2>
    <pre>${displayQuery}</pre>
  </section>

  <section>
    <h2>💬 AI Response</h2>
    <div class="response-text" id="responseContent">${displayResponse}</div>

    <div class="actions">
      <button onclick="insertIntoFile()">📥 Insert into File</button>
      <button class="secondary" onclick="copyToClipboard()">📋 Copy</button>
      <span id="copyFeedback">✅ Copied!</span>
    </div>
  </section>

  <script>
    const vscode = acquireVsCodeApi();
    const fullText = ${fullResponseJson};

    function insertIntoFile() {
      vscode.postMessage({ type: "insert", text: fullText });
    }

    function copyToClipboard() {
      navigator.clipboard.writeText(fullText).then(() => {
        const fb = document.getElementById("copyFeedback");
        fb.classList.add("show");
        setTimeout(() => fb.classList.remove("show"), 2000);
      });
    }
  </script>
</body>
</html>`;
}

// ──────────────────────────────────────────
// Export
// ──────────────────────────────────────────

module.exports = {
  activate: activate_wrapper,
  deactivate,
  pushStatusToPanel,
  handleChatInput,
  handleArtifacts,
  setCurrentAI,
  setAgentMode,
};