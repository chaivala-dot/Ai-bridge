// AI Bridge - Popup Script
// Reads connection status from background service worker and updates the UI

const dot    = document.getElementById("statusDot");
const text   = document.getElementById("statusText");
const detail = document.getElementById("statusDetail");

function setText(connected, msg) {
  dot.className    = "status-dot " + (connected ? "connected" : "disconnected");
  text.textContent = connected ? "✅ " + msg : "🔴 " + msg;
  detail.textContent = connected
    ? "Ready for VS Code queries"
    : "Run: npm start in my-ai-bridge folder";
}

// Primary: ask background service worker for status
function checkViaMessage() {
  chrome.runtime.sendMessage({ type: "get_status" }, (response) => {
    if (chrome.runtime.lastError) {
      // Service worker may be starting up — fall back to badge text
      checkViaBadge();
      return;
    }
    if (response && response.connected) {
      setText(true, "Connected to server");
    } else {
      checkViaBadge();
    }
  });
}

// Fallback: read the badge text (set synchronously on connect/disconnect)
function checkViaBadge() {
  chrome.action.getBadgeText({}, (badgeText) => {
    if (badgeText === "ON") {
      setText(true, "Connected to server");
    } else {
      setText(false, "Server not running");
    }
  });
}

// Check immediately, then retry after 600ms
checkViaMessage();
setTimeout(checkViaMessage, 600);
