const vscode = require("vscode");
const { SidebarProvider } = require("../services/sidebar");

function activate(context) {
    console.log("reQ extension activating...");

    try {
        const sidebarProvider = new SidebarProvider(
            context.extensionUri,
            context
        );
        console.log("SidebarProvider created");

        context.subscriptions.push(
            vscode.window.registerWebviewViewProvider(
                "req.sidebarWebView",
                sidebarProvider
            )
        );
        console.log("Webview provider registered");
    } catch (error) {
        console.error("Error activating extension:", error);
        vscode.window.showErrorMessage(
            `reQ activation failed: ${error.message}`
        );
    }
}

function deactivate() {}

module.exports = {
    activate,
    deactivate,
};
