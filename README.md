# 🤖 AI Bridge

> **Chat with Claude, ChatGPT, or Gemini directly from VS Code — no API keys, no monthly fees.**

AI Bridge connects your VS Code editor to AI chat websites through a Chrome extension. Select code, ask a question, and get the response right in your editor.

---

## ⚡ Quick Start (For Everyone)

### Step 1 — First Time Setup (Do this once)

**1. Install Node.js** (if you don't have it):
- Go to [nodejs.org](https://nodejs.org)
- Download the **LTS** version
- Run the installer (click Next → Next → Finish)

**2. Run the installer:**
```
Double-click  👉  install.bat
```
This installs all required dependencies automatically.

**3. Load the Chrome Extension:**
1. Open Chrome
2. Type in the address bar: `chrome://extensions`
3. Turn ON **"Developer mode"** (toggle in top-right corner)
4. Click **"Load unpacked"**
5. Navigate to and select the `browser-extension` folder inside this project
6. You should see **"AI Bridge"** appear with a green status

**4. Install the VS Code Extension:**
1. Open VS Code
2. Press `Ctrl+Shift+P` to open the Command Palette
3. Type `Extensions: Install from VSIX` — OR —
4. Copy the `vscode-extension` folder to:
   ```
   C:\Users\YourName\.vscode\extensions\ai-bridge
   ```
5. Restart VS Code

**5. Log in to Claude.ai:**
- Open [claude.ai](https://claude.ai) in Chrome and sign in

---

### Step 2 — Every Day Use (One click!)

```
Double-click  👉  start.bat
```

This automatically:
- ✅ Starts the relay server (if not already running)
- ✅ Opens VS Code
- ✅ Opens Chrome with Claude.ai

> 💡 **The server also starts automatically when VS Code opens** — so you may not even need `start.bat`!

---

### Step 3 — Using AI Bridge in VS Code

1. Click the **🤖 robot icon** in the VS Code sidebar (Activity Bar)
2. The AI Bridge chat panel opens
3. Type your message and press **Send**
4. OR: Select some code → Right-click → **"Send to AI"** (or press `Ctrl+Shift+A`)

The AI will respond directly in the panel — no switching windows needed!

---

## 🛑 Stopping AI Bridge

```
Double-click  👉  stop.bat
```

Or just close VS Code — the server shuts down automatically.

---

## 📁 Project Structure

```
my-ai-bridge/
├── install.bat              ← Run once to set up
├── start.bat                ← Run daily to launch
├── stop.bat                 ← Stops the server
├── browser-extension/       ← Load this in Chrome
│   ├── manifest.json
│   ├── content.js           ← Talks to Claude/ChatGPT/Gemini
│   ├── background.js        ← Manages WebSocket connection
│   └── popup.html           ← Extension popup UI
├── server/
│   └── server.js            ← Relay server (WebSocket bridge)
└── vscode-extension/
    ├── extension.js         ← VS Code extension logic
    └── panel/
        └── panel.html       ← Chat panel UI
```

---

## 🤖 Supported AI Websites

| AI | URL | Status |
|----|-----|--------|
| Claude | claude.ai | ✅ Full support |
| ChatGPT | chatgpt.com | ✅ Full support |
| Gemini | gemini.google.com | ✅ Full support |

---

## 🔧 How It Works

```
VS Code  ──►  WebSocket Server  ──►  Chrome Extension  ──►  Claude.ai
         ◄──  (localhost:8080)  ◄──  (content.js)      ◄──  (browser)
```

1. You type a message in the VS Code panel
2. It goes through a local WebSocket server (no internet needed for routing)
3. The Chrome extension receives it and types it into Claude.ai
4. Claude responds — the extension reads the response
5. Response comes back to your VS Code panel

---

## ❓ Troubleshooting

**"AI Bridge: Disconnected" in status bar**
- Make sure the server is running (run `start.bat` or check VS Code auto-start notification)

**Extension not responding / empty response**
1. Refresh the Claude.ai tab in Chrome
2. Make sure you're logged in to claude.ai
3. Reload the Chrome extension at `chrome://extensions`

**Chrome extension not working**
- Make sure Developer Mode is ON in `chrome://extensions`
- Try removing and re-loading the extension

**Port 8080 already in use**
- Run `stop.bat` first, then try again

---

## 💻 Manual Start (Advanced)

If you prefer to start things manually:

```bash
# Terminal 1 — Start the server
cd server
node server.js

# Terminal 2 — Open VS Code
code .
```

---

## 📝 License

MIT — Free to use and share!
