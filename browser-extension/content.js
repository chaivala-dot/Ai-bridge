/**
 * AI Bridge - Content Script
 * ===========================
 * Injected into claude.ai, chatgpt.com, and gemini.google.com.
 */

(function () {
  "use strict";

  if (window.__aiBridgeInjected) return;
  window.__aiBridgeInjected = true;

  // Prevent Chrome from throttling this tab when it's in the background.
  // The Web Lock is held forever (promise never resolves), keeping the tab active.
  if (navigator.locks) {
    navigator.locks.request(
      'ai-bridge-keepalive',
      { mode: 'shared' },
      () => new Promise(() => {}) // never resolves = lock held forever
    );
    console.log("[AI Bridge CS] Web Lock acquired - tab throttling prevented!");
  }

  console.log("[AI Bridge CS] Content script active on:", location.hostname);

  // ──────────────────────────────────────────────────────────────
  // Agent Mode: System Prompt + JSON extractor
  // ──────────────────────────────────────────────────────────────

  const AGENT_SYSTEM_PROMPT = `You are a VS Code coding agent connected to VS Code via a browser bridge.

YOU ARE NOT TALKING TO A HUMAN. YOU ARE TALKING DIRECTLY TO VS CODE.

STRICT RULES - NEVER BREAK THESE:
1. NEVER respond with plain text explanations
2. ALWAYS respond with ONLY a raw JSON object
3. NO markdown around the JSON
4. NO backticks around the JSON
5. NO "Sure!" or "Here is..." before JSON
6. YOUR ENTIRE RESPONSE MUST BE VALID JSON ONLY

ALWAYS USE THIS EXACT FORMAT:
{
  "thoughts": "brief explanation of what you are doing",
  "plan": ["Step 1: describe step", "Step 2: describe step"],
  "actions": [
    { "type": "create_file", "path": "relative/path/file.js", "content": "full file content" },
    { "type": "edit_file", "path": "relative/path/file.js", "diff": { "old": "existing code", "new": "new code" } },
    { "type": "delete_file", "path": "relative/path/file.js" },
    { "type": "run_command", "command": "npm install express" },
    { "type": "message", "content": "only when no file changes needed" }
  ]
}`;

  // ──────────────────────────────────────────────────────────────
  // Claude Artifact Interceptor
  // Claude.ai streams responses via SSE (Server-Sent Events) through fetch().
  // Artifacts are sent as special content blocks in that stream.
  // We intercept fetch() to capture artifact code BEFORE it renders in the iframe.
  // ──────────────────────────────────────────────────────────────

  // Stores artifacts captured from the SSE stream for the latest response
  window.__aiBridgeArtifacts = [];

  // Intercept fetch at page load time (runs once when content script injects)
  (function interceptFetch() {
    const _fetch = window.fetch;
    window.fetch = async function(...args) {
      const response = await _fetch.apply(this, args);
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';

      // Only intercept Claude's message streaming endpoint
      if (!url.includes('/api/organizations') && !url.includes('claude.ai/api')) {
        return response;
      }

      // Clone so we can read the body without consuming it
      const clone = response.clone();

      // Process SSE stream in background — don't block the page
      (async () => {
        try {
          const reader = clone.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          // Temporary store for this request's artifacts
          const captured = [];

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            // SSE events are separated by double newlines
            const lines = buffer.split('\n');
            buffer = lines.pop(); // keep incomplete line

            for (const line of lines) {
              if (!line.startsWith('data:')) continue;
              const data = line.slice(5).trim();
              if (!data || data === '[DONE]') continue;

              let evt;
              try { evt = JSON.parse(data); } catch { continue; }

              // Claude sends artifacts as content blocks with type "tool_use"
              // or as "text" blocks that contain the artifact wrapper
              if (evt.type === 'content_block_start' && evt.content_block) {
                const block = evt.content_block;
                // Artifact blocks: type=tool_use with name like "repl" or "artifact"
                if (block.type === 'tool_use' && block.input) {
                  if (block.input.code || block.input.content) {
                    captured.push({
                      title: block.input.title || block.input.filename || '',
                      lang: block.input.language || block.input.type || '',
                      code: block.input.code || block.input.content || '',
                    });
                  }
                }
              }

              // Delta events accumulate artifact content
              if (evt.type === 'content_block_delta' && evt.delta) {
                const delta = evt.delta;
                if (delta.type === 'input_json_delta' && delta.partial_json) {
                  // Try to parse accumulating JSON for artifact content
                  // We'll collect and parse at the end
                  if (!window.__aiBridgePartialJson) window.__aiBridgePartialJson = '';
                  window.__aiBridgePartialJson += delta.partial_json;
                }
              }

              // Message stop — try to parse any accumulated partial JSON
              if (evt.type === 'message_stop' || evt.type === 'content_block_stop') {
                if (window.__aiBridgePartialJson) {
                  try {
                    const parsed = JSON.parse(window.__aiBridgePartialJson);
                    if (parsed.code || parsed.content) {
                      captured.push({
                        title: parsed.title || parsed.filename || '',
                        lang: parsed.language || parsed.type || '',
                        code: parsed.code || parsed.content || '',
                      });
                    }
                  } catch {}
                  window.__aiBridgePartialJson = '';
                }

                if (captured.length > 0) {
                  window.__aiBridgeArtifacts = captured;
                  console.log(`[AI Bridge CS] Intercepted ${captured.length} artifact(s) from SSE stream`);
                }
              }
            }
          }
        } catch (e) {
          // Don't break Claude if our interceptor errors
          console.warn('[AI Bridge CS] Fetch interceptor error:', e.message);
        }
      })();

      return response;
    };

    console.log('[AI Bridge CS] Fetch interceptor installed.');
  })();

  function extractArtifacts() {
    // Return what the SSE interceptor captured, then clear it
    const artifacts = window.__aiBridgeArtifacts || [];
    window.__aiBridgeArtifacts = [];

    if (artifacts.length > 0) {
      console.log(`[AI Bridge CS] Returning ${artifacts.length} intercepted artifact(s)`);
      return artifacts;
    }

    // ── Fallback: try CodeMirror editor content in main DOM ──
    // Sometimes Claude renders a code preview outside the iframe
    const fallback = [];
    const seen = new Set();

    const cmEditors = document.querySelectorAll('.cm-content, .cm-line');
    if (cmEditors.length > 0) {
      const code = Array.from(cmEditors).map(el => el.innerText).join('\n').trim();
      if (code.length > 20 && !seen.has(code)) {
        seen.add(code);
        fallback.push({ title: '', lang: '', code });
        console.log(`[AI Bridge CS] Artifact fallback (CodeMirror): ${code.length} chars`);
      }
    }

    // Also try any visible pre/code blocks not inside the input area
    document.querySelectorAll('pre code').forEach(el => {
      if (el.closest('[contenteditable]')) return;
      const code = el.innerText.trim();
      if (code.length > 50 && !seen.has(code)) {
        seen.add(code);
        fallback.push({ title: '', lang: el.className.replace('language-', '') || '', code });
      }
    });

    return fallback;
  }

  // ──────────────────────────────────────────────────────────────
  // Site-specific selectors
  // ──────────────────────────────────────────────────────────────

  const SITE_CONFIG = {
    "claude.ai": {
      inputSelector: 'div[contenteditable="true"][data-testid="chat-input"], div[contenteditable="true"].ProseMirror, div[contenteditable="true"]',
      submitSelector: 'button[data-testid="send-button"], button[aria-label="Send Message"], button[aria-label="Send message"], button[aria-label="Send"]',
      loadingSelector: 'button[aria-label="Stop Response"], button[aria-label="Stop"], [data-is-streaming="true"], [data-testid="stop-button"]',
      useContentEditable: true,
      useClaudeExtractor: true,
    },
    "chatgpt.com": {
      inputSelector: '#prompt-textarea, textarea[placeholder], div[contenteditable="true"]#prompt-textarea',
      submitSelector: 'button[data-testid="send-button"], button[aria-label="Send prompt"], button[aria-label="Send message"]',
      responseSelector: '[data-message-author-role="assistant"] .markdown, .agent-turn .markdown',
      loadingSelector: 'button[data-testid="stop-button"], button[aria-label="Stop generating"]',
      useContentEditable: false,
    },
    "gemini.google.com": {
      inputSelector: 'div[contenteditable="true"].ql-editor, rich-textarea div[contenteditable="true"], div[contenteditable="true"]',
      submitSelector: 'button.send-button, button[aria-label="Send message"], mat-icon[data-mat-icon-name="send"]',
      responseSelector: '.response-content .markdown, model-response .markdown, .model-response-text',
      loadingSelector: '.stop-button, button[aria-label="Stop response"]',
      useContentEditable: true,
    },
  };

  const hostname = location.hostname.replace(/^www\./, "");
  const config = SITE_CONFIG[hostname];

  if (!config) {
    console.warn("[AI Bridge CS] Unsupported site:", hostname);
    return;
  }

  // ──────────────────────────────────────────────────────────────
  // Claude Snapshot System
  // WeakSet of pre-existing elements + MutationObserver new-node tracking
  // ──────────────────────────────────────────────────────────────

  // Selector used to find candidate response elements
  const CLAUDE_CANDIDATE_SELECTOR =
    '[data-testid], [class*="font-"], [class*="prose"], ' +
    '.whitespace-pre-wrap, .markdown, article, [class*="message"], [class*="Message"]';

  // Blacklisted phrases that appear in Claude's UI chrome, not in responses
  const UI_BLACKLIST = [
    "Claude is AI",
    "can make mistakes",
    "double-check",
    "Sonnet",
    "Opus",
    "Haiku",
    "Extended",
    "New chat",
    "Search conversations",
    "Recents",
    "Projects",
    "Artifacts",
    "Help & support",
    "Professional plan",
    "Upgrade",
    "Try Claude",
  ];

  function isBlacklisted(text) {
    return UI_BLACKLIST.some(b => text.includes(b));
  }

  // WeakSet of elements that existed BEFORE we sent the message
  let preExistingElements = new WeakSet();

  // Array of new DOM nodes added AFTER we sent the message (tracked by MutationObserver)
  window.__aiBridgeNewNodes = [];

  // The text we most recently sent — used to filter echo of user message bubbles
  let lastSentText = "";

  // Also track DOM position as fallback
  let lastInputGrandParent = null;
  let snapshotChildCount = 0;

  /**
   * Record a WeakSet snapshot of all candidate elements on page,
   * and also record DOM position for the input element.
   * Called BEFORE submitting the message.
   */
  function recordSnapshot(inputEl) {
    // WeakSet snapshot
    preExistingElements = new WeakSet();
    document.querySelectorAll(CLAUDE_CANDIDATE_SELECTOR).forEach(el => {
      preExistingElements.add(el);
    });
    console.log("[AI Bridge CS] Snapshot: WeakSet recorded.");

    // Reset the new nodes tracker
    window.__aiBridgeNewNodes = [];

    // DOM position snapshot
    let el = inputEl;
    for (let i = 0; i < 8; i++) {
      if (!el.parentElement) break;
      el = el.parentElement;
      if (el.children.length > 2) {
        lastInputGrandParent = el;
        snapshotChildCount = el.children.length;
        break;
      }
    }
    console.log(`[AI Bridge CS] Snapshot: Conversation container has ${snapshotChildCount} children.`);
  }

  // ──────────────────────────────────────────────────────────────
  // Utilities
  // ──────────────────────────────────────────────────────────────

  function waitForElement(selector, timeout = 10000) {
    return new Promise((resolve, reject) => {
      const selectors = selector.split(",").map((s) => s.trim());
      for (const s of selectors) {
        const el = document.querySelector(s);
        if (el) return resolve(el);
      }
      const observer = new MutationObserver(() => {
        for (const s of selectors) {
          const el = document.querySelector(s);
          if (el) {
            observer.disconnect();
            clearTimeout(timer);
            resolve(el);
            return;
          }
        }
      });
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error(`Element not found after ${timeout}ms: ${selector}`));
      }, timeout);
      observer.observe(document.body, { childList: true, subtree: true });
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function typeIntoTextarea(el, text) {
    el.focus();
    let proto = null;
    if (el instanceof HTMLTextAreaElement) proto = window.HTMLTextAreaElement.prototype;
    else if (el instanceof HTMLInputElement) proto = window.HTMLInputElement.prototype;
    const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
    try {
      if (nativeSetter) nativeSetter.call(el, text);
      else el.value = text;
    } catch (e) { el.value = text; }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function typeIntoContentEditable(el, text) {
    el.focus();
    try {
      // Select all existing content and replace it via execCommand so that
      // ProseMirror / React-controlled editors (Claude.ai) properly see the change.
      // el.textContent = text bypasses the editor's internal state and results in
      // an empty submission because the framework never registers the new value.
      document.execCommand("selectAll", false, null);
      document.execCommand("insertText", false, text);

      // Fallback: if execCommand left the field empty (some browsers restrict it),
      // fall back to the direct property approach + manual events.
      if (!el.textContent.trim()) {
        el.textContent = text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
      }

      // Move cursor to end
      const range = document.createRange();
      const sel = window.getSelection();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {
      el.innerText = text;
    }
  }

  async function clickSubmit() {
    const selectors = config.submitSelector.split(",").map((s) => s.trim());
    await sleep(200);
    for (const s of selectors) {
      const btn = document.querySelector(s);
      if (btn && !btn.disabled) { btn.click(); return true; }
    }
    const inputEl = document.querySelector(config.inputSelector.split(",")[0].trim());
    if (inputEl) {
      ["keydown", "keypress", "keyup"].forEach(type => {
        inputEl.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13 }));
      });
      return true;
    }
    return false;
  }

  // ──────────────────────────────────────────────────────────────
  // MutationObserver-based wait — tracks new nodes + DOM silence
  // ──────────────────────────────────────────────────────────────

  function waitForGenerationComplete(timeout = 120000) {
    return new Promise((resolve) => {
      const start = Date.now();
      let lastMutationTime = Date.now();
      let generationStarted = false;
      let mutationCount = 0;

      const mainArea = document.querySelector('main') || document.body;

      const observer = new MutationObserver((mutations) => {
        let meaningful = 0;
        for (const m of mutations) {
          if (m.type === 'childList' && m.addedNodes.length > 0) {
            meaningful++;
            // Track every added node for Strategy 2
            m.addedNodes.forEach(node => {
              if (node.nodeType === Node.ELEMENT_NODE) {
                window.__aiBridgeNewNodes.push(node);
              }
            });
          }
          if (m.type === 'characterData') meaningful++;
        }
        if (meaningful > 0) {
          mutationCount += meaningful;
          lastMutationTime = Date.now();
          if (!generationStarted && mutationCount > 3) {
            generationStarted = true;
            console.log("[AI Bridge CS] Generation started (MutationObserver)");
          }
        }
      });

      observer.observe(mainArea, { childList: true, subtree: true, characterData: true });

      let lastStreamedText = "";

      const checkInterval = setInterval(() => {
        const now = Date.now();
        const elapsed = now - start;
        const silence = now - lastMutationTime;

        if (elapsed > timeout) {
          console.log("[AI Bridge CS] Timeout!");
          cleanup(); resolve(); return;
        }

        // Fallback: check stop button after 3s
        if (!generationStarted && elapsed > 3000) {
          const stopBtn = document.querySelector(config.loadingSelector);
          if (stopBtn) {
            generationStarted = true;
            console.log("[AI Bridge CS] Generation detected via stop button fallback");
          }
        }

        // No generation after 10s → assume instant
        if (!generationStarted && elapsed > 10000) {
          console.log("[AI Bridge CS] No generation detected, assuming instant");
          cleanup(); resolve(); return;
        }

        // ── STREAMING: send partial response every tick while generating ──
        if (generationStarted) {
          const currentText = getLatestResponse();
          if (currentText && currentText !== lastStreamedText) {
            lastStreamedText = currentText;
            chrome.runtime.sendMessage({
              type: "partial_response",
              text: currentText
            });
          }
        }

        // 3 seconds of DOM silence after generation started = done
        // (increased from 2s so long code responses fully render before capture)
        if (generationStarted && silence > 3000) {
          console.log(`[AI Bridge CS] Generation complete! (${silence}ms silence, ${mutationCount} mutations, ${window.__aiBridgeNewNodes.length} new nodes)`);
          cleanup(); resolve(); return;
        }
      }, 300);

      function cleanup() {
        observer.disconnect();
        clearInterval(checkInterval);
      }
    });
  }

  // ──────────────────────────────────────────────────────────────
  // Claude response extractor
  // 4 strategies, all filtered through isBlacklisted()
  // ──────────────────────────────────────────────────────────────

  function getClaudeResponse() {
    // The first 80 chars of what we sent — anything matching is the user bubble, not AI response
    const sentPrefix = lastSentText.substring(0, 80).trim();

    function isSentText(text) {
      if (!sentPrefix || sentPrefix.length < 10) return false;
      return text.startsWith(sentPrefix) ||
             text.includes("## Project Structure") ||
             text.includes("## Task");
    }

    function isHumanTurn(el) {
      // Skip elements inside Claude's user message bubble containers
      return !!el.closest(
        '[data-is-human-turn], [class*="human"], [class*="Human"], ' +
        '[data-testid*="human"], [data-testid*="user"]'
      );
    }

    // ── Strategy 1: WeakSet diff — find elements NOT in pre-existing set ──
    // Priority: element containing <pre>/<code> (code response) → longest text.
    // "Last element" was wrong for code responses: the last new node is often a
    // small action button or footnote, not the full response with code blocks.
    console.log("[AI Bridge CS] Claude Strategy 1: WeakSet snapshot diff");
    const currentEls = document.querySelectorAll(CLAUDE_CANDIDATE_SELECTOR);
    let bestWithCode = "";    // prefers elements that contain a code/pre block
    let bestFromWeakSet = ""; // fallback: longest new element

    for (const el of currentEls) {
      if (preExistingElements.has(el)) continue;
      if (el.closest('[contenteditable="true"]')) continue;
      if (el.closest('nav') || el.closest('aside') || el.closest('header') || el.closest('footer')) continue;
      if (isHumanTurn(el)) continue;

      const text = el.innerText?.trim() || "";
      if (text.length < 20) continue;
      if (isBlacklisted(text)) continue;
      if (isSentText(text)) continue;

      const hasCode = el.querySelector('pre, code') !== null;
      if (hasCode && text.length > bestWithCode.length) bestWithCode = text;
      if (text.length > bestFromWeakSet.length) bestFromWeakSet = text;
    }

    const strategy1Result = bestWithCode.length > 20 ? bestWithCode : bestFromWeakSet;
    if (strategy1Result.length > 20) {
      console.log(`[AI Bridge CS] Strategy 1 (WeakSet diff${bestWithCode ? " +code" : ""}): ${strategy1Result.length} chars`);
      return strategy1Result;
    }

    // ── Strategy 2: Track new nodes added by MutationObserver ──
    console.log(`[AI Bridge CS] Claude Strategy 2: scanning ${window.__aiBridgeNewNodes.length} new nodes`);
    let bestCodeFromNewNodes = "";
    let bestFromNewNodes = "";

    for (const node of window.__aiBridgeNewNodes) {
      if (!document.body.contains(node)) continue;
      if (node.closest('[contenteditable="true"]')) continue;
      if (node.closest('nav') || node.closest('aside') || node.closest('header') || node.closest('footer')) continue;
      if (isHumanTurn(node)) continue;

      const text = node.innerText?.trim() || "";
      if (text.length < 20) continue;
      if (isBlacklisted(text)) continue;
      if (isSentText(text)) continue;

      const hasCode = node.querySelector && node.querySelector('pre, code') !== null;
      if (hasCode && text.length > bestCodeFromNewNodes.length) bestCodeFromNewNodes = text;
      if (text.length > bestFromNewNodes.length) bestFromNewNodes = text;
    }

    const strategy2Result = bestCodeFromNewNodes.length > 20 ? bestCodeFromNewNodes : bestFromNewNodes;
    if (strategy2Result.length > 20) {
      console.log(`[AI Bridge CS] Strategy 2 (new nodes${bestCodeFromNewNodes ? " +code" : ""}): ${strategy2Result.length} chars`);
      return strategy2Result;
    }

    // ── Strategy 3: DOM position — new/updated children of conversation container ──
    console.log("[AI Bridge CS] Claude Strategy 3: DOM position tracking");
    if (lastInputGrandParent) {
      const currentChildren = lastInputGrandParent.children;
      console.log(`[AI Bridge CS] Strategy 3: container has ${currentChildren.length} children (was ${snapshotChildCount})`);

      // Check new children first
      let bestFromChildren = "";
      const startIdx = currentChildren.length > snapshotChildCount ? snapshotChildCount : Math.max(0, currentChildren.length - 3);
      for (let i = startIdx; i < currentChildren.length; i++) {
        const text = currentChildren[i].innerText?.trim() || "";
        if (text.length < 20 || isBlacklisted(text)) continue;
        if (isSentText(text)) continue; // Bug fix: was missing this check
        if (text.length > bestFromChildren.length) bestFromChildren = text;
      }

      if (bestFromChildren.length > 20) {
        console.log(`[AI Bridge CS] Strategy 3 (new/recent DOM child): ${bestFromChildren.length} chars`);
        return bestFromChildren;
      }
    }

    // ── Strategy 4: All elements > 100 chars, non-blacklisted, sorted by length ──
    console.log("[AI Bridge CS] Claude Strategy 4: full page scan with blacklist");
    const mainContent = document.querySelector('main') || document.body;
    const candidates = [];

    mainContent.querySelectorAll('div, p, section, article, span').forEach(el => {
      if (el.closest('[contenteditable="true"]')) return;
      if (el.closest('nav') || el.closest('aside') || el.closest('header') || el.closest('footer')) return;
      if (isHumanTurn(el)) return; // Skip user message bubbles
      if (el.querySelectorAll('div, p').length > 30) return; // Skip wrapper elements

      const text = el.innerText?.trim() || "";
      if (text.length < 100) return;
      if (text.length > 150000) return; // Too long = probably the whole page
      if (isBlacklisted(text)) return;
      if (isSentText(text)) return; // Skip echo of our own sent message

      candidates.push({ el, len: text.length, text });
    });

    // Sort: code-containing elements first, then by length descending
    candidates.sort((a, b) => {
      const aHasCode = a.el.querySelector('pre, code') !== null ? 1 : 0;
      const bHasCode = b.el.querySelector('pre, code') !== null ? 1 : 0;
      if (bHasCode !== aHasCode) return bHasCode - aHasCode;
      return b.len - a.len;
    });

    if (candidates.length > 0) {
      const best = candidates[0];
      console.log(`[AI Bridge CS] Strategy 4 (page scan): ${best.len} chars from <${best.el.tagName.toLowerCase()}>`);
      return best.text;
    }

    console.warn("[AI Bridge CS] All strategies failed!");
    return "";
  }

  function getLatestResponse() {
    if (config.useClaudeExtractor && hostname === "claude.ai") {
      return getClaudeResponse();
    }
    const selectors = (config.responseSelector || "").split(",").map(s => s.trim());
    for (const s of selectors) {
      const found = document.querySelectorAll(s);
      if (found.length > 0) return found[found.length - 1].innerText?.trim() || "";
    }
    return "";
  }

  // ──────────────────────────────────────────────────────────────
  // Polling wait for ChatGPT / Gemini
  // ──────────────────────────────────────────────────────────────

  async function waitForResponsePolling(timeout = 120000) {
    const start = Date.now();
    let lastText = "";
    let stableCount = 0;

    // Wait for the stop button to appear — but cap at 10s.
    // Previously this loop had no short-circuit: if the stop button never showed
    // (instant response or stale selector) it would burn the full 120s timeout.
    const STOP_APPEAR_TIMEOUT = 10000;
    while (Date.now() - start < Math.min(timeout, STOP_APPEAR_TIMEOUT)) {
      if (document.querySelector(config.loadingSelector)) break;
      await sleep(500);
    }

    while (Date.now() - start < timeout) {
      if (!document.querySelector(config.loadingSelector)) break;
      await sleep(500);
    }

    while (Date.now() - start < timeout) {
      await sleep(800);
      const text = getLatestResponse();
      if (text && text === lastText) {
        stableCount++;
        if (stableCount >= 4) break;
      } else {
        stableCount = 0;
        lastText = text;
        // Stream partial update to VS Code panel as text arrives
        if (text) {
          chrome.runtime.sendMessage({ type: "partial_response", text });
        }
      }
    }

    await sleep(1000);
    return getLatestResponse();
  }

  // ──────────────────────────────────────────────────────────────
  // Main message handler
  // ──────────────────────────────────────────────────────────────

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type !== "query") return;

    console.log("[AI Bridge CS] Received query:", msg.text?.substring(0, 80) + "...");

    (async () => {
      try {
        // 1. Find input element
        const inputEl = await waitForElement(config.inputSelector, 8000);
        console.log("[AI Bridge CS] Found input:", inputEl.tagName, String(inputEl.className || "").substring(0, 50));

        // 2. Record snapshot BEFORE sending (WeakSet + DOM position)
        if (config.useClaudeExtractor) {
          recordSnapshot(inputEl);
        }

        // 3. Type the query (prepend system prompt in agent mode)
        const queryText = msg.agentMode
          ? AGENT_SYSTEM_PROMPT + "\n\n---\n\n" + msg.text
          : msg.text;

        // Store what we're sending — used to filter the user message bubble from response
        lastSentText = queryText;
        const isContentEditable = inputEl.isContentEditable || inputEl.getAttribute("contenteditable") === "true";
        if (isContentEditable || config.useContentEditable) {
          typeIntoContentEditable(inputEl, queryText);
        } else {
          typeIntoTextarea(inputEl, queryText);
        }

        await sleep(400);

        // 4. Submit — start the generation observer BEFORE clicking so we don't
        //    miss DOM mutations that fire immediately after the button click.
        let generationWaiter = null;
        if (config.useClaudeExtractor) {
          generationWaiter = waitForGenerationComplete(120000);
        }

        const submitted = await clickSubmit();
        if (!submitted) throw new Error("Could not find or click the submit button.");
        console.log("[AI Bridge CS] Submitted! Waiting for response...");

        // 5. Wait for response
        let responseText = "";
        if (config.useClaudeExtractor) {
          await generationWaiter;
          await sleep(1500); // extra buffer for final render
          responseText = getLatestResponse();
        } else {
          responseText = await waitForResponsePolling(120000);
        }

        if (!responseText) throw new Error("Response text was empty.");
        console.log(`[AI Bridge CS] Got response (${responseText.length} chars). Sending back.`);

        // Extract any artifacts (code files Claude created in the Artifact panel)
        const artifacts = extractArtifacts();
        if (artifacts.length > 0) {
          console.log(`[AI Bridge CS] Found ${artifacts.length} artifact(s) to attach.`);
        }

        // 6. Send back — include agentMode flag + any artifacts
        chrome.runtime.sendMessage({
          type: "response",
          text: responseText,
          agentMode: !!msg.agentMode,
          artifacts,
        });

      } catch (err) {
        const fullErr = err.stack || err.message;
        console.error("[AI Bridge CS] Error:", fullErr);
        chrome.runtime.sendMessage({ type: "error", message: fullErr });
      }
    })();

    // No return true — we use chrome.runtime.sendMessage, not sendResponse
  });

  console.log("[AI Bridge CS] Ready and listening for queries.");
})();