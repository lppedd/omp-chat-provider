<h1 align="center">
  <img src="media/icon.png" width="44" align="absmiddle" alt="">
  OMP Chat Provider
</h1>

<p align="center">
  Use the models of <a href="https://github.com/can1357/oh-my-pi">oh-my-pi</a> (OMP) in VS Code's chat, through an OMP gateway that you run
  yourself.<br>
  Works in both the Local and the Copilot harness. You need no GitHub account and no Copilot subscription.
</p>

<p align="center">
  <a href="#set-up">Set up</a> ·
  <a href="#utility-models">Utility models</a> ·
  <a href="#settings">Settings</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#known-limits">Known limits</a>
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

> [!WARNING]
> **Use entirely at your own risk and discretion.**  
> This extension forwards chats to the OMP gateway, which routes them to your AI subscription accounts, for example over OAuth.
> Accessing subscriptions outside their official apps may violate provider terms and could result in account suspension or permanent ban.

## Features

### Chat and edit with your OMP models

Ask questions, or let an agent read and change your code. You can follow the model's thinking, its answers and the tools it uses live.

VS Code can run a chat in two ways, which it calls harnesses: **Local** and **Copilot**. Your OMP models work in both.

![A chat in which GPT-6.2 Sol has fixed a function and added a test, with the model picker open, next to the changed code](docs/images/chat.png)

### Pick the right model for the job

For each model, you can see how much context it takes, how long its answers can be, whether it understands images, and what it costs. Many
models also let you choose how much effort they put into thinking, and some offer a larger context.

<p align="center">
  <img src="docs/images/modelDetails.png" width="333" alt="The details of GPT-6.2 Sol: limits, abilities and price, with a choice of thinking effort and context size">
</p>

### Check your quotas and connection in the status bar

Hover over **OMP Chat Provider** in the status bar to see how much of each account's limits you have used, and when they reset. If something
needs your attention, you find it there too. If an account has saved resets, run
`omp usage reset` in a terminal. It lists them and says how to use one.

<p align="center">
  <img src="docs/images/quotas.png" width="49%" alt="The quotas of two accounts, shown above the status bar">
  <img src="docs/images/notices.png" width="49%" alt="An error that the OMP gateway can't be reached, shown above the status bar">
</p>

### Let a small model do the small jobs

VS Code also uses models for smaller jobs, such as commit messages and chat titles. You can [pick an OMP model](#utility-models) for these
too.

![The button Generate Commit Message in the Source Control view, with a generated message, next to the change it describes](docs/images/commitMessage.png)

### Find everything in one menu

Click **OMP Chat Provider** in the status bar to open the extension's menu. You can also run its entries from the Command Palette.

<p align="center">
  <img src="docs/images/menu.png" width="594" alt="The extension's menu, connected to a gateway with 10 chat models, with entries for the connection, the token, the models, the quotas, the utility models, the saved thinking and the logs">
</p>

## Set up

You need VS Code 1.151.0 or newer and OMP 19.4.1 or newer.

### 1. Install the extension

In VS Code, open the **Extensions** view, search for **OMP Chat Provider** and choose **Install**.

If your editor can't reach the Marketplace, download the `.vsix` from the
[releases](https://github.com/lppedd/omp-chat-provider/releases) and choose **…** > **Install from VSIX…** in the same view.

### 2. Start the OMP gateway

Skip this step if your gateway is already running. If you aren't signed in to a provider yet, run `omp auth-broker login` first.

1. In a terminal, start OMP's auth broker, which holds your logins:

   ```sh
   omp auth-broker serve
   ```

2. In a second terminal, start the gateway.

   On Windows, in PowerShell:

   ```powershell
   $env:OMP_AUTH_BROKER_URL = "http://127.0.0.1:8765"
   omp auth-gateway serve
   ```

   On Linux and macOS:

   ```sh
   export OMP_AUTH_BROKER_URL=http://127.0.0.1:8765
   omp auth-gateway serve
   ```

3. In a third terminal, get the gateway's token, and copy it:

   ```sh
   omp auth-gateway token
   ```

Keep the first two terminals open while you chat. You can close the third one.

### 3. Connect

1. In VS Code, open the Command Palette and run **OMP Chat Provider: Configure Gateway Connection**.
2. Confirm the address, which is `http://127.0.0.1:4000` by default, and paste the token.
3. Pick an OMP model in the chat's model picker.

### In a remote window

With SSH, WSL or a container, install the extension on the remote machine too. Otherwise, Local chats don't find its models.

`127.0.0.1` then means the remote machine. So run the gateway there, forward its port, or enter another address.

## Utility models

Besides the model you chat with, VS Code uses two more. Run **OMP Chat Provider: Set Utility Models** to pick an OMP model for each:

| Model                   | What VS Code uses it for                                                                                                                                            | How often                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **Utility Small Model** | Commit messages, chat titles, rename suggestions and descriptions of pull requests                                                                                  | Often, so a small, fast model is best             |
| **Utility Model**       | Searching your code by meaning, with **Search with AI** in the Search view, and setting up the debugger when you run a program with `copilot-debug` in the terminal | Rarely, and mostly if you are signed in to GitHub |

<p align="center">
  <img src="docs/images/utilityModels.png" width="594" alt="The list Set Utility Models, with GPT-6 Luna as the Utility Small Model and GPT-6.1 Terra as the Utility Model, and what VS Code uses each for">
</p>

- **If you only want to set one**, set the small one. For a model that isn't set, VS Code by default uses a GitHub Copilot model. If you are
  signed out, it uses none, and Local chats ask you to set the missing one until both are set.
- **To unset a model**, run the command again, pick the same model and choose **Unset Model**, the first entry of the list.
- **If you pick a thinking effort**, Copilot chats also list the utility model in their model picker, as **Utility Model: …**. Don't chat with
  it: once you set another utility model or effort, this one is gone, and the chat no longer answers.
- **If a workspace has its own utility models**, the command shows those, but doesn't change them. VS Code uses them there, except in Copilot
  chats. The command only changes `chat.utilitySmallModel` and `chat.utilityModel` in your user settings.

The summary of a long chat comes from the chat's own model.

## Saved thinking

VS Code doesn't always return the models' thinking, so the extension keeps a copy on your computer. Without it, a model can't see what it was
thinking before its earlier answers:

- In the Copilot harness, after a restart, or if you fork a chat.
- In the Local harness, in Ask mode, after you stopped an answer, or when VS Code summarizes a long chat to make room.

To see how much space the copies take, or to delete them, choose **Check Saved Thinking** in the extension's menu. Your chats stay and go on,
but in the cases above, the models no longer have the deleted thinking.

<p align="center">
  <img src="docs/images/checkSavedThinking.gif" width="800" alt="Manage Provider, run from the Command Palette, opens the menu. After choosing Check Saved Thinking there, a list shows that 38.2 MB are saved, and after choosing to clear it, a message says that the saved thinking was cleared">
</p>

If you haven't used a chat for 30 days, its copy is deleted the next time VS Code starts.

The copies are in the extension's storage folder, `globalStorage/lppedd.omp-chat-provider/replies`. In a remote window, that folder is on the
remote machine, and the command deletes only the copies there.

## Settings

| Setting                                 | What it does                                                                                                                                                                                               |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ompChatProvider.gatewayUrl`            | The address of your gateway. **Configure Gateway Connection** changes it for you                                                                                                                           |
| `ompChatProvider.removeCopilotMentions` | Keeps VS Code from telling the model that it is GitHub Copilot, works in VS Code or must follow Microsoft's content policies, and from asking it to name Copilot as a co-author of commits. Off by default |

## Troubleshooting

### The status bar shows an error

The gateway can't be used. Hover over the status bar item to see why, or run **OMP Chat Provider: Show Logs** for the details.

Once the gateway is running again, the extension connects by itself within 5 minutes. To connect right away, click the item and choose
**Retry Connection**.

### A quota is missing

If all quotas are missing, check that `omp auth-broker serve` is still running. Chats can go on for a while without it, but quotas can't. After
you have started it again, wait 15 seconds, then click the status bar item and choose **Show Quotas**.

If it is running, or if only some quotas are missing, run `omp usage` in a terminal to see what OMP knows. It can't read the quotas of every
provider, and it leaves out accounts whose login has expired.

Quotas also need the gateway's main token, not one from `omp auth-gateway serve --clients`.

### The quotas look old

The tooltip gets new numbers after a chat reply. To get them sooner, click the status bar item and choose **Show Quotas**. OMP keeps the
numbers of each account for about 5 minutes, so even then they can be that old.

If an account says **Not updated since**, OMP couldn't get new numbers from its provider, so you see the last ones. OMP repeats them for up to
24 hours, or leaves the account out sooner, for example if the provider refuses the login.

## Privacy

- **Your chats:** the extension only talks to your gateway, which passes them on to the provider of the model you picked.
- **Your token** is kept in VS Code's secret storage and only sent to the address you entered it for. If you change the address, enter the
  token again.
- **The models' thinking** is saved on your computer. [Saved thinking](#saved-thinking) says why, where, and how to delete it.

## Known limits

- **The extension doesn't start the gateway for you.**
- **If you stop an answer, the model usually doesn't know the last thing it was writing.** This comes from VS Code, not from
  the extension: the Copilot harness always leaves this text out of your next messages, and Local chats usually do. If an error ended the
  answer, Local chats leave it out too, at least until you restart VS Code. Steps with tools that were already finished stay.
- **Sometimes, the model can't see what it was thinking before an earlier answer.** The chat still goes on. You are most likely to meet this:
  - After a restart of VS Code, if an error ended the answer, or if you stopped it in a Local chat.
  - In Ask mode, after a restart of VS Code and until you switch to Agent mode. When VS Code restarts, it changes the text of some answers, and
    the extension then can't recognize them in Ask mode:
    - Answers that name a file of your project.
    - Answers that you got in Agent mode before you switched the chat to Ask mode, if the model wrote something, used a tool and then wrote
      more.
  - In Ask mode, if you open an earlier message, send it again unchanged and get exactly the same answer.
  - In a long Local chat, if you chose **Continue** or **Try Again**, and VS Code then summarized the chat before the answer was finished.
  - In the Copilot harness, if you fork a chat right after an answer during which VS Code summarized it.

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the rules and leads to the documentation for developers.

## Licence

[MIT](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for code from other projects.
