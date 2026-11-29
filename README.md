# SAPI: Subscription API

**Use your AI Subscription inference in all your AI apps.**

Website: [sapi.motiontic.com](https://sapi.motiontic.com) · [Docs](https://sapi.motiontic.com/docs/) · [Try the dashboard demo](https://sapi.motiontic.com/demo/)

You already pay for an AI subscription: Claude, ChatGPT, or both. It comes with a usage allowance
of inference, the model reading your prompt and writing the answer. But that inference only works
inside the provider's own apps.

Your other AI apps can't reach it. Coding tools, scripts, agents, notebooks and automations ask for
an API key instead, and an API key is a separate account, billed per token, on top of the
subscription you already pay for.

SAPI connects the two. It runs on your computer and gives your AI apps one address that speaks the
OpenAI and Anthropic APIs. Behind that address, your own subscription answers each request. Point an
app at SAPI, give it a SAPI key, and it runs on the plan you already have. It's built for one
person: your subscriptions, your apps, your computer.

```mermaid
flowchart LR
    A["Your AI apps<br/>scripts, agents, notebooks,<br/>tools built on the OpenAI<br/>or Anthropic API"] -- "OpenAI or Anthropic API,<br/>with a SAPI key" --> S["SAPI on your computer<br/>127.0.0.1:8787<br/>checks the key, budgets and limits"]
    S --> C["Your Claude subscription<br/>through the official claude CLI"]
    S --> G["Your ChatGPT subscription<br/>through Sign in with ChatGPT"]
```

> **Status: early, pre-0.1.** It works from source on macOS, with Claude and ChatGPT, and it was
> checked against real subscriptions. Linux support is built but hasn't been tried on a real Linux
> machine yet. There's no Windows support and no download yet. SAPI handles text, tool calling and
> structured JSON output; images and files get a clear error.

## What you get

- **One subscription for all your AI apps.** SAPI speaks the OpenAI and Anthropic APIs, so it works
  with openai-python and openai-node, the Anthropic Python and TypeScript SDKs, LangChain, the
  Vercel AI SDK, curl, and any app that lets you change its OpenAI or Anthropic base URL.
- **Tool calling and JSON output.** Apps declare tools and JSON schemas as they normally would, with
  either subscription. SAPI never runs a tool: it hands the model's calls back to your app, after
  checking each one against the schema your app declared.
- **One key per app.** Each of your AI apps gets its own key, with optional daily budgets, rate
  limits and a choice of models, so you can see and control what each one does.
- **A dashboard.** How close you are to Claude's usage limits (and when you'll hit them at your
  current pace), which app used what, errors, keys, and alerts when something looks wrong.
- **Kill switches.** Pause Claude, ChatGPT or a single app instantly, from the terminal or the
  dashboard.
- **Private by design.** It runs only on your computer. Prompts and replies are never stored, only
  a log of who called what, when and how many tokens it used. No telemetry.

## Before you start

You need:

- **macOS.** Linux is built but not yet verified on a real machine; see
  [docs/vm-setup.md](docs/vm-setup.md).
- **[Bun](https://bun.sh) 1.3.14 or later.**
- **A Claude subscription that includes Claude Code.** SAPI talks to Claude through the official
  `claude` command-line tool, and setup can install it if it's missing.
- **Optionally, a ChatGPT subscription,** for the `gpt` model.

## Quick start

**1. Get the code and install its dependencies.**

```bash
git clone https://github.com/csakash/sapi.git
cd sapi
bun install --frozen-lockfile
```

**2. Run the guided setup.** It checks your machine, has you approve the Claude sign-in in your
browser, makes a test call, creates your first app key, and installs a background service so SAPI
starts with your computer.

```bash
bun src/cli.ts setup
```

To set up ChatGPT as well, use `bun src/cli.ts setup --providers claude-sub,chatgpt-sub`.

**3. Make the `sapi` command available.** There's no installer yet, so add a shortcut. Run this
from the `sapi` folder; it adds the shortcut to your `~/.zshrc` and loads it now:

```bash
echo "alias sapi='bun $PWD/src/cli.ts'" >> ~/.zshrc && source ~/.zshrc
```

**4. Point your AI apps at SAPI.** Setup ends by printing two lines like these. The key is shown
only once, so keep it somewhere safe.

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=sk-sapi-…
```

Most OpenAI libraries read these two variables on their own. For example, in Python:

```python
from openai import OpenAI

client = OpenAI()  # uses OPENAI_BASE_URL and OPENAI_API_KEY
reply = client.chat.completions.create(
    model="sonnet",
    messages=[{"role": "user", "content": "Say hello in five words."}],
)
print(reply.choices[0].message.content)
```

`sapi connect my-app` prints the same setup for curl, Node, LangChain, the Vercel AI SDK and the
Anthropic SDK. If anything doesn't work, `sapi doctor` checks everything and tells you how to fix
each problem.

## Models

Your app asks for a short name, and SAPI sends the request to the matching model on your
subscription.

| Name | Goes to |
|---|---|
| `haiku`, `sonnet`, `opus` | Claude: the fastest, the balanced and the most capable model |
| `gpt` | ChatGPT: a model your plan offers, picked during setup |
| `auto` | `sonnet`, until Claude's 5-hour or weekly usage passes 90%, then `gpt` |

You can rename or add names in `~/.config/sapi/config.toml`. `GET /v1/models` lists the names a key
may use.

## Endpoints

| Endpoint | Speaks | Base URL to give your SDK |
|---|---|---|
| `/v1/chat/completions` | OpenAI Chat Completions | `http://127.0.0.1:8787/v1` |
| `/v1/responses` | OpenAI Responses (each request stands alone: no stored conversations) | `http://127.0.0.1:8787/v1` |
| `/v1/messages` | Anthropic Messages | `http://127.0.0.1:8787` (the Anthropic SDKs add `/v1` themselves) |
| `/v1/models` | The model names your key can use | `http://127.0.0.1:8787/v1` |

Streaming works on all three. Every request needs a SAPI key, sent as `Authorization: Bearer …`
or `x-api-key`.

## Everyday commands

| Command | What it does |
|---|---|
| `sapi status` | Is it running, is Claude signed in, how many apps and alerts |
| `sapi doctor` | Checks everything; each problem comes with its fix |
| `sapi dashboard` | Opens the dashboard in your browser, already signed in |
| `sapi alerts` | Lists anything unusual from the last 7 days |
| `sapi clients add my-app` | Makes a key for a new app (shown once); add `--requests-per-day 100` and similar for budgets |
| `sapi clients list` / `rotate` / `disable` | Lists keys (by prefix only), replaces a key, or turns one off |
| `sapi connect my-app` | Prints setup snippets for that app |
| `sapi pause --provider claude-sub` | Kill switch: stops running requests and refuses new ones (`sapi resume --provider claude-sub` undoes it; `--client my-app` pauses one app) |
| `sapi stop` / `sapi start` | Stops or starts the background service |
| `sapi uninstall --purge` | Removes the service, keys, logs and SAPI's Claude sign-in |

`sapi --help` lists every command and option.

## The dashboard

`sapi dashboard` opens it in your browser, signed in with a link that works once. It shows:

- **Overview:** Claude's usage limits and when you're likely to hit them at your current pace
  (ChatGPT doesn't report its limits, so it shows only whether one was hit), requests and tokens
  over time, errors, and live requests.
- **Requests:** a searchable log, with the details of each request (never its content).
- **Clients:** your app keys, their budgets, and buttons to add, rotate or turn off keys.
- **Providers & security:** kill switches, security checks, alerts, and what SAPI's processes tried
  to connect to.

More in [docs/dashboard.md](docs/dashboard.md).

## Check that everything works

[examples/](examples/README.md) has one small program per supported SDK. Each makes a few tiny
calls with your key and prints PASS or FAIL. Install the SDKs they use as that page shows, then:

```bash
examples/run.sh
```

## Use it fairly

- **One person, their own subscriptions.** SAPI is for your own use on your own computer. Don't
  share it, host it for others, or send other people's requests through your subscription.
  Anthropic's terms forbid routing requests through subscription credentials on behalf of other
  users.
- **Read the providers' terms yourself.** Anthropic's terms don't mention local tools like this
  one. SAPI is designed to stay as close to them as it can: one user, the unmodified official
  `claude` tool, ordinary use. Decide for yourself whether your use fits your plan's terms.
- **Your plan's limits still apply.** SAPI uses the same usage allowance as the Claude and ChatGPT
  apps. The dashboard shows how much is left.

SAPI is an independent project, not affiliated with Anthropic or OpenAI. Their names describe
compatibility only.

## Privacy and security

- **Only your computer can reach it.** SAPI listens on `127.0.0.1`, every app needs its own key,
  and web pages can't call it.
- **Your sign-ins stay out of SAPI's hands.** You sign in to Claude inside the official `claude`
  tool, in a profile only SAPI uses, and SAPI never reads, stores or forwards that login. The
  ChatGPT sign-in is kept in your system's keychain (or a private file where there isn't one).
- **Nothing is stored or sent anywhere else.** No prompts or replies are kept, only metadata. There
  is no telemetry, and SAPI never phones home.
- **Claude runs in a sandbox.** Each request runs the `claude` tool with an empty working folder, a
  minimal environment, no tools and no plugins, and it can only reach Anthropic's servers.

SAPI is built to the [ARI-42](ARI42.md) security requirements for AI software, and `bun run ci`
checks them. To report a vulnerability, see [SECURITY.md](SECURITY.md); please don't open a public
issue.

## Status and roadmap

- **Done:** Claude and ChatGPT as providers, the three API formats, guided setup and a background
  service, budgets and kill switches, the dashboard with limits and alerts, and tool calling and
  structured JSON output.
- **Next:** published downloads (the 0.1 release).

Notes from each phase, including what has and hasn't been verified:
[0](docs/phase0-findings.md), [1](docs/phase1-notes.md), [2](docs/phase2-notes.md),
[3](docs/phase3-notes.md), [4](docs/phase4-notes.md) and [5](docs/phase5-notes.md). How each provider works:
[Claude](docs/providers/claude-sub.md), [ChatGPT](docs/providers/chatgpt-sub.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Development needs Bun 1.3.14 or the dev container in
`.devcontainer/`. Before you push, run:

```bash
bun install --frozen-lockfile
bun run ci
```

To check the whole path against your own subscription, `scripts/e2e/real-claude.ts` and
`scripts/e2e/real-chatgpt.ts` make a few tiny real calls; see the comments at the top of each.

## License

[Apache-2.0](LICENSE).
