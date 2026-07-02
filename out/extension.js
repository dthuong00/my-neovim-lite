"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.ModalEngine = void 0;
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
// Motion -> the "extend selection" command VSCode already ships with.
// We reuse VSCode's own word/line logic instead of re-implementing it.
const SELECT_MOTIONS = {
    h: "cursorLeftSelect",
    l: "cursorRightSelect",
    j: "cursorDownSelect",
    k: "cursorUpSelect",
    w: "cursorWordStartRightSelect",
    b: "cursorWordStartLeftSelect",
    e: "cursorWordEndRightSelect",
    "0": "cursorHomeSelect",
    "^": "cursorHomeSelect",
    $: "cursorEndSelect",
    gg: "cursorTopSelect",
    G: "cursorBottomSelect",
};
// Motion -> plain cursor move command (Normal mode navigation).
const MOVE_MOTIONS = {
    h: "cursorLeft",
    l: "cursorRight",
    j: "cursorDown",
    k: "cursorUp",
    w: "cursorWordStartRight",
    b: "cursorWordStartLeft",
    e: "cursorWordEndRight",
    "0": "cursorHome",
    "^": "cursorHome",
    $: "cursorEnd",
    gg: "cursorTop",
    G: "cursorBottom",
};
// Text-object bracket chars -> [open, close]. `b`/`B` are Vim aliases for
// () and {}. Quotes are handled separately (open === close).
const BRACKET_PAIRS = {
    "(": ["(", ")"],
    ")": ["(", ")"],
    b: ["(", ")"],
    "{": ["{", "}"],
    "}": ["{", "}"],
    B: ["{", "}"],
    "[": ["[", "]"],
    "]": ["[", "]"],
    "<": ["<", ">"],
    ">": ["<", ">"],
};
const QUOTE_CHARS = new Set(['"', "'", "`"]);
class ModalEngine {
    constructor(context) {
        this.context = context;
        this.mode = "normal";
        this.pendingOperator = null;
        this.count = "";
        // When set, the next typed character completes a command (f/F/t/T/r,
        // or the object char of a text object like `iw` / `a(`).
        this.awaitingChar = null;
        this.register = { text: "", linewise: false };
        this.lastFind = null;
        this.enabled = true;
        this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
        this.statusBar.show();
        context.subscriptions.push(this.statusBar);
    }
    // ---- lifecycle ------------------------------------------------------
    activate() {
        const cfg = vscode.workspace.getConfiguration("myvim");
        this.enabled = cfg.get("enabled", true);
        const startInsert = cfg.get("startInInsertMode", false);
        this.setMode(startInsert || !this.enabled ? "insert" : "normal");
        this.context.subscriptions.push(vscode.commands.registerCommand("type", (args) => this.onType(args)), vscode.commands.registerCommand("myvim.escape", () => this.onEscape()), vscode.commands.registerCommand("myvim.redo", () => vscode.commands.executeCommand("redo")), vscode.commands.registerCommand("myvim.pageDown", () => this.page("down")), vscode.commands.registerCommand("myvim.pageUp", () => this.page("up")), vscode.commands.registerCommand("myvim.toggle", () => this.toggle()), vscode.window.onDidChangeActiveTextEditor(() => this.applyCursorStyle()));
        vscode.commands.executeCommand("setContext", "myvim.active", this.enabled);
    }
    toggle() {
        this.enabled = !this.enabled;
        vscode.commands.executeCommand("setContext", "myvim.active", this.enabled);
        this.setMode(this.enabled ? "normal" : "insert");
    }
    // ---- input routing --------------------------------------------------
    onType(args) {
        if (!this.enabled || this.mode === "insert") {
            return vscode.commands.executeCommand("default:type", args);
        }
        // Consume the key in modal mode; never let it fall through as text.
        void this.handleKey(args.text);
    }
    onEscape() {
        const editor = vscode.window.activeTextEditor;
        if (this.mode === "insert" && editor) {
            // Vim moves the cursor one left when leaving insert mode.
            const sel = editor.selection;
            if (sel.active.character > 0) {
                const p = sel.active.translate(0, -1);
                editor.selection = new vscode.Selection(p, p);
            }
        }
        this.reset();
        this.setMode("normal");
    }
    reset() {
        this.pendingOperator = null;
        this.count = "";
        this.awaitingChar = null;
        const editor = vscode.window.activeTextEditor;
        if (editor) {
            editor.selections = editor.selections.map((s) => new vscode.Selection(s.active, s.active));
        }
    }
    // ---- the dispatcher -------------------------------------------------
    async handleKey(key) {
        const editor = vscode.window.activeTextEditor;
        if (!editor)
            return;
        // Completing an f/F/t/T/r that is waiting for a target char.
        if (this.awaitingChar) {
            const req = this.awaitingChar;
            this.awaitingChar = null;
            await this.completeCharCommand(req, key, editor);
            this.updateStatus();
            return;
        }
        // Count prefix (but a leading "0" is the line-start motion).
        if (/[0-9]/.test(key) && !(key === "0" && this.count === "")) {
            this.count += key;
            this.updateStatus();
            return;
        }
        if (this.mode === "visual" || this.mode === "visual-line") {
            await this.handleVisualKey(key, editor);
        }
        else {
            await this.handleNormalKey(key, editor);
        }
        this.updateStatus();
    }
    getCount() {
        const n = parseInt(this.count || "1", 10);
        this.count = "";
        return isNaN(n) || n < 1 ? 1 : n;
    }
    // ---- NORMAL mode ----------------------------------------------------
    async handleNormalKey(key, editor) {
        // A pending operator (d/c/y) is waiting for a motion or a doubling.
        if (this.pendingOperator) {
            await this.applyOperatorMotion(key, editor);
            return;
        }
        const count = this.getCount();
        switch (key) {
            // --- mode changes into Insert ---
            case "i":
                return this.setMode("insert");
            case "a":
                await vscode.commands.executeCommand("cursorRight");
                return this.setMode("insert");
            case "I":
                await vscode.commands.executeCommand("cursorHome");
                return this.setMode("insert");
            case "A":
                await vscode.commands.executeCommand("cursorEnd");
                return this.setMode("insert");
            case "o":
                await vscode.commands.executeCommand("editor.action.insertLineAfter");
                return this.setMode("insert");
            case "O":
                await vscode.commands.executeCommand("editor.action.insertLineBefore");
                return this.setMode("insert");
            // --- visual mode ---
            case "v":
                return this.setMode("visual");
            case "V":
                await this.selectCurrentLine(editor);
                return this.setMode("visual-line");
            // --- simple motions ---
            case "h":
            case "l":
            case "k":
            case "j":
            case "w":
            case "b":
            case "e":
            case "0":
            case "^":
            case "$":
                return this.repeat(MOVE_MOTIONS[key], count);
            case "G":
                return vscode.commands.executeCommand("cursorBottom");
            // --- operators ---
            case "d":
            case "c":
            case "y":
                this.pendingOperator = key;
                if (count > 1)
                    this.count = String(count); // preserve count for the motion
                return;
            // --- single-key edits ---
            case "x":
                return this.deleteChars(editor, count);
            case "D":
                return this.deleteToLineEnd(editor, false);
            case "C":
                return this.deleteToLineEnd(editor, true);
            case "s":
                await this.deleteChars(editor, count);
                return this.setMode("insert");
            case "p":
                return this.paste(editor, true);
            case "P":
                return this.paste(editor, false);
            case "u":
                return vscode.commands.executeCommand("undo");
            // --- search & find-char (need a following char) ---
            case "f":
            case "F":
            case "t":
            case "T":
            case "r":
                this.awaitingChar = { kind: key, operator: null };
                return;
            case ";":
                if (this.lastFind)
                    return this.findChar(editor, this.lastFind.kind, this.lastFind.char);
                return;
            case "/":
                return this.startSearch();
            case "n":
                return vscode.commands.executeCommand("editor.action.nextMatchFindAction");
            case "N":
                return vscode.commands.executeCommand("editor.action.previousMatchFindAction");
            case "%":
                return vscode.commands.executeCommand("editor.action.jumpToBracket");
            case "g":
                // wait for the second key of gg / G-style commands
                this.awaitingChar = { kind: "g", operator: null };
                return;
            default:
                return; // swallow unknown keys
        }
    }
    // Second key after "g", or the target char of f/F/t/T/r.
    async completeCharCommand(req, key, editor) {
        if (req.kind === "g") {
            if (key === "g")
                await vscode.commands.executeCommand("cursorTop");
            return;
        }
        if (req.kind === "gVisual") {
            if (key === "g")
                await vscode.commands.executeCommand("cursorTopSelect");
            return;
        }
        // Operator + text object: `key` is the object char (w, ", (, ...).
        if (req.kind === "textobj") {
            const range = this.computeTextObject(editor, req.variant, key);
            if (!range)
                return;
            editor.selection = new vscode.Selection(range.start, range.end);
            await this.finishOperator(req.operator, editor, false);
            return;
        }
        // Visual mode + text object: just set the selection to the object.
        if (req.kind === "textobjVisual") {
            const range = this.computeTextObject(editor, req.variant, key);
            if (range)
                editor.selection = new vscode.Selection(range.start, range.end);
            return;
        }
        if (req.kind === "r") {
            // replace the char(s) under the cursor with `key`
            await editor.edit((b) => {
                for (const sel of editor.selections) {
                    const end = sel.active.translate(0, 1);
                    b.replace(new vscode.Range(sel.active, end), key);
                }
            });
            return;
        }
        // f / F / t / T
        this.lastFind = { kind: req.kind, char: key };
        this.findChar(editor, req.kind, key);
    }
    findChar(editor, kind, char) {
        const doc = editor.document;
        const newSelections = editor.selections.map((sel) => {
            const line = doc.lineAt(sel.active.line).text;
            const col = sel.active.character;
            let idx = -1;
            if (kind === "f" || kind === "t") {
                idx = line.indexOf(char, col + 1);
                if (kind === "t" && idx > 0)
                    idx -= 1;
            }
            else {
                idx = line.lastIndexOf(char, col - 1);
                if (kind === "T" && idx >= 0)
                    idx += 1;
            }
            if (idx < 0)
                return sel;
            const p = new vscode.Position(sel.active.line, idx);
            return new vscode.Selection(p, p);
        });
        editor.selections = newSelections;
    }
    // ---- operator + motion (dd, dw, d$, cc, yy, yw ...) -----------------
    async applyOperatorMotion(key, editor) {
        const op = this.pendingOperator;
        this.pendingOperator = null;
        const count = this.getCount();
        // Text object: `i` / `a` starts a two-key sequence (iw, a", i(, ...).
        // Wait for the object char, then compute the range and finish the op.
        if (key === "i" || key === "a") {
            this.awaitingChar = { kind: "textobj", operator: op, variant: key };
            return;
        }
        const curLine = editor.selection.active.line;
        // Doubled operator => whole line(s): dd, cc, yy.
        if (key === op) {
            await this.selectLineRange(editor, curLine, curLine + count - 1);
            return this.finishOperator(op, editor, true);
        }
        // Linewise motions with an operator: dj / dk (and counts).
        if (key === "j") {
            await this.selectLineRange(editor, curLine, curLine + count);
            return this.finishOperator(op, editor, true);
        }
        if (key === "k") {
            await this.selectLineRange(editor, curLine - count, curLine);
            return this.finishOperator(op, editor, true);
        }
        const selectCmd = SELECT_MOTIONS[key];
        if (!selectCmd)
            return; // unsupported motion => cancel
        await this.repeat(selectCmd, count);
        await this.finishOperator(op, editor, false);
    }
    async finishOperator(op, editor, linewise) {
        const sel = editor.selection;
        this.register = { text: editor.document.getText(sel), linewise };
        if (op === "y") {
            await vscode.env.clipboard.writeText(this.register.text);
            // collapse to start of the yank
            const p = sel.start;
            editor.selection = new vscode.Selection(p, p);
            return;
        }
        // d or c => delete the selection.
        await editor.edit((b) => b.delete(sel));
        if (op === "c") {
            this.setMode("insert");
        }
    }
    // ---- VISUAL mode ----------------------------------------------------
    async handleVisualKey(key, editor) {
        const count = this.getCount();
        switch (key) {
            case "h":
            case "l":
            case "j":
            case "k":
            case "w":
            case "b":
            case "e":
            case "0":
            case "^":
            case "$":
                if (this.mode === "visual-line" && (key === "j" || key === "k")) {
                    return this.repeat(SELECT_MOTIONS[key], count);
                }
                return this.repeat(SELECT_MOTIONS[key], count);
            case "G":
                return vscode.commands.executeCommand("cursorBottomSelect");
            case "g":
                this.awaitingChar = { kind: "gVisual", operator: null };
                return;
            case "i":
            case "a":
                this.awaitingChar = { kind: "textobjVisual", operator: null, variant: key };
                return;
            case "d":
            case "x":
                this.register = { text: editor.document.getText(editor.selection), linewise: this.mode === "visual-line" };
                await editor.edit((b) => b.delete(editor.selection));
                return this.setMode("normal");
            case "y":
                this.register = { text: editor.document.getText(editor.selection), linewise: this.mode === "visual-line" };
                await vscode.env.clipboard.writeText(this.register.text);
                editor.selection = new vscode.Selection(editor.selection.start, editor.selection.start);
                return this.setMode("normal");
            case "c":
            case "s":
                this.register = { text: editor.document.getText(editor.selection), linewise: this.mode === "visual-line" };
                await editor.edit((b) => b.delete(editor.selection));
                return this.setMode("insert");
            case "v":
                return this.setMode(this.mode === "visual" ? "normal" : "visual");
            case "V":
                await this.selectCurrentLine(editor);
                return this.setMode("visual-line");
            default:
                return;
        }
    }
    // ---- editing helpers ------------------------------------------------
    async deleteChars(editor, count) {
        const sel = editor.selection.active;
        const line = editor.document.lineAt(sel.line);
        const end = new vscode.Position(sel.line, Math.min(sel.character + count, line.text.length));
        const range = new vscode.Range(sel, end);
        this.register = { text: editor.document.getText(range), linewise: false };
        await vscode.env.clipboard.writeText(this.register.text);
        await editor.edit((b) => b.delete(range));
    }
    async deleteToLineEnd(editor, thenInsert) {
        const sel = editor.selection.active;
        const line = editor.document.lineAt(sel.line);
        const range = new vscode.Range(sel, line.range.end);
        this.register = { text: editor.document.getText(range), linewise: false };
        await editor.edit((b) => b.delete(range));
        if (thenInsert)
            this.setMode("insert");
    }
    async paste(editor, after) {
        const reg = this.register.text ? this.register : { text: await vscode.env.clipboard.readText(), linewise: false };
        if (!reg.text)
            return;
        const pos = editor.selection.active;
        if (reg.linewise) {
            const insertLine = after ? pos.line + 1 : pos.line;
            const text = reg.text.endsWith("\n") ? reg.text : reg.text + "\n";
            const insertPos = new vscode.Position(insertLine, 0);
            await editor.edit((b) => b.insert(insertPos, text));
            const p = new vscode.Position(insertLine, 0);
            editor.selection = new vscode.Selection(p, p);
        }
        else {
            const insertPos = after ? pos.translate(0, 1) : pos;
            const safePos = insertPos.character > editor.document.lineAt(pos.line).text.length ? pos : insertPos;
            await editor.edit((b) => b.insert(safePos, reg.text));
        }
    }
    async selectCurrentLine(editor) {
        const line = editor.selection.active.line;
        const start = new vscode.Position(line, 0);
        const end = editor.document.lineAt(line).range.end;
        editor.selection = new vscode.Selection(start, end);
    }
    // Select whole lines from `a` to `b` inclusive (incl. trailing newline).
    async selectLineRange(editor, a, b) {
        const last = editor.document.lineCount - 1;
        const startLine = Math.max(0, Math.min(a, b));
        const endLine = Math.min(last, Math.max(a, b));
        const start = new vscode.Position(startLine, 0);
        let end;
        if (endLine + 1 <= last) {
            end = new vscode.Position(endLine + 1, 0); // include trailing newline
        }
        else {
            end = editor.document.lineAt(endLine).range.end;
        }
        editor.selection = new vscode.Selection(start, end);
    }
    // ---- text objects (iw, aw, i", a(, i{, ...) -------------------------
    // Compute the range for a text object at the cursor. `variant` is "i"
    // (inner) or "a" (a/around, includes the delimiters/trailing space).
    computeTextObject(editor, variant, obj) {
        const doc = editor.document;
        const pos = editor.selection.active;
        if (obj === "w" || obj === "W") {
            let range = doc.getWordRangeAtPosition(pos);
            if (!range)
                return null;
            if (variant === "a") {
                // `aw` also swallows trailing whitespace on the same line.
                const line = doc.lineAt(range.end.line).text;
                let end = range.end.character;
                while (end < line.length && /\s/.test(line[end]))
                    end++;
                range = new vscode.Range(range.start, new vscode.Position(range.end.line, end));
            }
            return range;
        }
        if (QUOTE_CHARS.has(obj)) {
            return this.quoteRange(doc, pos, obj, variant);
        }
        const pair = BRACKET_PAIRS[obj];
        if (pair)
            return this.bracketRange(doc, pos, pair[0], pair[1], variant);
        return null;
    }
    // Quotes live on a single line: find the pair that surrounds the cursor
    // (or, failing that, the next pair to the right — matches Vim).
    quoteRange(doc, pos, q, variant) {
        const line = doc.lineAt(pos.line).text;
        const col = pos.character;
        const idxs = [];
        for (let i = 0; i < line.length; i++) {
            if (line[i] === q)
                idxs.push(i);
        }
        const make = (s, e) => variant === "i"
            ? new vscode.Range(new vscode.Position(pos.line, s + 1), new vscode.Position(pos.line, e))
            : new vscode.Range(new vscode.Position(pos.line, s), new vscode.Position(pos.line, e + 1));
        for (let i = 0; i + 1 < idxs.length; i += 2) {
            if (col >= idxs[i] && col <= idxs[i + 1])
                return make(idxs[i], idxs[i + 1]);
        }
        for (let i = 0; i + 1 < idxs.length; i += 2) {
            if (idxs[i] >= col)
                return make(idxs[i], idxs[i + 1]);
        }
        return null;
    }
    // Brackets can span lines: scan the whole doc with a stack and pick the
    // innermost matched pair that encloses the cursor offset.
    bracketRange(doc, pos, open, close, variant) {
        const text = doc.getText();
        const offset = doc.offsetAt(pos);
        const stack = [];
        let best = null;
        for (let i = 0; i < text.length; i++) {
            if (text[i] === open) {
                stack.push(i);
            }
            else if (text[i] === close) {
                const o = stack.pop();
                if (o === undefined)
                    continue;
                if (o <= offset && offset <= i && (!best || o > best.open)) {
                    best = { open: o, close: i };
                }
            }
        }
        if (!best)
            return null;
        return variant === "i"
            ? new vscode.Range(doc.positionAt(best.open + 1), doc.positionAt(best.close))
            : new vscode.Range(doc.positionAt(best.open), doc.positionAt(best.close + 1));
    }
    // Ctrl+J / Ctrl+K => page down / up. In Visual mode we extend the
    // selection instead of just moving the cursor.
    async page(dir) {
        const select = this.mode === "visual" || this.mode === "visual-line";
        const cmd = dir === "down"
            ? select
                ? "cursorPageDownSelect"
                : "cursorPageDown"
            : select
                ? "cursorPageUpSelect"
                : "cursorPageUp";
        await vscode.commands.executeCommand(cmd);
    }
    async repeat(cmd, count) {
        for (let i = 0; i < count; i++) {
            await vscode.commands.executeCommand(cmd);
        }
    }
    async startSearch() {
        // Lightweight: reuse VSCode's find widget, then n/N navigate matches.
        await vscode.commands.executeCommand("actions.find");
    }
    // ---- mode / UI ------------------------------------------------------
    setMode(mode) {
        this.mode = mode;
        this.pendingOperator = null;
        this.awaitingChar = null;
        vscode.commands.executeCommand("setContext", "myvim.mode", mode);
        this.applyCursorStyle();
        this.updateStatus();
    }
    applyCursorStyle() {
        const editor = vscode.window.activeTextEditor;
        if (!editor)
            return;
        editor.options = {
            ...editor.options,
            cursorStyle: this.mode === "insert" ? vscode.TextEditorCursorStyle.Line : vscode.TextEditorCursorStyle.Block,
        };
    }
    updateStatus() {
        if (!this.enabled) {
            this.statusBar.text = "-- MyVim off --";
            return;
        }
        const label = {
            normal: "NORMAL",
            insert: "INSERT",
            visual: "VISUAL",
            "visual-line": "V-LINE",
        };
        const pend = this.pendingOperator ?? "";
        const cnt = this.count ?? "";
        this.statusBar.text = `-- ${label[this.mode]} --${cnt}${pend ? " " + pend : ""}`;
    }
}
exports.ModalEngine = ModalEngine;
function activate(context) {
    const engine = new ModalEngine(context);
    engine.activate();
}
function deactivate() {
    // no-op
}
//# sourceMappingURL=extension.js.map