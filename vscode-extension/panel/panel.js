const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

class ChatViewProvider {
  /**
   * @param {vscode.ExtensionContext} context
   * @param {object} extension API to expose to panel
   */
  constructor(context, extension) {
    this._context = context;
    this._extension = extension;
    this._view = null;
  }

  resolveWebviewView(webviewView, context, token) {
    try {
      this._view = webviewView;

      webviewView.webview.options = {
        enableScripts: true,
        localResourceRoots: [this._context.extensionUri]
      };

      const htmlPath = path.join(this._context.extensionPath, 'panel', 'panel.html');
      let html = fs.readFileSync(htmlPath, 'utf8');

      webviewView.webview.html = html;

      webviewView.webview.onDidReceiveMessage(async data => {
        switch (data.type) {
          case 'sendMessage': {
            this._extension.handleChatInput(data.text, data.attachedFiles);
            break;
          }
          case 'switchAI': {
            this._extension.setCurrentAI(data.target);
            this.postMessage({ type: 'aiSwitched', target: data.target });
            break;
          }
          case 'agentMode': {
            this._extension.setAgentMode(data.enabled);
            break;
          }
          case 'searchFiles': {
            try {
              const query = data.query.toLowerCase();
              // Search for all files not in node_modules or .git
              const uris = await vscode.workspace.findFiles('**/*', '{**/node_modules/**,**/.git/**}');
              
              // Filter and format the results
              const matches = uris
                .filter(uri => uri.fsPath.toLowerCase().includes(query))
                .slice(0, 10) // Limit to 10 results for performance/UI
                .map(uri => {
                  const wsFolder = vscode.workspace.getWorkspaceFolder(uri);
                  const relativePath = wsFolder ? 
                    path.relative(wsFolder.uri.fsPath, uri.fsPath) : 
                    path.basename(uri.fsPath);
                  
                  return {
                    name: path.basename(uri.fsPath),
                    fsPath: uri.fsPath,
                    relativePath: relativePath
                  };
                });
                
              this.postMessage({ type: 'fileResults', query: data.query, files: matches });
            } catch (err) {
              console.error("[AI Bridge] File search error:", err);
            }
            break;
          }
          case 'insertCode': {
            const activeEditor = vscode.window.activeTextEditor;
            if (!activeEditor) {
              vscode.window.showErrorMessage("AI Bridge: No active editor to insert into.");
              return;
            }
            await activeEditor.edit((editBuilder) => {
              const pos = activeEditor.selection.active;
              editBuilder.insert(pos, data.text);
            });
            break;
          }
          case 'artifactAction': {
            const { action, artifact } = data;
            if (action === 'create') {
              // Delegate to the same handleArtifacts flow in extension.js
              extension.handleArtifacts([artifact], "");
            } else if (action === 'preview') {
              vscode.workspace.openTextDocument({
                content: artifact.code,
                language: artifact.lang || 'plaintext',
              }).then(doc => vscode.window.showTextDocument(doc, { preview: true }));
            }
            break;
          }
        }
      });

      // When the view becomes visible, push the current connection status
      webviewView.onDidChangeVisibility(() => {
        if (webviewView.visible) {
          this._extension.pushStatusToPanel();
        }
      });

      // Push initial status
      this._extension.pushStatusToPanel();
    } catch (err) {
      vscode.window.showErrorMessage("AI Bridge Panel Error: " + err.message);
      console.error(err);
    }
  }

  postMessage(message) {
    if (this._view) {
      this._view.webview.postMessage(message);
    }
  }
}

module.exports = ChatViewProvider;