<h1 align="center">
  <img src="media/icon.png" width="44" align="absmiddle" alt="">
  OMP Chat Provider
</h1>

<p align="center">
  Use the models of <a href="https://github.com/can1357/oh-my-pi">oh-my-pi</a> (OMP) in VS Code's chat, through an OMP gateway that you run
  yourself.<br>
  Works in both the Local and the Copilot harness.
</p>

<div align="center">

[![Build status](https://img.shields.io/github/actions/workflow/status/lppedd/omp-chat-provider/ci.yml.svg?branch=main)](https://github.com/lppedd/omp-chat-provider/actions/workflows/ci.yml)
[![VS Code 1.151.0 or newer](https://img.shields.io/badge/vscode-1.151.0_%2B-blue)](https://code.visualstudio.com/updates/v1_151)
[![VS Marketplace](https://vsmarketplacebadges.dev/version-short/lppedd.omp-chat-provider.svg)](https://marketplace.visualstudio.com/items?itemName=lppedd.omp-chat-provider)

</div>

<p align="center">
  <img src="docs/images/modelPicker.png" width="528" alt="The chat panel with the model picker open, showing models from DeepSeek, Google and OpenAI">
</p>

> [!NOTE]
> This is an independent project. It is not made or supported by the authors of OMP.

## No GitHub account needed

You can chat with your OMP models without signing in to GitHub, and without a GitHub Copilot subscription.

## Features

### Chat and edit with your OMP models

Ask questions, or let an agent read and change your code. You can follow the model's thinking, its answers and the tools it uses live.

![A chat in which GPT-6.2 Sol has fixed a function and added a test, with the model picker open, next to the changed code](docs/images/chat.png)

### Pick the right model for the job

For each model, you can see how much context it takes, how long its answers can be, whether it understands images, and what it costs. Many
models also let you choose how much effort they put into thinking, and some offer a larger context.

<p align="center">
  <img src="docs/images/modelDetails.png" width="333" alt="The details of GPT-6.2 Sol: limits, abilities and price, with a choice of thinking effort and context size">
</p>

### Check your quotas and connection in the status bar

Hover over **OMP Chat Provider** in the status bar to see how much of each account's limits you have used, and when they reset. If something
needs your attention, you find it there too.

<p align="center">
  <img src="docs/images/quotas.png" width="49%" alt="The quotas of two accounts, shown above the status bar">
  <img src="docs/images/notices.png" width="49%" alt="An error that the OMP gateway can't be reached, shown above the status bar">
</p>

- **A quota is missing?** OMP can't read the quotas of every provider, and it leaves out accounts whose login has expired. Run `omp usage` in
  a terminal to see what OMP knows. Quotas also need the gateway's main token, not one from `omp auth-gateway serve --clients`.
- **The numbers look old?** The tooltip gets new ones after a chat reply, and when you click the status bar item and choose
  **Show Quotas** or **Refresh Models**. OMP keeps the numbers of each account for about 5 minutes, so even then they can be that old.
  After your last reply, the extension therefore asks once more, about 5 minutes later.
  If an account says **Not updated since**, OMP tried to get new numbers from its provider and failed, so you see the last ones it got. It
  repeats them for up to 24 hours, or leaves the account out sooner, for example if the provider refuses the login.
- **You have saved resets?** Run `omp usage reset` in a terminal to use one.
- **The status bar shows an error?** The gateway can't be used. Hover over the status bar item to see why, or run **OMP Chat Provider: Show Logs**
  for the details. Is the gateway running again? To connect right away, click the item and choose **Retry Connection**, or run
  **OMP Chat Provider: Retry Connection**.

### Let a small model do the small jobs

Besides the model you chat with, VS Code uses two more for smaller jobs. Run **OMP Chat Provider: Set Utility Models** to pick an OMP model
for each:

- **Utility Small Model**: commit messages, chat titles, rename suggestions and descriptions of pull requests. VS Code uses it often, so a
  small, fast model is best.
- **Utility Model**: searching your code by meaning, with **Search with AI** in the Search view, and setting up the debugger when you run a
  program with `copilot-debug` in the terminal. VS Code uses it rarely, and mostly if you are signed in to GitHub.

<p align="center">
  <img src="docs/images/utilityModels.png" width="594" alt="The list Set Utility Models, with GPT-6 Luna as the Utility Small Model and GPT-6.1 Terra as the Utility Model, and what VS Code uses each for">
</p>

If you only want to set one, set the small one. For a model that isn't set, VS Code by default uses a GitHub Copilot model. If you are signed
out, it uses none, and Local chats ask you to set the missing one until both are set. The summary of a long chat comes from the chat's own
model.

The command changes `chat.utilitySmallModel` and `chat.utilityModel` in your VS Code user settings. To unset a model, run it again, pick the
same one and choose **Unset Model**, the first entry of the list. If a workspace has its own settings for these models, the command shows
those, but doesn't change them. VS Code uses them there too, except in Copilot chats, where only your user settings count.

If you pick a thinking effort for a utility model, Copilot chats also list it in their model picker, as **Utility Model: …**. Don't chat with
it: once you set another utility model or effort, this one is gone, and the chat no longer answers.

![The button Generate Commit Message in the Source Control view, with a generated message, next to the change it describes](docs/images/commitMessage.png)

### Find everything in one menu

Click **OMP Chat Provider** in the status bar to open the extension's menu. You can also run its entries from the Command Palette.

<p align="center">
  <img src="docs/images/menu.png" width="594" alt="The extension's menu, connected to a gateway with 10 chat models, with entries for the connection, the token, the models, the quotas, the utility models, the saved thinking and the logs">
</p>

### Check saved thinking

VS Code doesn't always return the models' thinking, so the extension saves a copy. Chats in the Copilot harness need it after a restart,
or if you fork them. Local chats need it in Ask mode, for answers that you stopped, and when VS Code summarizes a long chat to make
room. In the menu, **Check Saved Thinking** shows how much space it takes, and deletes it if you want. Your chats stay.
[Privacy](#privacy) says what the models lose.

<p align="center">
  <img src="docs/images/checkSavedThinking.gif" width="800" alt="Manage Provider, run from the Command Palette, opens the menu. After choosing Check Saved Thinking there, a list shows that 38.2 MB are saved, and after choosing to clear it, a message says that the saved thinking was cleared">
</p>

## Set up

You need VS Code 1.151.0 or newer and OMP 19.1.1 or newer.

### 1. Install the extension

Download the `.vsix` from the [releases](https://github.com/lppedd/omp-chat-provider/releases). In VS Code, open the **Extensions** view and
choose **…** > **Install from VSIX…**

### 2. Start the OMP gateway

Skip this step if your gateway is already running. Otherwise you need three terminals: one for OMP's auth broker, which holds your logins,
one for the gateway, and one to get the gateway's token. Keep the first two open while you chat.

If you aren't signed in to a provider yet, run `omp auth-broker login` first.

#### Windows

In PowerShell, start the broker:

```powershell
omp auth-broker serve
```

In a second PowerShell window, start the gateway:

```powershell
$env:OMP_AUTH_BROKER_URL = "http://127.0.0.1:8765"
omp auth-gateway serve
```

In a third one, get the token:

```powershell
omp auth-gateway token
```

#### Linux and macOS

Start the broker:

```sh
omp auth-broker serve
```

In a second terminal, start the gateway:

```sh
export OMP_AUTH_BROKER_URL=http://127.0.0.1:8765
omp auth-gateway serve
```

In a third one, get the token:

```sh
omp auth-gateway token
```

### 3. Connect

1. Copy the token from the third terminal, which you can then close.
2. In VS Code, open the Command Palette and run **OMP Chat Provider: Configure Gateway Connection**. Confirm the address, which is
   `http://127.0.0.1:4000` by default, and paste the token.
3. Pick an OMP model in the chat's model picker.

### In a remote window

With SSH, WSL or a container, install the extension there too, because VS Code's Local chat only finds models that are offered on the remote
machine. `127.0.0.1` is then the remote machine as well: run the gateway there, forward its port, or enter another address.

## Privacy

- The extension only talks to your gateway, which passes your chats on to the provider of the model you picked.
- Your token is kept in VS Code's secret storage and only sent to the address you entered it for. If you change the address, enter the token
  again.
- The extension keeps a copy of the model's thinking on your computer, so that the model still has it when you continue a chat in the
  Copilot harness after a restart, when a Local chat is in Ask mode, after you stopped an answer there, or when VS Code summarizes a long
  one. If you haven't used a chat for 30 days, this copy is deleted the next time VS Code starts. To see how much space all copies take, or
  to delete them now, run **OMP Chat Provider: Check Saved Thinking**. Either way, the chats themselves stay in VS Code and go on, but in the
  cases above, the model no longer has the deleted thinking. The copies are in the extension's storage folder,
  `globalStorage/lppedd.omp-chat-provider/replies`. In a remote window, that folder is on the remote machine, and the command deletes only
  the copies there.

## Known limits

- The extension doesn't start the gateway for you.
- Sometimes, the model can't see what it was thinking before an earlier answer. It still sees your messages and its answers, and the chat goes
  on. This can happen:
  - if an error ended the answer
  - if you stopped the answer, in the Copilot harness, or in a Local chat after a restart. Sometimes, the model doesn't see such an answer at all
  - in Ask mode, for some answers, for example after a restart, or if you sent a message again and got the same answer
  - rarely, in a long Local chat that VS Code has summarized. If you use `/compact`, the model writes the summary without seeing any
    earlier thinking
  - rarely, after you reopen or fork a chat in the Copilot harness

  Very rarely, the model instead sees its thinking behind another answer with the same text, such as an earlier "Done."

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the rules and leads to the documentation for developers.

## Licence

[MIT](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for code from other projects.
