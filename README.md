<div align="center">

<img src="assets/Mascot.png" alt="Vapecode mascot" width="96" />

# Vapecode

**Your AI coding assistant in the terminal.**

Chat with it, let it edit files and run commands, and pick any model you like.
Works on macOS, Linux, and Windows.

<sub>An independent project — not affiliated with Anthropic.</sub>

[![Release](https://img.shields.io/github/v/release/bayusetiawan42/vapecode?label=release)](https://github.com/bayusetiawan42/vapecode/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

<img src="assets/preview.png" alt="Vapecode in action" width="880" />

</div>

---

## 🚀 Get started in 1 minute

**1. Install** — copy, paste, done:

```sh
# macOS / Linux
curl -fsSL https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://github.com/bayusetiawan42/vapecode/releases/latest/download/install.ps1 | iex
```

**2. Run it**

```sh
vapecode
```

**3. Start chatting** — type what you want in plain language:

```
> fix the failing tests in src/api/
> explain what this function does
> add a dark-mode toggle to the settings page
```

That's it. Vapecode reads your project, suggests changes, and asks before running anything sensitive.

> 💡 **Windows:** reopen your terminal after installing so `vapecode` is found.

---

## ✨ What it can do

| | |
|---|---|
| 💬 **Chat & code** | Ask questions, edit files, run terminal commands — all from one window. |
| 🤖 **Any model** | Anthropic, OpenAI, Google, OpenRouter, DeepSeek, OpenCode, or your own endpoint. Switch anytime with `/model`. |
| 🔍 **Searches the web** | Built-in web search on every model. |
| ✅ **You stay in control** | Approve each action, or relax with `Shift+Tab`. Nothing runs without your say-so. |
| 🧩 **Works in parallel** | Hand big jobs to sub-agents and keep working on the rest. |

---

## 🎮 Everyday commands

| Type this | What happens |
|---|---|
| `/model` | Pick a different model |
| `/config` | Open settings |
| `/connect` | Sign in to a provider |
| `/disconnect` | Sign out |
| `/yolo` | Let it work without asking each time |
| `Shift+Tab` | Switch permission mode |

Prefer the terminal directly?

```sh
vapecode -p "fix the tests"                          # one quick job, no chat window
vapecode -p "review this" --model openai/gpt-5       # pick a model for this job
vapecode update                                      # get the latest version
```

---

## 🔑 Connecting a model provider

You have two easy options — pick whichever fits:

1. **Sign in once** — run `/connect` inside Vapecode and follow the short browser flow.
2. **Use your own API key** — set it in your environment or in `opencode.json`:

```jsonc
{
  "provider": {
    "openai": { "options": { "apiKey": "sk-..." } }
  }
}
```

Then pick your model with `/model`. Not sure which model to use?
Run `vapecode models list` to browse what's available.

<details>
<summary><b>For the detail-oriented</b> — how the default model is chosen</summary>

<br>

Vapecode picks your model in this order:

1. The `--model provider/model` flag you pass on the command line
2. The `OPENCODE_MODEL` or `VAPECODE_MODEL` environment variable
3. The `"model"` setting in your `opencode.json`
4. A sensible built-in default

</details>

---

## ❓ Common questions

<details>
<summary><b>Is my code sent anywhere?</b></summary>

Only to the provider of the model you selected (for example, OpenAI if you picked an OpenAI model). Vapecode itself doesn't upload your project anywhere else — aside from occasional update and model-list checks.

</details>

<details>
<summary><b>How do I update?</b></summary>

```sh
vapecode update
```

Very old installs (before 0.4.1) can't self-update — just re-run the install command above; it replaces everything in place.

</details>

<details>
<summary><b>How do I uninstall?</b></summary>

Delete the `~/.vapecode` folder and its launcher, then remove `~/.vapecode` from your `PATH`. That's it.

</details>

<details>
<summary><b>Is this made by Anthropic?</b></summary>

No — Vapecode is an independent project and isn't affiliated with Anthropic.

</details>

---

## 🛠️ For developers

<details>
<summary><b>Run from source &amp; build</b></summary>

<br>

You need [Bun 1.5+](https://bun.sh). Then:

```sh
git clone https://github.com/bayusetiawan42/vapecode && cd vapecode
bun install
bun run dev        # run it
```

Build your own copy:

```sh
bun run build:standalone   # single-file bundle → dist/vapecode.mjs
bun run build:native       # native binary → dist/vapecode(.exe)
```

Run the tests (they use local mocks — no network or accounts needed):

```sh
bun run test:bridge     # talking to different providers
bun run test:catalog    # model list sync
bun run test:connect    # sign-in flow
bun run test:providers  # provider routing
bun run test:e2e        # full app, end to end
```

</details>

---

<div align="center">

Released under the [MIT license](LICENSE) · Made with ☕

</div>
