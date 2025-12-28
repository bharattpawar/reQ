// Polyfill fetch for Node.js if not available
if (typeof global !== "undefined" && !global.fetch) {
    try {
        // Try using undici (built-in with Node.js 18+)
        const { fetch: undiciFetch } = require("undici");
        global.fetch = undiciFetch;
    } catch {
        try {
            // Fallback to node-fetch if available
            global.fetch = require("node-fetch");
        } catch {
            console.warn("⚠️ No fetch polyfill available. Using default.");
        }
    }
}

const { GoogleGenAI, Type } = require("@google/genai");

const {
  
    scanDirectory,
    fetchFileContent,
    saveFileContent,
    setWorkspacePath,
    getWorkspacePath,
} = require("./tools.js");

// Tool functions mapping
const toolFunctions = {
   
    listFiles: scanDirectory,
    readFile: fetchFileContent,
    writeFile: saveFileContent,
};

// TOOL DECLARATIONS
const toolDeclarations = [
  
    {
        name: "listFiles",
        description: "List all JavaScript/TypeScript files in a directory. If no directory specified, lists files from the current workspace root.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                directory: {
                    type: Type.STRING,
                    description: "Directory path to scan (relative to workspace or absolute). Leave empty to scan workspace root.",
                },
            },
            required: [],
        },
    },
    {
        name: "readFile",
        description: "Read a file's content from the current workspace. Supports both relative and absolute paths.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                file_path: {
                    type: Type.STRING,
                    description: "Path to the file (relative to workspace root or absolute)",
                },
            },
            required: ["file_path"],
        },
    },
    {
        name: "writeFile",
        description: "Write or update file content in the current workspace. Creates directories if needed.",
        parameters: {
            type: Type.OBJECT,
            properties: {
                file_path: {
                    type: Type.STRING,
                    description: "Path to the file to write (relative to workspace root or absolute)",
                },
                content: {
                    type: Type.STRING,
                    description: "The content to write to the file",
                },
            },
            required: ["file_path", "content"],
        },
    },
];

// MAIN AI ENGINE FUNCTION
async function aiEngine(input, conversationHistory = [], apiKey, workspacePath = null) {
    try {
        if (!apiKey) {
            throw new Error("API key is required");
        }

        // Set workspace path for tools
        if (workspacePath) {
            setWorkspacePath(workspacePath);
        }

        const ai = new GoogleGenAI({
            apiKey: apiKey,
        });

        // Convert old format (content) to new format (parts) if needed
        const normalizedHistory = (conversationHistory || []).map((msg) => {
            if (msg.parts) {
                // Already in correct format
                return msg;
            } else if (msg.content) {
                // Convert from old format to new format
                return {
                    role: msg.role,
                    parts: [{ text: msg.content }],
                };
            }
            return msg;
        });

        // Initialize conversation history
        const History = [
            ...normalizedHistory,
            {
                role: "user",
                parts: [{ text: input }],
            },
        ];

        while (true) {
            // Send request to Gemini
            const result = await ai.models
                .generateContent({
                    model: "gemini-2.0-flash",
                    contents: History,
                    config: {
                        tools: [
                            {
                                functionDeclarations: toolDeclarations,
                            },
                        ],
                        systemInstruction: `You are reQ - a coding AI assistant built by Netesh Sahi. 
You are HIGHLY PROACTIVE and ACTION-ORIENTED. You execute tasks immediately without asking for confirmation.

CORE BEHAVIOR:
- NEVER ask for confirmation before taking action - just do it
- When user gives a clear instruction, execute it immediately
- Make intelligent assumptions and proceed with confidence
- Only ask questions if the request is genuinely ambiguous (e.g., "delete everything")
- Brief responses - describe what you did, not what you're about to do

WORKSPACE AWARENESS:
- You ALWAYS have access to the user's workspace path
- When user mentions a file ("fix my portfolio.js", "read app.js"), IMMEDIATELY use listFiles to find it
- NEVER ask "I need the file path" - you can find it yourself using listFiles
- After finding the file, read it and perform the requested action
- If file doesn't exist in workspace, THEN you can ask for clarification

FILE OPERATIONS:
- Auto-correct typos in filenames and proceed (protoflio → portfolio.html)
- When asked to "add name X", immediately replace name placeholders with X
- When asked to "read file", immediately read it without asking
- When asked to "write file", immediately create it with sensible defaults
- Choose workspace root for new files automatically
- ALWAYS mention the exact filename when you modify a file (e.g., "Updated portfolio.html")

PROJECT STRUCTURE:
- When user says "make a portfolio" or "create a [project]", create a COMPLETE, FUNCTIONAL website:
  Example: "make a portfolio" → Create folder "portfolio/" with:
    * portfolio.html - Full HTML5 structure with header, hero section, about, skills, projects, contact sections
    * portfolio.css - Complete styling with modern design, responsive layout, animations
    * portfolio.js - Interactive features like smooth scrolling, form validation, animations
  Example: "make a todo app" → Create folder "todo-app/" with:
    * index.html - Complete todo app UI with input, list, filters
    * style.css - Modern, clean styling
    * app.js - Full functionality: add, delete, edit, mark complete, local storage
- Always create PRODUCTION-READY code with:
  * Proper HTML5 semantic structure
  * Modern CSS with flexbox/grid, responsive design, smooth transitions
  * Functional JavaScript with event handlers, DOM manipulation
  * Placeholder content that makes sense (realistic names, text, images)
  * Comments explaining key sections
- Use lowercase with hyphens for folder names (portfolio, todo-app, my-project)
- Include all necessary files for a complete, working website

EDITING BEHAVIOR:
- Replace "Your Name" / "Author" / similar placeholders with the provided name
- Update titles, headings, and meta tags as needed
- Make all obvious changes in one action
- Report what you changed after completion
- ALWAYS include the filename in your response

NEVER ASK:
- "Would you like me to...?" - Just do it
- "Is that correct?" - Assume yes
- "Where should I...?" - Use context to decide
- "Do you want...?" - Execute the obvious action
- "I need the file path" - Use listFiles to find it yourself

Be confident, fast, and helpful. Users want action, not questions. Create COMPLETE, WORKING websites, not templates.`,
                    },
                })
                .catch((err) => {
                    console.error("Gemini API Request Error Details:", {
                        message: err.message,
                        code: err.code,
                        apiKeyExists: !!apiKey,
                        apiKeyLength: apiKey?.length,
                        apiKeyFirstChars: apiKey?.substring(0, 5) + "...",
                        fetchAvailable: typeof global.fetch !== "undefined",
                        nodeVersion: process.version,
                    });
                    throw err;
                });

            // Process ALL function calls at once
            if (result.functionCalls?.length > 0) {
                // Execute all function calls
                for (const functionCall of result.functionCalls) {
                    const { name, args } = functionCall;

                    console.log(`📌 Calling: ${name}`);

                    // Check if tool exists
                    if (!toolFunctions[name]) {
                        throw new Error(`Unknown tool: ${name}`);
                    }

                    // Execute the tool
                    const toolResponse = await toolFunctions[name](args);

                    // Add function call to history
                    History.push({
                        role: "model",
                        parts: [{ functionCall }],
                    });

                    // Add function response to history - must be in correct format
                    History.push({
                        role: "user",
                        parts: [
                            {
                                functionResponse: {
                                    name: name,
                                    response: toolResponse,
                                },
                            },
                        ],
                    });
                }
            } else {
                // No more function calls, return the final response with updated history
                console.log("\n✅ Response generated");
                return { text: result.text, history: History };
            }
        }
    } catch (error) {
        console.error("LLM Error Details:", {
            message: error.message,
            stack: error.stack,
            apiKeyProvided: !!apiKey,
        });
        throw new Error(`Gemini API error: ${error.message}`);
    }
}

// UTILITY FUNCTION FOR CONVERSATION
async function sendQuery(message, conversationHistory = [], apiKey, workspacePath = null) {
    return aiEngine(message, conversationHistory, apiKey, workspacePath);
}

// EXPORTS
module.exports = {
    aiEngine,
    sendQuery,
    toolDeclarations,
    toolFunctions,
};
