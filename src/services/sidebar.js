const vscode = require("vscode");
const { aiEngine } = require("./ai");

function getNonce() {
    let text = "";
    const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}

class SidebarProvider {
    #view;
    #extensionUri;
    #context;
    #currentSessionMessages = [];
    #hasActiveSession = false;

    constructor(extensionUri, context) {
        this.#extensionUri = extensionUri;
        this.#context = context;
    }

    resolveWebviewView(webviewView, _context, _token) {
        console.log("Resolving webview view...");
        this.#view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this.#extensionUri],
        };

        const html = this.#getHtmlForWebview(webviewView.webview);
        webviewView.webview.html = html;

        webviewView.webview.onDidReceiveMessage(async (data) => {
            switch (data.command) {
                case "saveApiKey":
                    this.#saveApiKey(data.apiKey, data.provider);
                    break;
                case "getApiKey":
                    this.#sendApiKey();
                    break;
                case "deleteApiKey":
                    this.#deleteApiKey(data.provider);
                    break;
                case "sendMessage":
                    this.#handleChatMessage(data.message, data.provider);
                    break;
                case "getHistory":
                    this.#sendConversationHistory(data.provider);
                    break;
                case "loadConversation":
                    this.#loadConversation(
                        data.conversationIndex,
                        data.provider
                    );
                    break;
                case "newChat":
                    this.#resetSession();
                    break;
                case "deleteConversation":
                    this.#deleteConversation(
                        data.conversationIndex,
                        data.provider
                    );
                    break;
                case "alert":
                    vscode.window.showErrorMessage(data.text);
                    break;
                case "showDiff":
                    if (data.filePath && data.oldContent !== undefined && data.newContent !== undefined) {
                        this.#showFileDiff(data.filePath, data.oldContent, data.newContent);
                    }
                    break;
                case "undoFileChange":
                    if (data.filePath && data.oldContent !== undefined) {
                        this.#undoFileChange(data.filePath, data.oldContent);
                    }
                    break;
                case "openFile":
                    if (data.filePath) {
                        this.#openFile(data.filePath);
                    }
                    break;
            }
        });
    }

    async #saveApiKey(apiKey, provider) {
        try {
            await this.#context.secrets.store(
                `req_${provider}_key`,
                apiKey
            );
            const isDeleted = apiKey === "";
            this.#view?.webview.postMessage({
                command: "apiKeySaved",
                success: true,
                isDeleted: isDeleted,
                provider: provider,
            });
            if (isDeleted) {
                vscode.window.showInformationMessage(
                    `reQ: ${provider} API Key deleted successfully!`
                );
            } else {
                vscode.window.showInformationMessage(
                    `reQ: ${provider} API Key saved.`
                );
            }
        } catch {
            vscode.window.showErrorMessage("Error saving API key.");
        }
    }

    async #deleteApiKey(provider) {
        try {
            await this.#context.secrets.delete(`req_${provider}_key`);
            this.#view?.webview.postMessage({
                command: "apiKeyDeleted",
                success: true,
                provider: provider,
            });
            vscode.window.showInformationMessage(
                `reQ: ${provider} API Key deleted.`
            );
        } catch {
            vscode.window.showErrorMessage("Error deleting API key.");
        }
    }

    async #sendApiKey() {
        const geminiKey = await this.#context.secrets.get(
            "req_gemini_key"
        );
        const openaiKey = await this.#context.secrets.get(
            "req_openai_key"
        );
        this.#view?.webview.postMessage({
            command: "apiKeyResponse",
            geminiKey: geminiKey,
            openaiKey: openaiKey,
        });
    }

    async #handleChatMessage(message, provider) {
        const apiKey = await this.#context.secrets.get(
            `req_${provider}_key`
        );

        if (!apiKey) {
            this.#view?.webview.postMessage({
                command: "messageReceived",
                message: "Please set your API Key in settings first.",
                sender: "system",
            });
            return;
        }

        try {
            // Only send current session messages to AI (not previous sessions)
            const history = this.#currentSessionMessages || [];

            // Get workspace path
            const workspacePath =
                vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || null;

            let result;
            if (provider === "gemini") {
                result = await aiEngine(message, history, apiKey, workspacePath);
            } else if (provider === "openai") {
                result = { text: "OpenAI integration coming soon...", history: [] };
            } else {
                result = { text: "Unknown provider", history: [] };
            }

            const response = result.text || result;
            const updatedHistory = result.history || [];

            console.log('=== FILE CHANGES DEBUG ===');
            console.log('Updated history length:', updatedHistory.length);
            console.log('History sample:', JSON.stringify(updatedHistory.slice(-3), null, 2));

            // Save to history
            await this.#addToHistory(provider, message, response);

            // Extract file changes from updated history
            const fileChanges = {};
            if (updatedHistory && updatedHistory.length > 0) {
                console.log('Checking history for file changes, total messages:', updatedHistory.length);
                for (const msg of updatedHistory) {
                    if (msg.role === 'user' && msg.parts) {
                        for (const part of msg.parts) {
                            if (part.functionResponse) {
                                console.log('Found function response:', part.functionResponse.name);
                                if (part.functionResponse.name === 'writeFile') {
                                    const resp = part.functionResponse.response;
                                    console.log('writeFile response:', resp);
                                    if (resp && resp.success) {
                                        fileChanges[resp.fileName] = {
                                            path: resp.path,
                                            oldContent: resp.oldContent || '',
                                            newContent: resp.newContent
                                        };
                                        console.log('Added file change:', resp.fileName);
                                    } else {
                                        console.log('writeFile response not successful');
                                    }
                                }
                            }
                        }
                    }
                }
            }
            console.log('Total file changes:', Object.keys(fileChanges).length);
            console.log('File changes:', fileChanges);
            console.log('=== END DEBUG ===');

            // Update current session with the full history from AI
            if (updatedHistory && updatedHistory.length > 0) {
                this.#currentSessionMessages = updatedHistory;
            }

            this.#view?.webview.postMessage({
                command: "messageReceived",
                message: response,
                sender: "assistant",
                fileChanges: Object.keys(fileChanges).length > 0 ? fileChanges : null
            });
        } catch (error) {
            console.error("Chat message error:", {
                message: error.message,
                stack: error.stack,
                provider: provider,
            });

            let errorMessage = error.message;
            if (error.message.includes("fetch failed")) {
                errorMessage =
                    "Network error: Failed to connect to Gemini API. Please check your internet connection.";
            } else if (error.message.includes("API key")) {
                errorMessage =
                    "API Key error: Please verify your API key is valid.";
            }

            this.#view?.webview.postMessage({
                command: "messageReceived",
                message: `Error: ${errorMessage}`,
                sender: "system",
            });
        }
    }

    async #getConversationHistory(provider) {
        try {
            const historyJson = await this.#context.globalState.get(
                `req_${provider}_history`
            );
            return historyJson ? JSON.parse(historyJson) : [];
        } catch {
            return [];
        }
    }

    async #addToHistory(provider, userMessage, assistantMessage) {
        try {
            const conversationsJson = await this.#context.globalState.get(
                `req_${provider}_conversations`
            );
            const conversations = conversationsJson
                ? JSON.parse(conversationsJson)
                : [];

            // If this is a new session (no active session flag), create a new conversation
            if (!this.#hasActiveSession) {
                this.#hasActiveSession = true;
                conversations.push({
                    messages: [
                        {
                            role: "user",
                            content: userMessage,
                        },
                        {
                            role: "model",
                            content: assistantMessage,
                        },
                    ],
                    timestamp: new Date().toISOString(),
                });
            } else {
                // Add to existing conversation
                const lastConversation =
                    conversations[conversations.length - 1];
                if (lastConversation) {
                    lastConversation.messages.push({
                        role: "user",
                        content: userMessage,
                    });
                    lastConversation.messages.push({
                        role: "model",
                        content: assistantMessage,
                    });
                    lastConversation.timestamp = new Date().toISOString();
                }
            }

            // Keep only last 20 conversations
            const trimmedConversations = conversations.slice(-20);
            await this.#context.globalState.update(
                `req_${provider}_conversations`,
                JSON.stringify(trimmedConversations)
            );
        } catch (error) {
            console.error("Error saving to history:", error);
        }
    }

    async #sendConversationHistory(provider) {
        try {
            const conversationsJson = await this.#context.globalState.get(
                `req_${provider}_conversations`
            );
            const allConversations = conversationsJson
                ? JSON.parse(conversationsJson)
                : [];

            // Reverse for display (most recent first)
            const reversedConversations = allConversations.slice().reverse();

            // Format conversations for display with correct indices
            const conversations = reversedConversations.map(
                (conv, displayIndex) => {
                    const firstUserMessage = conv.messages.find(
                        (m) => m.role === "user"
                    );
                    // Handle both old (content) and new (parts) formats
                    const messageText =
                        firstUserMessage?.content ||
                        (firstUserMessage?.parts &&
                            firstUserMessage.parts[0]?.text) ||
                        "";
                    const preview =
                        messageText.substring(0, 40) +
                        (messageText.length > 40 ? "..." : "");
                    return {
                        index: displayIndex,
                        preview: preview,
                        timestamp: conv.timestamp,
                        messages: conv.messages,
                        originalIndex:
                            allConversations.length - 1 - displayIndex,
                    };
                }
            );

            this.#view?.webview.postMessage({
                command: "historyResponse",
                conversations: conversations,
                provider: provider,
            });
        } catch (error) {
            console.error("Error sending conversation history:", error);
            this.#view?.webview.postMessage({
                command: "historyResponse",
                conversations: [],
                provider: provider,
            });
        }
    }

    async #loadConversation(index, provider) {
        try {
            const conversationsJson = await this.#context.globalState.get(
                `req_${provider}_conversations`
            );
            const conversations = conversationsJson
                ? JSON.parse(conversationsJson)
                : [];
            const originalIndex = conversations.length - 1 - index; // Convert display index to original array index

            // Load the conversation
            if (conversations[originalIndex]) {
                const conversation = conversations[originalIndex];

                // Normalize messages format (convert old content format to new parts format if needed)
                const normalizedMessages = conversation.messages.map((msg) => {
                    if (msg.parts) {
                        return msg;
                    } else if (msg.content) {
                        return {
                            role: msg.role,
                            parts: [{ text: msg.content }],
                        };
                    }
                    return msg;
                });

                // Set session messages to loaded conversation
                this.#currentSessionMessages = normalizedMessages;
                this.#hasActiveSession = true;

                this.#view?.webview.postMessage({
                    command: "conversationLoaded",
                    messages: normalizedMessages,
                });
            }
        } catch (error) {
            console.error("Error loading conversation:", error);
        }
    }

    async #deleteConversation(index, provider) {
        try {
            const conversationsJson = await this.#context.globalState.get(
                `req_${provider}_conversations`
            );
            const conversations = conversationsJson
                ? JSON.parse(conversationsJson)
                : [];
            const originalIndex = conversations.length - 1 - index; // Convert display index to original array index

            // Remove the conversation
            if (conversations[originalIndex] !== undefined) {
                conversations.splice(originalIndex, 1);

                // Update globalState
                await this.#context.globalState.update(
                    `req_${provider}_conversations`,
                    JSON.stringify(conversations)
                );

                // Clear the current chat session
                this.#currentSessionMessages = [];
                this.#view?.webview.postMessage({
                    command: "clearChat",
                });

                // Send updated history to webview
                this.#sendConversationHistory(provider);
                vscode.window.showInformationMessage(
                    "Conversation deleted successfully."
                );
            }
        } catch (error) {
            console.error("Error deleting conversation:", error);
            vscode.window.showErrorMessage("Error deleting conversation.");
        }
    }

    #resetSession() {
        this.#currentSessionMessages = [];
        this.#hasActiveSession = false;
    }

    async #showFileDiff(filePath, oldContent, newContent) {
        try {
            const fileName = require('path').basename(filePath);
            const uri = vscode.Uri.file(filePath);
            
            // Create a temporary file for old content
            const os = require('os');
            const fs = require('fs');
            const path = require('path');
            const tempDir = os.tmpdir();
            const tempFile = path.join(tempDir, `${fileName}.old`);
            fs.writeFileSync(tempFile, oldContent || '', 'utf-8');
            
            const oldUri = vscode.Uri.file(tempFile);
            const newUri = uri;
            
            // Open diff editor
            await vscode.commands.executeCommand(
                'vscode.diff',
                oldUri,
                newUri,
                `${fileName} (Before ↔ After)`
            );
        } catch (error) {
            console.error('Error showing diff:', error);
            vscode.window.showErrorMessage(`Failed to show diff: ${error.message}`);
        }
    }

    async #undoFileChange(filePath, oldContent) {
        try {
            console.log('Undo file change:', { filePath, oldContentLength: oldContent?.length });
            const fs = require('fs');
            const path = require('path');
            
            // Check if file exists
            if (!fs.existsSync(filePath)) {
                throw new Error(`File not found: ${filePath}`);
            }
            
            // Write old content back
            fs.writeFileSync(filePath, oldContent, 'utf-8');
            
            const fileName = path.basename(filePath);
            vscode.window.showInformationMessage(`✓ Reverted changes to ${fileName}`);
            console.log('Successfully reverted file:', filePath);
        } catch (error) {
            console.error('Error undoing file change:', error);
            vscode.window.showErrorMessage(`Failed to undo changes: ${error.message}`);
        }
    }

    async #openFile(filePath) {
        try {
            const uri = vscode.Uri.file(filePath);
            await vscode.window.showTextDocument(uri);
        } catch (error) {
            console.error('Error opening file:', error);
            vscode.window.showErrorMessage(`Failed to open file: ${error.message}`);
        }
    }

    #getHtmlForWebview(_webview) {
        const nonce = getNonce();

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' https:; script-src 'nonce-${nonce}' https://cdn.tailwindcss.com https://cdn.jsdelivr.net; font-src https: data:;">
    <title>reQ</title>
    <script src="https://cdn.tailwindcss.com"></script>
    <script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/highlight.js@11.8.0/lib/highlight.min.js"></script>
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.8.0/styles/atom-one-dark.min.css">
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css">
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        
        body {
            background-color: var(--vscode-editor-background);
            color: var(--vscode-editor-foreground);
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, sans-serif;
            font-size: 13px;
            line-height: 1.4;
            height: 100vh;
            overflow: hidden;
        }
        
        /* Input styling */
        input, select, textarea {
            background-color: var(--vscode-input-background);
            color: var(--vscode-input-foreground);
            border: 1px solid var(--vscode-input-border);
            border-radius: 4px;
            font-family: inherit;
            font-size: 13px;
            padding: 6px 8px;
            outline: none;
            transition: border-color 0.15s ease;
        }
        
        input:focus, select:focus, textarea:focus {
            border-color: var(--vscode-focusBorder);
        }

        textarea {
            line-height: 1.4;
            resize: none;
            min-height: 36px;
            max-height: 120px;
            overflow-y: auto;
            padding: 8px 12px;
        }
        
        button {
            background-color: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border: none;
            border-radius: 4px;
            cursor: pointer;
            font-family: inherit;
            font-size: 13px;
            padding: 6px 12px;
            transition: background-color 0.15s ease;
        }
        
        button:hover:not(:disabled) {
            background-color: var(--vscode-button-hoverBackground);
        }
        
        button:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }
        
        .btn-icon {
            width: 36px;
            height: 36px;
            padding: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            border-radius: 4px;
        }
        
        /* Message container - FIXED LAYOUT */
        .messages-container {
            position: absolute;
            top: 57px;
            bottom: 70px;
            left: 0;
            right: 0;
            overflow-y: auto;
            overflow-x: hidden;
            padding: 16px;
            display: flex;
            flex-direction: column;
            gap: 16px;
        }
        
        .message-wrapper {
            display: flex;
            align-items: center;
            gap: 12px;
            width: 100%;
            animation: fadeIn 0.2s ease;
        }
        
        .message-wrapper.user {
            justify-content: flex-end;
        }
        
        /* Message avatar */
        .message-avatar {
            width: 32px;
            height: 32px;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            font-size: 16px;
            margin-top: 4px;
        }
        
        .message-avatar.user {
            background: linear-gradient(135deg, #4f6da5 0%, #6b8dd6 100%);
            color: white;
        }
        
        .message-avatar.assistant {
            background: linear-gradient(135deg, #ff6b6b 0%, #ee5a6f 100%);
            color: white;
        }
        
        /* Message bubbles */
        .message-bubble {
            max-width: 85%;
            padding: 12px 16px;
            border-radius: 8px;
            position: relative;
            line-height: 1.5;
            word-wrap: break-word;
            overflow-wrap: break-word;
        }
        
        .message-bubble.user {
            background: transparent;
            color: var(--vscode-editor-foreground);
            border: none;
            border-bottom-right-radius: 2px;
        }
        
        .message-bubble.assistant {
            background: transparent;
            color: var(--vscode-editor-foreground);
            border: none;
            border-bottom-left-radius: 2px;
        }
        
        .message-bubble.system {
            background-color: transparent;
            color: var(--vscode-descriptionForeground);
            font-style: italic;
            border: none;
            padding: 8px 0;
            text-align: center;
            width: 100%;
        }
        
        /* Code block styling */
        .message-bubble.assistant pre {
            background-color: var(--vscode-editor-background);
            border: 1px solid var(--vscode-panel-border);
            border-radius: 4px;
            padding: 12px;
            margin: 8px 0;
            overflow-x: auto;
        }
        
        .message-bubble.assistant code {
            font-family: 'Menlo', 'Monaco', 'Courier New', monospace;
            font-size: 12px;
        }
        
        .message-bubble.assistant pre code {
            background-color: transparent;
            padding: 0;
        }
        
        /* File changes section */
        .file-changes {
            margin-top: 12px;
            padding: 12px;
            background: var(--vscode-editor-background);
            border: 1px solid var(--vscode-panel-border);
            border-radius: 6px;
        }
        
        .file-changes-title {
            font-size: 11px;
            font-weight: 600;
            color: var(--vscode-descriptionForeground);
            margin-bottom: 8px;
            text-transform: uppercase;
            letter-spacing: 0.5px;
        }
        
        .file-change-item {
            display: flex;
            flex-direction: column;
            gap: 8px;
            padding: 8px;
            background: var(--vscode-input-background);
            border-radius: 4px;
            margin-bottom: 6px;
        }
        
        .file-change-item:last-child {
            margin-bottom: 0;
        }
        
        .file-change-name {
            font-size: 12px;
            font-family: 'Menlo', 'Monaco', 'Courier New', monospace;
            color: var(--vscode-textLink-foreground);
            font-weight: 500;
        }
        
        .file-change-actions {
            display: flex;
            gap: 6px;
            flex-wrap: wrap;
        }
        
        .file-change-btn {
            padding: 6px 12px;
            font-size: 11px;
            background: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
            border: none;
            border-radius: 3px;
            cursor: pointer;
            transition: background 0.15s ease;
            white-space: nowrap;
        }
        
        .file-change-btn:hover {
            background: var(--vscode-button-secondaryHoverBackground);
        }
        
        .file-change-btn.undo {
            background: var(--vscode-inputValidation-warningBackground);
            color: var(--vscode-inputValidation-warningForeground);
        }
        
        /* Chat tabs */
        .chat-tabs {
            display: flex;
            align-items: center;
            gap: 4px;
            overflow-x: auto;
            flex: 1;
            padding: 0 8px;
        }
        
        .chat-tab {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 6px 12px;
            background: var(--vscode-input-background);
            border: 1px solid transparent;
            border-radius: 4px;
            cursor: pointer;
            font-size: 12px;
            white-space: nowrap;
            transition: all 0.15s ease;
        }
        
        .chat-tab:hover {
            background: var(--vscode-list-hoverBackground);
        }
        
        .chat-tab.active {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border-color: var(--vscode-focusBorder);
        }
        
        .chat-tab-close {
            opacity: 0.6;
            cursor: pointer;
            padding: 2px;
        }
        
        .chat-tab-close:hover {
            opacity: 1;
        }
        
        .message-timestamp {
            font-size: 11px;
            color: var(--vscode-descriptionForeground);
            margin-top: 4px;
            text-align: right;
        }
        
        .message-bubble.user .message-timestamp {
            color: rgba(255, 255, 255, 0.8);
        }
        
        /* Chat input area - FIXED AT BOTTOM */
        .input-container {
            position: fixed;
            bottom: 0;
            left: 0;
            right: 0;
            background: var(--vscode-editor-background);
            border-top: 1px solid var(--vscode-panel-border);
            padding: 12px 16px;
            z-index: 10;
        }
        
        .input-wrapper {
            display: flex;
            align-items: center;
            gap: 8px;
            background: var(--vscode-input-background);
            border: 1px solid var(--vscode-input-border);
            border-radius: 6px;
            padding: 8px;
            min-height: 44px;
        }
        
        .input-wrapper:focus-within {
            border-color: var(--vscode-focusBorder);
        }
        
        #messageInput {
            flex: 1;
            border: none;
            background: transparent;
            padding: 4px 0;
            min-height: 20px;
            max-height: 80px;
            resize: none;
            line-height: 1.4;
        }
        
        #sendBtn {
            background: linear-gradient(135deg, var(--vscode-button-background) 0%, var(--vscode-button-hoverBackground) 100%);
            border-radius: 4px;
            width: 36px;
            height: 36px;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        
        /* Welcome screen */
        .welcome-screen {
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            height: 100%;
            padding: 32px 24px;
            background: linear-gradient(135deg, var(--vscode-editor-background) 0%, rgba(79, 109, 165, 0.05) 100%);
        }
        
        .welcome-icon {
            width: 80px;
            height: 80px;
            background: linear-gradient(135deg, #4f6da5 0%, #6b8dd6 100%);
            border-radius: 20px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 40px;
            color: white;
            margin-bottom: 24px;
            box-shadow: 0 8px 24px rgba(79, 109, 165, 0.3);
            animation: float 3s ease-in-out infinite;
        }
        
        @keyframes float {
            0%, 100% { transform: translateY(0px); }
            50% { transform: translateY(-10px); }
        }
        
        .welcome-title {
            font-size: 32px;
            font-weight: 700;
            margin-bottom: 12px;
            color: var(--vscode-editor-foreground);
            letter-spacing: -0.5px;
        }
        
        .welcome-subtitle {
            color: var(--vscode-descriptionForeground);
            font-size: 14px;
            margin-bottom: 32px;
            text-align: center;
            max-width: 360px;
            line-height: 1.6;
        }
        
        .feature-grid {
            display: grid;
            grid-template-columns: 1fr;
            gap: 12px;
            width: 100%;
            max-width: 400px;
            margin-bottom: 32px;
        }
        
        .feature-card {
            padding: 16px;
            border-radius: 12px;
            background: var(--vscode-input-background);
            border: 1px solid var(--vscode-panel-border);
            display: flex;
            align-items: flex-start;
            gap: 12px;
            transition: all 0.2s ease;
        }
        
        .feature-card:hover {
            border-color: var(--vscode-focusBorder);
            transform: translateY(-2px);
        }
        
        .feature-icon {
            width: 36px;
            height: 36px;
            border-radius: 8px;
            background: linear-gradient(135deg, var(--vscode-button-background) 0%, #4a6fa5 100%);
            display: flex;
            align-items: center;
            justify-content: center;
            color: white;
            font-size: 16px;
            flex-shrink: 0;
        }
        
        .feature-content {
            flex: 1;
        }
        
        .feature-title {
            font-weight: 600;
            font-size: 13px;
            margin-bottom: 4px;
            color: var(--vscode-editor-foreground);
        }
        
        .feature-desc {
            font-size: 11px;
            color: var(--vscode-descriptionForeground);
            line-height: 1.4;
        }
        
        .cta-button {
            width: 100%;
            max-width: 400px;
            padding: 14px 24px;
            font-size: 14px;
            font-weight: 600;
            border-radius: 8px;
            background: linear-gradient(135deg, var(--vscode-button-background) 0%, #4a6fa5 100%);
            color: white;
            border: none;
            cursor: pointer;
            transition: all 0.2s ease;
            box-shadow: 0 4px 12px rgba(79, 109, 165, 0.3);
        }
        
        .cta-button:hover {
            transform: translateY(-2px);
            box-shadow: 0 6px 16px rgba(79, 109, 165, 0.4);
        }
        
        .welcome-footer {
            margin-top: 24px;
            font-size: 11px;
            color: var(--vscode-descriptionForeground);
            opacity: 0.6;
        }
        
        /* Setup screen */
        .setup-screen {
            display: flex;
            flex-direction: column;
            height: 100%;
            padding: 32px 24px;
            background: linear-gradient(135deg, var(--vscode-editor-background) 0%, rgba(79, 109, 165, 0.05) 100%);
        }
        
        .setup-content {
            flex: 1;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
        }
        
        .setup-header {
            text-align: center;
            margin-bottom: 32px;
        }
        
        .setup-icon {
            width: 64px;
            height: 64px;
            background: linear-gradient(135deg, #4f6da5 0%, #6b8dd6 100%);
            border-radius: 16px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 32px;
            color: white;
            margin: 0 auto 20px;
            box-shadow: 0 6px 20px rgba(79, 109, 165, 0.3);
        }
        
        .setup-title {
            font-size: 24px;
            font-weight: 700;
            margin-bottom: 8px;
            color: var(--vscode-editor-foreground);
            letter-spacing: -0.5px;
        }
        
        .setup-subtitle {
            color: var(--vscode-descriptionForeground);
            font-size: 13px;
            line-height: 1.5;
        }
        
        .setup-form {
            width: 100%;
            max-width: 420px;
        }
        
        .form-group {
            margin-bottom: 24px;
            width: 100%;
        }
        
        .form-label {
            display: block;
            margin-bottom: 8px;
            color: var(--vscode-editor-foreground);
            font-size: 13px;
            font-weight: 600;
        }
        
        .input-with-icon {
            position: relative;
            display: flex;
            align-items: center;
            gap: 12px;
        }
        
        .input-icon {
            width: 40px;
            height: 40px;
            border-radius: 8px;
            background: linear-gradient(135deg, var(--vscode-button-background) 0%, #4a6fa5 100%);
            display: flex;
            align-items: center;
            justify-content: center;
            color: white;
            font-size: 18px;
            flex-shrink: 0;
        }
        
        .form-input {
            flex: 1;
            padding: 12px 16px;
            border-radius: 8px;
            background: var(--vscode-input-background);
            border: 2px solid var(--vscode-input-border);
            color: var(--vscode-input-foreground);
            font-size: 13px;
            transition: all 0.2s ease;
        }
        
        .form-input:focus {
            border-color: var(--vscode-focusBorder);
            outline: none;
        }
        
        .form-select {
            flex: 1;
            padding: 12px 16px;
            border-radius: 8px;
            background: var(--vscode-input-background);
            border: 2px solid var(--vscode-input-border);
            color: var(--vscode-input-foreground);
            font-size: 13px;
            cursor: pointer;
            transition: all 0.2s ease;
        }
        
        .form-select:focus {
            border-color: var(--vscode-focusBorder);
            outline: none;
        }
        
        .password-input-wrapper {
            position: relative;
            flex: 1;
        }
        
        .password-toggle {
            position: absolute;
            right: 12px;
            top: 50%;
            transform: translateY(-50%);
            background: transparent;
            border: none;
            color: var(--vscode-descriptionForeground);
            cursor: pointer;
            padding: 4px;
            opacity: 0.6;
            transition: opacity 0.2s ease;
        }
        
        .password-toggle:hover {
            opacity: 1;
        }
        
        .form-hint {
            margin-top: 8px;
            font-size: 11px;
            color: var(--vscode-descriptionForeground);
            display: flex;
            align-items: center;
            gap: 6px;
        }
        
        .form-actions {
            display: flex;
            gap: 12px;
            margin-top: 32px;
        }
        
        .btn-primary {
            flex: 1;
            padding: 14px 24px;
            font-size: 14px;
            font-weight: 600;
            border-radius: 8px;
            background: linear-gradient(135deg, var(--vscode-button-background) 0%, #4a6fa5 100%);
            color: white;
            border: none;
            cursor: pointer;
            transition: all 0.2s ease;
            box-shadow: 0 4px 12px rgba(79, 109, 165, 0.3);
        }
        
        .btn-primary:hover:not(:disabled) {
            transform: translateY(-2px);
            box-shadow: 0 6px 16px rgba(79, 109, 165, 0.4);
        }
        
        .btn-primary:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }
        
        .btn-secondary {
            flex: 1;
            padding: 14px 24px;
            font-size: 14px;
            font-weight: 600;
            border-radius: 8px;
            background: var(--vscode-input-background);
            color: var(--vscode-input-foreground);
            border: 2px solid var(--vscode-input-border);
            cursor: pointer;
            transition: all 0.2s ease;
        }
        
        .btn-secondary:hover {
            border-color: var(--vscode-focusBorder);
            transform: translateY(-2px);
        }
        
        .setup-loading {
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 16px;
            margin-top: 32px;
        }
        
        .setup-loading-text {
            font-size: 13px;
            color: var(--vscode-descriptionForeground);
        }
        
        /* Loading animation */
        .spinner {
            width: 20px;
            height: 20px;
            border: 2px solid var(--vscode-input-border);
            border-top-color: var(--vscode-focusBorder);
            border-radius: 50%;
            animation: spin 1s linear infinite;
        }
        
        /* Menu sidebar */
        .menu-sidebar {
            background: var(--vscode-sideBar-background);
            border-right: 1px solid var(--vscode-panel-border);
        }
        
        .sidebar-header {
            padding: 16px;
            border-bottom: 1px solid var(--vscode-panel-border);
        }
        
        .sidebar-title {
            font-size: 14px;
            font-weight: 600;
            color: var(--vscode-editor-foreground);
            margin-bottom: 12px;
        }
        
        .new-chat-btn-sidebar {
            width: 100%;
            padding: 10px 16px;
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border: none;
            border-radius: 6px;
            font-size: 13px;
            font-weight: 500;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 8px;
            transition: all 0.2s ease;
        }
        
        .new-chat-btn-sidebar:hover {
            background: var(--vscode-button-hoverBackground);
            transform: translateY(-1px);
        }
        
        .history-section {
            padding: 12px 0;
        }
        
        .history-section-title {
            font-size: 11px;
            font-weight: 600;
            color: var(--vscode-descriptionForeground);
            text-transform: uppercase;
            letter-spacing: 0.5px;
            padding: 8px 16px;
            margin-bottom: 4px;
        }
        
        .history-item {
            padding: 12px 16px;
            margin: 2px 8px;
            border-radius: 6px;
            cursor: pointer;
            transition: all 0.2s ease;
            position: relative;
            background: transparent;
        }
        
        .history-item:hover {
            background: var(--vscode-list-hoverBackground);
        }
        
        .history-item:hover .history-delete-btn {
            opacity: 1;
        }
        
        .history-item.active {
            background: var(--vscode-list-activeSelectionBackground);
            color: var(--vscode-list-activeSelectionForeground);
        }
        
        .history-preview {
            font-size: 13px;
            line-height: 1.4;
            margin-bottom: 6px;
            display: -webkit-box;
            -webkit-line-clamp: 2;
            -webkit-box-orient: vertical;
            overflow: hidden;
            font-weight: 500;
        }
        
        .history-time {
            font-size: 11px;
            color: var(--vscode-descriptionForeground);
            display: flex;
            align-items: center;
            gap: 4px;
        }
        
        .history-delete-btn {
            position: absolute;
            right: 12px;
            top: 12px;
            opacity: 0;
            transition: all 0.2s ease;
            background: transparent;
            color: var(--vscode-descriptionForeground);
            border: none;
            border-radius: 4px;
            padding: 6px;
            cursor: pointer;
            font-size: 14px;
            width: 28px;
            height: 28px;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        
        .history-delete-btn:hover {
            background: var(--vscode-inputValidation-errorBackground);
            color: var(--vscode-inputValidation-errorForeground);
        }
        
        .sidebar-footer {
            padding: 12px 16px;
            border-top: 1px solid var(--vscode-panel-border);
        }
        
        .settings-btn {
            width: 100%;
            padding: 10px 16px;
            background: transparent;
            color: var(--vscode-descriptionForeground);
            border: 1px solid var(--vscode-panel-border);
            border-radius: 6px;
            font-size: 13px;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 8px;
            transition: all 0.2s ease;
        }
        
        .settings-btn:hover {
            background: var(--vscode-list-hoverBackground);
            border-color: var(--vscode-focusBorder);
        }
        
        /* Animations */
        @keyframes fadeIn {
            from {
                opacity: 0;
                transform: translateY(4px);
            }
            to {
                opacity: 1;
                transform: translateY(0);
            }
        }
        
        @keyframes spin {
            to {
                transform: rotate(360deg);
            }
        }
        
        /* Scrollbar styling */
        ::-webkit-scrollbar {
            width: 8px;
            height: 8px;
        }
        
        ::-webkit-scrollbar-track {
            background: transparent;
        }
        
        ::-webkit-scrollbar-thumb {
            background: var(--vscode-scrollbarSlider-background);
            border-radius: 4px;
        }
        
        ::-webkit-scrollbar-thumb:hover {
            background: var(--vscode-scrollbarSlider-hoverBackground);
        }
        
        /* Thinking animation */
        .thinking-dots {
            display: inline-flex;
            align-items: center;
            gap: 4px;
        }
        
        .thinking-dot {
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background-color: currentColor;
            opacity: 0.4;
            animation: bounce 1.4s infinite ease-in-out both;
        }
        
        .thinking-dot:nth-child(1) { animation-delay: -0.32s; }
        .thinking-dot:nth-child(2) { animation-delay: -0.16s; }
        
        @keyframes bounce {
            0%, 80%, 100% { 
                transform: scale(0);
                opacity: 0.4;
            } 
            40% { 
                transform: scale(1);
                opacity: 1;
            }
        }
        
        /* Word-by-word streaming animation */
        .word-stream {
            display: inline;
        }
        
        .streaming-cursor {
            display: inline-block;
            width: 2px;
            height: 1em;
            background-color: var(--vscode-editor-foreground);
            margin-left: 2px;
            animation: blink 1s infinite;
            vertical-align: middle;
        }
        
        @keyframes blink {
            0%, 100% { opacity: 1; }
            50% { opacity: 0; }
        }
        
        /* Utility classes */
        .hidden {
            display: none !important;
        }
        
        .flex {
            display: flex;
        }
        
        .flex-col {
            flex-direction: column;
        }
        
        .flex-1 {
            flex: 1;
        }
        
        .items-center {
            align-items: center;
        }
        
        .justify-center {
            justify-content: center;
        }
        
        .justify-between {
            justify-content: space-between;
        }
        
        .w-full {
            width: 100%;
        }
        
        .h-full {
            height: 100%;
        }
        
        .overflow-hidden {
            overflow: hidden;
        }
        
        .overflow-y-auto {
            overflow-y: auto;
        }
        
        .p-4 {
            padding: 16px;
        }
        
        .p-6 {
            padding: 24px;
        }
        
        .px-4 {
            padding-left: 16px;
            padding-right: 16px;
        }
        
        .py-2 {
            padding-top: 8px;
            padding-bottom: 8px;
        }
        
        .py-3 {
            padding-top: 12px;
            padding-bottom: 12px;
        }
        
        .mb-2 {
            margin-bottom: 8px;
        }
        
        .mb-3 {
            margin-bottom: 12px;
        }
        
        .mb-4 {
            margin-bottom: 16px;
        }
        
        .mb-6 {
            margin-bottom: 24px;
        }
        
        .gap-2 {
            gap: 8px;
        }
        
        .gap-3 {
            gap: 12px;
        }
        
        .gap-4 {
            gap: 16px;
        }
        
        .rounded {
            border-radius: 4px;
        }
        
        .rounded-lg {
            border-radius: 8px;
        }
        
        .border {
            border: 1px solid var(--vscode-panel-border);
        }
        
        .border-t {
            border-top: 1px solid var(--vscode-panel-border);
        }
        
        .border-b {
            border-bottom: 1px solid var(--vscode-panel-border);
        }
        
        .text-center {
            text-align: center;
        }
        
        .text-sm {
            font-size: 12px;
        }
        
        .text-xs {
            font-size: 11px;
        }
        
        .font-medium {
            font-weight: 500;
        }
        
        .font-semibold {
            font-weight: 600;
        }
        
        .opacity-50 {
            opacity: 0.5;
        }
        
        .opacity-70 {
            opacity: 0.7;
        }
        
        .relative {
            position: relative;
        }
        
        .absolute {
            position: absolute;
        }
        
        .fixed {
            position: fixed;
        }
        
        .inset-0 {
            top: 0;
            right: 0;
            bottom: 0;
            left: 0;
        }
        
        .inset-y-0 {
            top: 0;
            bottom: 0;
        }
        
        .z-40 {
            z-index: 40;
        }
        
        .z-50 {
            z-index: 50;
        }
        
        .transform {
            transform: translate(var(--tw-translate-x), var(--tw-translate-y));
        }
        
        .-translate-y-1\\/2 {
            --tw-translate-y: -50%;
        }
        
        .bg-black\\/30 {
            background-color: rgba(0, 0, 0, 0.3);
        }
        
        .bg-transparent {
            background-color: transparent;
        }
    </style>
</head>
<body class="h-full overflow-hidden bg-[var(--vscode-editor-background)]">
    <!-- Loading Screen -->
    <div id="loadingScreen" class="hidden flex flex-col items-center justify-center h-full">
        <div class="spinner mb-4"></div>
        <div class="text-sm opacity-70">Initializing reQ...</div>
    </div>

    <!-- Welcome Screen -->
    <div id="welcomeScreen" class="hidden h-full">
        <div class="welcome-screen">
            <div class="welcome-icon">
                <i class="fas fa-code"></i>
            </div>
            <h1 class="welcome-title">Welcome to reQ</h1>
            <p class="welcome-subtitle">Your personal AI code assistant. Build faster, debug smarter, and code with confidence.</p>
            
            <div class="feature-grid">
                <div class="feature-card">
                    <div class="feature-icon">
                        <i class="fas fa-bolt"></i>
                    </div>
                    <div class="feature-content">
                        <div class="feature-title">Lightning Fast</div>
                        <div class="feature-desc">Instant AI responses with real-time streaming</div>
                    </div>
                </div>
                
                <div class="feature-card">
                    <div class="feature-icon">
                        <i class="fas fa-shield-alt"></i>
                    </div>
                    <div class="feature-content">
                        <div class="feature-title">Privacy First</div>
                        <div class="feature-desc">Your API keys stay secure in VS Code storage</div>
                    </div>
                </div>
                
                <div class="feature-card">
                    <div class="feature-icon">
                        <i class="fas fa-magic"></i>
                    </div>
                    <div class="feature-content">
                        <div class="feature-title">Smart Code Generation</div>
                        <div class="feature-desc">Create complete projects with one command</div>
                    </div>
                </div>
            </div>
            
            <button id="getStartedBtn" class="cta-button">
                <i class="fas fa-rocket" style="margin-right: 8px;"></i>
                Get Started
            </button>
            
            <div class="welcome-footer">
                No account required • Bring your own API key
            </div>
        </div>
    </div>

    <!-- Setup Screen -->
    <div id="setupScreen" class="hidden h-full">
        <div class="setup-screen">
            <div class="setup-content">
                <div class="setup-header">
                    <div class="setup-icon">
                        <i class="fas fa-key"></i>
                    </div>
                    <h2 class="setup-title">Configure API Key</h2>
                    <p class="setup-subtitle">Connect your AI provider to start coding with reQ</p>
                </div>
                
                <div class="setup-form">
                    <div class="form-group">
                        <label class="form-label">Select AI Provider</label>
                        <div class="input-with-icon">
                            <div class="input-icon">
                                <i class="fas fa-brain"></i>
                            </div>
                            <select id="providerSelect" class="form-select">
                                <option value="gemini">Google Gemini</option>
                                <option value="openai" disabled>OpenAI (Coming Soon)</option>
                            </select>
                        </div>
                    </div>
                    
                    <div class="form-group">
                        <label class="form-label">Enter Your API Key</label>
                        <div class="input-with-icon">
                            <div class="input-icon">
                                <i class="fas fa-lock"></i>
                            </div>
                            <div class="password-input-wrapper">
                                <input id="apiKeyInput" type="password" class="form-input" placeholder="Paste your API key here" style="padding-right: 40px;" />
                                <button id="togglePasswordBtn" class="password-toggle">
                                    <i class="fas fa-eye"></i>
                                </button>
                            </div>
                        </div>
                        <div class="form-hint">
                            <i class="fas fa-info-circle"></i>
                            <span>Your key is encrypted and stored securely in VS Code</span>
                        </div>
                    </div>
                    
                    <div class="form-actions">
                        <button id="saveKeyBtn" class="btn-primary">
                            <i class="fas fa-check" style="margin-right: 8px;"></i>
                            Save & Continue
                        </button>
                        <button id="cancelSetupBtn" class="btn-secondary">
                            Cancel
                        </button>
                    </div>
                    
                    <div id="setupSpinner" class="hidden setup-loading">
                        <div class="spinner"></div>
                        <div class="setup-loading-text">Saving your API key securely...</div>
                    </div>
                </div>
            </div>
        </div>
    </div>

    <!-- Chat Screen -->
    <div id="chatScreen" class="hidden h-full flex flex-col">
        <!-- Header -->
        <div class="flex items-center justify-between py-3 px-4 border-b">
            <button id="menuBtn" class="btn-icon" title="Conversations">
                <i class="fas fa-history"></i>
            </button>
            <div id="chatTabs" class="chat-tabs"></div>
            <button id="newChatBtnHeader" class="btn-icon" title="New Chat">
                <i class="fas fa-plus"></i>
            </button>
        </div>

        <!-- Menu Sidebar Overlay -->
        <div id="menuOverlay" class="hidden fixed inset-0 bg-black/30 z-40"></div>
        
        <!-- Menu Sidebar -->
        <div id="menuSidebar" class="hidden fixed inset-y-0 left-0 w-64 bg-[var(--vscode-sideBar-background)] border-r z-50 flex flex-col">
            <div class="sidebar-header">
                <div class="flex items-center justify-between mb-3">
                    <div class="sidebar-title">History</div>
                    <button id="closeMenuBtn" class="btn-icon" style="width: 28px; height: 28px;">
                        <i class="fas fa-times"></i>
                    </button>
                </div>
                <button id="newChatBtn" class="new-chat-btn-sidebar">
                    <i class="fas fa-plus"></i>
                    <span>New Chat</span>
                </button>
            </div>
            
            <div class="flex-1 overflow-y-auto">
                <div class="history-section">
                    <div class="history-section-title">Recent Conversations</div>
                    <div id="historyList"></div>
                </div>
            </div>
            
            <div class="sidebar-footer">
                <button id="menuSettingsBtn" class="settings-btn">
                    <i class="fas fa-cog"></i>
                    <span>Settings</span>
                </button>
            </div>
        </div>

        <!-- Chat Messages Container -->
        <div id="chatMessages" class="messages-container">
            <div id="welcomeTemplate" class="flex flex-col items-center justify-center h-full opacity-50">
                <i class="fas fa-robot" style="font-size: 48px; margin-bottom: 16px;"></i>
                <div class="text-center">
                    <div class="font-medium mb-2" style="font-size: 18px;">Ready to assist you</div>
                    <div class="text-sm" style="opacity: 0.7;">Ask me anything about your code</div>
                </div>
            </div>
        </div>

        <!-- Input Area - FIXED AT BOTTOM -->
        <div class="input-container">
            <div class="input-wrapper">
                <textarea 
                    id="messageInput" 
                    placeholder="Type your message..."
                    rows="1"
                    class="w-full resize-none outline-none"
                ></textarea>
                <button id="sendBtn" class="btn-icon">
                    <i class="fas fa-paper-plane"></i>
                </button>
            </div>
        </div>
    </div>

    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        const loadingScreen = document.getElementById("loadingScreen");
        const welcomeScreen = document.getElementById("welcomeScreen");
        const setupScreen = document.getElementById("setupScreen");
        const chatScreen = document.getElementById("chatScreen");
        const getStartedBtn = document.getElementById("getStartedBtn");
        const cancelSetupBtn = document.getElementById("cancelSetupBtn");
        const apiKeyInput = document.getElementById("apiKeyInput");
        const togglePasswordBtn = document.getElementById("togglePasswordBtn");
        const providerSelect = document.getElementById("providerSelect");
        const saveKeyBtn = document.getElementById("saveKeyBtn");
        const messageInput = document.getElementById("messageInput");
        const sendBtn = document.getElementById("sendBtn");
        const chatMessages = document.getElementById("chatMessages");
        const setupSpinner = document.getElementById("setupSpinner");
        const menuBtn = document.getElementById("menuBtn");
        const menuOverlay = document.getElementById("menuOverlay");
        const menuSidebar = document.getElementById("menuSidebar");
        const closeMenuBtn = document.getElementById("closeMenuBtn");
        const historyList = document.getElementById("historyList");
        const newChatBtn = document.getElementById("newChatBtn");
        const newChatBtnHeader = document.getElementById("newChatBtnHeader");
        const menuSettingsBtn = document.getElementById("menuSettingsBtn");
        const chatTabs = document.getElementById("chatTabs");

        let currentProvider = "gemini";
        let passwordVisible = false;
        let isMenuOpen = false;
        let isInitialLoad = true;
        let isStreaming = false;
        let currentStreamingMessage = null;
        const fileChangesMap = {}; // Store file changes
        let chatSessions = [{ id: 1, name: 'Chat 1', messages: [] }];
        let currentChatId = 1;
        let nextChatId = 2;

        // Initial load
        showScreen("loading");
        vscode.postMessage({ command: "getApiKey" });
        renderChatTabs();

        // Event handlers
        getStartedBtn.onclick = () => showScreen("setup");
        cancelSetupBtn.onclick = () => {
            if (chatMessages.children.length > 0) showScreen("chat");
            else showScreen("welcome");
        };

        menuBtn.onclick = () => toggleMenu();
        closeMenuBtn.onclick = () => closeMenu();
        menuOverlay.onclick = () => closeMenu();
        
        newChatBtn.onclick = () => {
            closeMenu();
            chatMessages.innerHTML = '';
            createWelcomeTemplate();
            vscode.postMessage({ command: "newChat" });
            messageInput.focus();
        };
        
        newChatBtnHeader.onclick = () => {
            const newChat = { id: nextChatId, name: 'Chat ' + nextChatId, messages: [] };
            chatSessions.push(newChat);
            nextChatId++;
            switchToChat(newChat.id);
            renderChatTabs();
        };
        
        function renderChatTabs() {
            chatTabs.innerHTML = '';
            chatSessions.forEach(chat => {
                const tab = document.createElement('div');
                tab.className = 'chat-tab';
                tab.dataset.chatId = chat.id;
                if (chat.id === currentChatId) {
                    tab.classList.add('active');
                }
                
                const name = document.createElement('span');
                name.textContent = chat.name;
                
                const close = document.createElement('span');
                close.className = 'chat-tab-close';
                close.innerHTML = '<i class="fas fa-times"></i>';
                
                tab.appendChild(name);
                tab.appendChild(close);
                chatTabs.appendChild(tab);
            });
        }
        
        chatTabs.onclick = (e) => {
            if (e.target.closest('.chat-tab-close')) {
                const tab = e.target.closest('.chat-tab');
                const chatId = parseInt(tab.dataset.chatId);
                if (chatSessions.length > 1) {
                    chatSessions = chatSessions.filter(c => c.id !== chatId);
                    if (currentChatId === chatId) {
                        switchToChat(chatSessions[0].id);
                    }
                    renderChatTabs();
                }
                return;
            }
            
            const tab = e.target.closest('.chat-tab');
            if (tab) {
                const chatId = parseInt(tab.dataset.chatId);
                switchToChat(chatId);
            }
        };
        
        function switchToChat(chatId) {
            if (currentChatId === chatId) return;
            
            const currentChat = chatSessions.find(c => c.id === currentChatId);
            if (currentChat) {
                currentChat.messages = Array.from(chatMessages.children).map(wrapper => ({
                    html: wrapper.outerHTML
                }));
            }
            
            currentChatId = chatId;
            const newChat = chatSessions.find(c => c.id === chatId);
            
            chatMessages.innerHTML = '';
            if (newChat.messages.length === 0) {
                createWelcomeTemplate();
            } else {
                newChat.messages.forEach(msg => {
                    const temp = document.createElement('div');
                    temp.innerHTML = msg.html;
                    chatMessages.appendChild(temp.firstChild);
                });
            }
            
            vscode.postMessage({ command: "newChat" });
            updateActiveTab();
            messageInput.focus();
        }
        
        function updateActiveTab() {
            chatTabs.querySelectorAll('.chat-tab').forEach(tab => {
                if (parseInt(tab.dataset.chatId) === currentChatId) {
                    tab.classList.add('active');
                } else {
                    tab.classList.remove('active');
                }
            });
        }
        
        menuSettingsBtn.onclick = () => {
            closeMenu();
            showScreen("setup");
            vscode.postMessage({ command: "getApiKey" });
        };

        providerSelect.onchange = (e) => {
            currentProvider = e.target.value;
            apiKeyInput.value = '';
            passwordVisible = false;
            apiKeyInput.type = 'password';
            togglePasswordBtn.innerHTML = '<i class="fas fa-eye"></i>';
            vscode.postMessage({ command: "getApiKey" });
        };

        togglePasswordBtn.onclick = () => {
            passwordVisible = !passwordVisible;
            apiKeyInput.type = passwordVisible ? 'text' : 'password';
            togglePasswordBtn.innerHTML = passwordVisible ? 
                '<i class="fas fa-eye-slash"></i>' : '<i class="fas fa-eye"></i>';
        };

        saveKeyBtn.onclick = () => {
            const key = apiKeyInput.value.trim();
            setupSpinner.classList.remove('hidden');
            saveKeyBtn.disabled = true;
            vscode.postMessage({ command: "saveApiKey", apiKey: key, provider: currentProvider });
        };

        function sendMessage() {
            const text = messageInput.value.trim();
            if (!text) return;
            
            hideWelcomeTemplate();
            addMessage(text, 'user');
            
            messageInput.value = "";
            messageInput.style.height = 'auto';
            sendBtn.innerHTML = '<i class="fas fa-stop"></i>';
            sendBtn.disabled = false;
            
            vscode.postMessage({ command: "sendMessage", message: text, provider: currentProvider });
            addMessage("Thinking...", 'system');
        }
        
        function stopStreaming() {
            if (isStreaming && currentStreamingMessage) {
                isStreaming = false;
                const cursor = currentStreamingMessage.element.parentElement.querySelector('.streaming-cursor');
                if (cursor) cursor.remove();
                currentStreamingMessage = null;
            }
            sendBtn.innerHTML = '<i class="fas fa-paper-plane"></i>';
            sendBtn.disabled = false;
            messageInput.focus();
        }

        sendBtn.onclick = () => {
            if (isStreaming) {
                stopStreaming();
            } else {
                sendMessage();
            }
        };
        messageInput.onkeydown = (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendMessage();
            }
        };

        messageInput.addEventListener('input', function() {
            this.style.height = 'auto';
            this.style.height = Math.min(this.scrollHeight, 100) + 'px';
            sendBtn.disabled = !this.value.trim();
        });

        // Helper functions
        function showScreen(name) {
            [loadingScreen, welcomeScreen, setupScreen, chatScreen].forEach(screen => {
                screen.classList.add('hidden');
            });
            document.getElementById(name + 'Screen').classList.remove('hidden');
            if (name === 'chat') {
                messageInput.focus();
                // Ensure messages scroll to bottom
                setTimeout(() => {
                    chatMessages.scrollTop = chatMessages.scrollHeight;
                }, 100);
            }
        }

        function toggleMenu() {
            if (isMenuOpen) {
                closeMenu();
            } else {
                menuSidebar.classList.remove('hidden');
                menuOverlay.classList.remove('hidden');
                isMenuOpen = true;
                loadHistoryList();
            }
        }

        function closeMenu() {
            menuSidebar.classList.add('hidden');
            menuOverlay.classList.add('hidden');
            isMenuOpen = false;
        }

        function loadHistoryList() {
            vscode.postMessage({ command: "getHistory", provider: currentProvider });
        }

        function createWelcomeTemplate() {
            const welcome = document.createElement('div');
            welcome.id = 'welcomeTemplate';
            welcome.className = 'flex flex-col items-center justify-center h-full opacity-50';
            welcome.innerHTML = '<i class="fas fa-robot" style="font-size: 48px; margin-bottom: 16px;"></i><div class="text-center"><div class="font-medium mb-2" style="font-size: 18px;">Ready to assist you</div><div class="text-sm" style="opacity: 0.7;">Ask me anything about your code</div></div>';
            chatMessages.appendChild(welcome);
        }

        function hideWelcomeTemplate() {
            const welcome = document.getElementById('welcomeTemplate');
            if (welcome) welcome.remove();
        }

        function addMessage(text, sender, isStreaming = false, fileChanges = null) {
            if (isStreaming && currentStreamingMessage) {
                // Continue streaming to existing message
                continueStreaming(text);
                return;
            }
            
            const wrapper = document.createElement('div');
            wrapper.className = 'message-wrapper ' + sender;
            
            // Add avatar
            if (sender === 'user' || sender === 'assistant') {
                const avatar = document.createElement('div');
                avatar.className = 'message-avatar ' + sender;
                avatar.innerHTML = sender === 'user' ? '<i class="fas fa-user"></i>' : '<i class="fas fa-robot"></i>';
                wrapper.appendChild(avatar);
            }
            
            const bubble = document.createElement('div');
            bubble.className = 'message-bubble ' + sender;
            
            if (sender === 'user') {
                bubble.textContent = text;
                
                const timestamp = document.createElement('div');
                timestamp.className = 'message-timestamp';
                timestamp.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                bubble.appendChild(timestamp);
                
            } else if (sender === 'system' && text === "Thinking...") {
                bubble.innerHTML = '<span class="thinking-dots"><span class="thinking-dot"></span><span class="thinking-dot"></span><span class="thinking-dot"></span></span>';
            } else if (sender === 'assistant' && !isStreaming) {
                // For non-streaming assistant messages (loaded from history)
                try {
                    marked.setOptions({
                        breaks: true,
                        gfm: true,
                        headerIds: false
                    });
                    let html = marked.parse(text);
                    bubble.innerHTML = html;
                    
                    if (typeof hljs !== 'undefined') {
                        bubble.querySelectorAll('pre code').forEach(block => {
                            hljs.highlightElement(block);
                        });
                    }
                } catch (e) {
                    bubble.textContent = text;
                }
            } else if (sender === 'assistant' && isStreaming) {
                // For streaming assistant messages - start word by word
                bubble.id = 'streaming-message';
                bubble.innerHTML = '<span class="word-stream"></span><span class="streaming-cursor"></span>';
                currentStreamingMessage = {
                    element: bubble.querySelector('.word-stream'),
                    fullText: text,
                    currentIndex: 0,
                    words: text.split(' '),
                    fileChanges: fileChanges
                };
                startStreaming();
            } else {
                bubble.textContent = text;
            }
            
            wrapper.appendChild(bubble);
            chatMessages.appendChild(wrapper);
            chatMessages.scrollTop = chatMessages.scrollHeight;
            
            return wrapper;
        }

        function startStreaming() {
            if (!currentStreamingMessage || currentStreamingMessage.currentIndex >= currentStreamingMessage.words.length) {
                isStreaming = false;
                currentStreamingMessage = null;
                return;
            }
            
            isStreaming = true;
            const stream = currentStreamingMessage;
            
            function addNextWord() {
                if (stream.currentIndex < stream.words.length) {
                    const word = stream.words[stream.currentIndex];
                    const currentText = stream.words.slice(0, stream.currentIndex + 1).join(' ');
                    
                    // Update the element with current text
                    try {
                        marked.setOptions({
                            breaks: true,
                            gfm: true,
                            headerIds: false
                        });
                        const html = marked.parse(currentText);
                        stream.element.innerHTML = html;
                        
                        // Highlight code blocks if any
                        if (typeof hljs !== 'undefined') {
                            stream.element.querySelectorAll('pre code').forEach(block => {
                                hljs.highlightElement(block);
                            });
                        }
                    } catch (e) {
                        stream.element.textContent = currentText;
                    }
                    
                    stream.currentIndex++;
                    
                    // Scroll to bottom
                    chatMessages.scrollTop = chatMessages.scrollHeight;
                    
                    // Schedule next word
                    const delay = word.endsWith('.') || word.endsWith('!') || word.endsWith('?') ? 100 : 50;
                    setTimeout(addNextWord, delay);
                } else {
                    // Streaming complete
                    isStreaming = false;
                    
                    // Remove the cursor
                    const cursor = stream.element.parentElement.querySelector('.streaming-cursor');
                    if (cursor) cursor.remove();
                    
                    // Add file changes section if any
                    if (stream.fileChanges && Object.keys(stream.fileChanges).length > 0) {
                        console.log('=== ADDING FILE CHANGES UI ===');
                        console.log('File changes:', stream.fileChanges);
                        const fileChangesDiv = document.createElement('div');
                        fileChangesDiv.className = 'file-changes';
                        
                        const title = document.createElement('div');
                        title.className = 'file-changes-title';
                        title.textContent = 'Modified Files';
                        fileChangesDiv.appendChild(title);
                        
                        Object.keys(stream.fileChanges).forEach(fileName => {
                            const fileData = stream.fileChanges[fileName];
                            const item = document.createElement('div');
                            item.className = 'file-change-item';
                            
                            const name = document.createElement('div');
                            name.className = 'file-change-name';
                            name.textContent = fileName;
                            
                            const actions = document.createElement('div');
                            actions.className = 'file-change-actions';
                            
                            const openBtn = document.createElement('button');
                            openBtn.className = 'file-change-btn';
                            openBtn.innerHTML = '<i class="fas fa-external-link-alt"></i> Open';
                            openBtn.onclick = () => {
                                vscode.postMessage({
                                    command: 'openFile',
                                    filePath: fileData.path
                                });
                            };
                            
                            const diffBtn = document.createElement('button');
                            diffBtn.className = 'file-change-btn';
                            diffBtn.innerHTML = '<i class="fas fa-code-compare"></i> Diff';
                            diffBtn.onclick = () => {
                                vscode.postMessage({
                                    command: 'showDiff',
                                    filePath: fileData.path,
                                    oldContent: fileData.oldContent,
                                    newContent: fileData.newContent
                                });
                            };
                            
                            const undoBtn = document.createElement('button');
                            undoBtn.className = 'file-change-btn undo';
                            undoBtn.innerHTML = '<i class="fas fa-undo"></i> Undo';
                            undoBtn.onclick = () => {
                                vscode.postMessage({
                                    command: 'undoFileChange',
                                    filePath: fileData.path,
                                    oldContent: fileData.oldContent
                                });
                            };
                            
                            actions.appendChild(openBtn);
                            actions.appendChild(diffBtn);
                            actions.appendChild(undoBtn);
                            
                            item.appendChild(name);
                            item.appendChild(actions);
                            fileChangesDiv.appendChild(item);
                        });
                        
                        stream.element.parentElement.appendChild(fileChangesDiv);
                    }
                    
                    currentStreamingMessage = null;
                    sendBtn.innerHTML = '<i class="fas fa-paper-plane"></i>';
                    sendBtn.disabled = false;
                    messageInput.focus();
                }
            }
            
            // Start streaming
            setTimeout(addNextWord, 100);
        }

        function continueStreaming(text) {
            if (!currentStreamingMessage) return;
            
            // Add new words to the existing streaming message
            const newWords = text.split(' ');
            currentStreamingMessage.words = currentStreamingMessage.words.concat(newWords);
            currentStreamingMessage.fullText += ' ' + text;
        }

        function renderHistoryList(conversations) {
            historyList.innerHTML = '';
            
            if (conversations.length === 0) {
                historyList.innerHTML = '<div style="text-align: center; padding: 32px 16px; font-size: 12px; color: var(--vscode-descriptionForeground);"><i class="fas fa-inbox" style="font-size: 32px; margin-bottom: 12px; opacity: 0.3; display: block;"></i>No conversations yet<br><span style="font-size: 11px; opacity: 0.7;">Start a new chat to begin</span></div>';
                return;
            }

            conversations.forEach((conv) => {
                const item = document.createElement('div');
                item.className = 'history-item';
                
                const preview = document.createElement('div');
                preview.className = 'history-preview';
                preview.textContent = conv.preview;
                
                const time = document.createElement('div');
                time.className = 'history-time';
                const date = new Date(conv.timestamp);
                const now = new Date();
                const diffMs = now - date;
                const diffMins = Math.floor(diffMs / 60000);
                const diffHours = Math.floor(diffMs / 3600000);
                const diffDays = Math.floor(diffMs / 86400000);
                
                let timeText;
                if (diffMins < 1) timeText = 'Just now';
                else if (diffMins < 60) timeText = diffMins + 'm ago';
                else if (diffHours < 24) timeText = diffHours + 'h ago';
                else if (diffDays < 7) timeText = diffDays + 'd ago';
                else timeText = date.toLocaleDateString();
                
                time.innerHTML = '<i class="fas fa-clock" style="font-size: 10px;"></i>' + timeText;
                
                item.appendChild(preview);
                item.appendChild(time);
                
                item.onclick = () => {
                    vscode.postMessage({ 
                        command: "loadConversation", 
                        conversationIndex: conv.index, 
                        provider: currentProvider 
                    });
                    closeMenu();
                };
                
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'history-delete-btn';
                deleteBtn.innerHTML = '<i class="fas fa-trash-alt"></i>';
                deleteBtn.onclick = (e) => {
                    e.stopPropagation();
                    vscode.postMessage({ 
                        command: "deleteConversation", 
                        conversationIndex: conv.index, 
                        provider: currentProvider 
                    });
                };
                
                item.appendChild(deleteBtn);
                historyList.appendChild(item);
            });
        }

        // Message listener
        window.addEventListener("message", (event) => {
            const msg = event.data;
            switch (msg.command) {
                case "apiKeyResponse":
                    const savedKey = currentProvider === "gemini" ? msg.geminiKey : msg.openaiKey;
                    if (savedKey) {
                        apiKeyInput.value = savedKey;
                        apiKeyInput.type = 'password';
                        passwordVisible = false;
                        togglePasswordBtn.innerHTML = '<i class="fas fa-eye"></i>';
                        if (setupScreen.classList.contains('hidden')) {
                            vscode.postMessage({ command: "getHistory", provider: currentProvider });
                            showScreen("chat");
                        }
                    } else {
                        if (setupScreen.classList.contains('hidden') && chatScreen.classList.contains('hidden')) {
                            showScreen("welcome");
                        }
                        apiKeyInput.value = '';
                        apiKeyInput.type = 'password';
                        passwordVisible = false;
                        togglePasswordBtn.innerHTML = '<i class="fas fa-eye"></i>';
                    }
                    break;
                    
                case "apiKeySaved":
                    setupSpinner.classList.add('hidden');
                    saveKeyBtn.disabled = false;
                    if (msg.success) {
                        if (msg.isDeleted) {
                            showScreen("welcome");
                        } else {
                            vscode.postMessage({ command: "getHistory", provider: currentProvider });
                            showScreen("chat");
                        }
                    }
                    break;
                    
                case "messageReceived":
                    // Store file changes if provided
                    if (msg.fileChanges) {
                        console.log('=== WEBVIEW: Received file changes ===');
                        console.log('File changes:', JSON.stringify(msg.fileChanges, null, 2));
                        Object.assign(fileChangesMap, msg.fileChanges);
                    } else {
                        console.log('=== WEBVIEW: No file changes received ===');
                    }
                    
                    // Remove "Thinking..." message
                    const thinkingMessages = chatMessages.querySelectorAll('.message-wrapper.system');
                    thinkingMessages.forEach(wrapper => {
                        const bubble = wrapper.querySelector('.message-bubble.system');
                        if (bubble && bubble.innerHTML.includes('thinking-dots')) {
                            wrapper.remove();
                        }
                    });
                    
                    // Add assistant message with word-by-word streaming
                    const msgWrapper = addMessage(msg.message, msg.sender, true, msg.fileChanges);
                    break;
                    
                case "historyResponse":
                    renderHistoryList(msg.conversations);
                    break;
                    
                case "conversationLoaded":
                    hideWelcomeTemplate();
                    chatMessages.innerHTML = '';
                    msg.messages.forEach(msgItem => {
                        const messageText = msgItem.content || (msgItem.parts && msgItem.parts[0]?.text) || '';
                        addMessage(messageText, msgItem.role === 'user' ? 'user' : 'assistant');
                    });
                    closeMenu();
                    messageInput.focus();
                    break;
                    
                case "clearChat":
                    chatMessages.innerHTML = '';
                    createWelcomeTemplate();
                    break;
            }
        });
    </script>
</body>
</html>`;
    }
}

module.exports = { SidebarProvider };