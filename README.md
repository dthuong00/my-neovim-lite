# My Vim Lite

A tiny, fast modal-editing (Vim-like) extension for VSCode. **No Neovim process** — it
works entirely by intercepting the editor's `type` command and reusing VSCode's own cursor
commands. That's why it starts instantly and has none of the roundtrip latency of
`vscode-neovim`.

## How it works (and why it won't clash with your keybindings)

Normal/Visual-mode keys (`h j k l w b e d y c ...`) are **not** registered as keybindings.
They are captured by a `type` interceptor that only runs when you're *not* in Insert mode.
So none of these letters appear in `keybindings.json` and they cannot collide with your
existing bindings. Only **two** real keybindings are contributed:

| Key      | Command        | When |
|----------|----------------|------|
| `Escape` | `myvim.escape` | editor focused, myvim active, no widget open |
| `Ctrl+R` | `myvim.redo`   | editor focused, not in Insert mode |

## Supported commands

**Modes**
- `Esc` → Normal mode (moves cursor 1 left, like Vim)
- `i a I A o O` → Insert mode
- `v` charwise Visual, `V` linewise Visual

**Motion** (support a count prefix, e.g. `5j`)
- `h j k l`, `w b e`, `0 ^ $`, `gg`, `G`
- `f{c} F{c} t{c} T{c}` find char in line, `;` repeat last find
- `%` jump to matching bracket
- `/` open find, `n` / `N` next / prev match

**Operators** (combine with a motion or double them)
- `d` delete, `c` change, `y` yank → e.g. `dd cc yy dw cw yw d$ dj 3dd`
- `x` delete char, `s` substitute char, `D` / `C` delete/change to line end
- `p` / `P` paste after / before (linewise aware)
- `u` undo, `Ctrl+R` redo
- `r{c}` replace char

**Text objects** (combine with an operator, or use in Visual mode)
- `iw` / `aw` inner / a word (`aw` also takes trailing whitespace)
- `i( i) ib`, `i{ i} iB`, `i[ i]`, `i< i>` inner brackets; `a…` includes the brackets
- `i" i' i\`` inner quotes; `a…` includes the quotes
- e.g. `ciw` change word, `di(` delete inside parens, `ya"` yank a quoted string, `vi{` select inside braces

**Visual mode**: motions extend the selection; `d`/`x`, `y`, `c`/`s` operate on it.

**Navigation**: `Ctrl+J` / `Ctrl+K` page down / up (extends the selection in Visual mode).

## Settings

- `myvim.enabled` (default `true`) — master switch.
- `myvim.startInInsertMode` (default `false`) — start editors in Insert mode.

Command **`My Vim: Toggle enabled`** flips it at runtime.

## Install locally

1. `npm install && npm run compile`
2. Copy or symlink this folder into your VSCode extensions dir:
   `%USERPROFILE%\.vscode\extensions\my-vim-lite`
   then reload VSCode. (Or run/debug it with `F5` from this folder.)
3. **Disable the `vscode-neovim` extension** — both extensions register the `type`
   command and only one can win.

## Known limitations (it's intentionally lightweight)

- Linewise Visual (`V`) selects lines charwise under the hood; fine for most edits.
- No macros, marks, registers-by-name, text objects (`iw`/`ip`), or `.` repeat.
- `/` uses VSCode's find widget rather than a Vim command line.
