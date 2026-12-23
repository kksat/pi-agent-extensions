# pi-agent-extensions

A collection of custom [pi](https://pi.dev) packages, each installable separately.

## Packages

| Package | Description |
|---|---|
| [`packages/worktree`](./packages/worktree) | Manage git worktrees with tmux-integrated pi agents |
| [`packages/worktree-rex`](./packages/worktree-rex) | The same worktree workflow with Rex tabs instead of tmux |
| [`packages/terminal`](./packages/terminal) | Embedded PTY terminal pane toggled with Ctrl+/ |
| [`packages/vim`](./packages/vim) | Full-featured Vim modal editing for the prompt editor |
| [`packages/calm`](./packages/calm) | Calm mode: conversation-only transcript presentation with an animated working boat |
| [`packages/cmux-notify`](./packages/cmux-notify) | Notify cmux when a turn settles and the user needs to act |
| [`packages/tmux-attention`](./packages/tmux-attention) | Mark tmux window names when Pi needs attention; clear on selection or focus |
| [`packages/review-nvim`](./packages/review-nvim) | Send review comments from nvim to pi's input box — a Neovim companion to the terminal package |
| [`packages/tokens-per-minute`](./packages/tokens-per-minute) | Show tokens per minute in the bottom status bar |
| [`packages/conversation-editor`](./packages/conversation-editor) | Open the whole conversation in an external editor (ctrl+alt+g) |
| [`packages/enmaas-thought-signatures`](./packages/enmaas-thought-signatures) | Replay Google thought signatures for Gemini models on EnMaaS's OpenAI-compatible gateway |
| [`packages/pr-watch`](./packages/pr-watch) | PR lifecycle helpers (`/pr create|merge|wip|ready|rebase`) and PR watching on a systemd user timer that launches per-PR pi review agents |

## Install

Clone the repo once, then install any package by its local path:

```bash
git clone https://github.com/kksat/pi-agent-extensions.git ~/dev/pi-agent-extensions

pi install ~/dev/pi-agent-extensions/packages/worktree
pi install ~/dev/pi-agent-extensions/packages/terminal
pi install ~/dev/pi-agent-extensions/packages/vim
pi install ~/dev/pi-agent-extensions/packages/calm
pi install ~/dev/pi-agent-extensions/packages/cmux-notify
pi install ~/dev/pi-agent-extensions/packages/tmux-attention
pi install ~/dev/pi-agent-extensions/packages/tokens-per-minute
pi install ~/dev/pi-agent-extensions/packages/conversation-editor
pi install ~/dev/pi-agent-extensions/packages/enmaas-thought-signatures
pi install ~/dev/pi-agent-extensions/packages/pr-watch
```

To use Rex instead of tmux, install `packages/worktree-rex` in place of
`packages/worktree`. Don't enable both: they register the same commands and
tools. See the [worktree-rex installation guide](./packages/worktree-rex/README.md#install).

`packages/review-nvim` is a Neovim plugin, not a pi package — it is installed
with lazy.nvim from the checkout instead of `pi install`. See its
[README](./packages/review-nvim).

Local path installs are not copied — edits to the files take effect on the next pi start (or `/reload`).

Try without installing:

```bash
pi -e ~/dev/pi-agent-extensions/packages/worktree
```
