# Contributing

Bug fixes, enhancements and corrections to the documentation are welcome. For a larger change, please open an issue first, so
that the approach can be discussed before you put work into it.

- [docs/architecture.md](docs/architecture.md): how the code is organized, and why it works the way it does. Read the part about
  the area you want to change, because some of it exists only to work around undocumented behaviour of VS Code.
- [docs/testing.md](docs/testing.md): the tests, what they cover, and what to try by hand.
- [docs/knownGaps.md](docs/knownGaps.md): what is missing, and what is known about each point. A good place to find something to
  work on.
- [docs/summaryRequests.md](docs/summaryRequests.md): how Copilot's requests for a summary are treated.
- [docs/tokenCounts.md](docs/tokenCounts.md): which thinking the token estimate counts, and why.
- [docs/updateOmp.md](docs/updateOmp.md): how to test with a newer OMP, and move the project to it.
- [docs/updateVscode.md](docs/updateVscode.md): how to test with a newer VS Code, and move the project to it.
- [docs/updateImageTokens.md](docs/updateImageTokens.md): how to bring the image token formulas up to date with a newer OMP.
- [docs/updateCopilotMentions.md](docs/updateCopilotMentions.md): how to follow VS Code when it changes what its system prompts say about
  Copilot.

## Reporting a bug

Please include the versions of the extension, VS Code and OMP, your operating system, whether the chat ran in the Local or the
Copilot harness, and the output of **OMP Chat Provider: Show Logs**. Remove anything private first, such as host names or the text
of a provider's error message.

If the problem is in a chat, please turn on debug messages before you repeat it: run **OMP Chat Provider: Show Logs**, click the gear icon
in the Output panel and choose **Debug**. VS Code forgets this when it restarts, unless you then choose **Set As Default** in the same
menu. The messages contain no text of your chats.

## Getting started

You need Node.js 22.18 or newer, with npm.

```sh
npm install
npm run check
```

To try a change, press F5 in VS Code. This builds the extension and opens a second window with it. To chat there, you also need a
running OMP gateway, as described in the [README](README.md).

| Command                   | What it does                                                                     |
| ------------------------- | -------------------------------------------------------------------------------- |
| `npm run format:fix`      | Formats everything with Prettier                                                 |
| `npm run lint:fix`        | Corrects blank lines and long objects                                            |
| `npm run check`           | Formatting, lint, types, tests against a mock gateway, and the build             |
| `npm run package`         | Writes the `.vsix`, with minified code                                           |
| `npm run test:gateway`    | Tests against a real OMP gateway, see [docs/testing.md](docs/testing.md)         |
| `npm run test:vscode`     | Tests in a real VS Code, see [docs/testing.md](docs/testing.md)                  |
| `npm run icons`           | Makes `icon.png` and `icons.woff` again, after a change of a drawing in `media/` |
| `npm run capture:prompts` | Compares the system prompts of a VS Code with the sentences that we remove       |
| `npm run compare:omp`     | Compares the image tokens with an OMP release. Needs access to npm               |

## Pull requests

- Run `npm run format:fix` and `npm run check` before every commit. GitHub checks every pull request too, but without a real VS Code.
- Add a test that fails without your change. If the change affects chats, the connection or what VS Code shows, please also run the
  live tests, or say that you couldn't.
- Say what you tried with the real programs and what you only read in source code. Much of this extension depends on undocumented
  behaviour, so the difference matters.
- Correct the documents that your change affects. If you close a gap, remove it from `docs/knownGaps.md`. If users notice the
  change, add a line to `CHANGELOG.md`. Write it for them: what is different now, not how it works inside.
- Never commit tokens, account names or logs with private content.

### Commits

Follow [Conventional Commits](https://www.conventionalcommits.org), without scopes, such as `fix: always show the date of a time`.
In the body, explain the problem and how the change solves it.

Every commit must work by itself: with only that commit checked out, the extension builds, passes its tests and runs in VS Code.
Keep a change and its tests in one commit, and don't add code that nothing uses yet.

### Dependencies and copied code

- `dependencies` lists the packages whose code runs in the extension. esbuild copies them into the bundle, so they also belong in
  `THIRD_PARTY_NOTICES.md`. Tools and types are `devDependencies`.
- The code for image tokens comes from [oh-my-pi](https://github.com/can1357/oh-my-pi), under the MIT licence. Keep its notice in
  `THIRD_PARTY_NOTICES.md`, and add one for any other code you copy.
- ESLint's TypeScript plugin doesn't accept TypeScript 7 yet, so the project stays on 6.0. Before an update, check that
  `typescript-eslint` allows the new version in its `peerDependencies`.

## Code style

Prettier formats everything (`.prettierrc.json`), and ESLint checks most of the rules below (`eslint.config.mjs`).

### Code

- Always use braces for `if`, `else`, `for`, `while` and `do`, even around one line. `prettier-plugin-curly` adds them.
- File names are in camelCase, such as `replyStore.ts`.
- Write object properties in full: `{ prop: prop }`, never `{ prop }`. Destructuring and imports keep their short form.
- Don't destructure an object in a parameter list: `(model) => model.id`, never `({ id }) => id`. Give the parameter a name, and
  destructure it in the body if it is used a lot. Pairs, such as the entries of a map, are fine: `([key, value]) => …`.
- Mark imports that are only used as types: `import type { A }` if all of them are, otherwise `import { type A, b }`.
- Give a parameter with a default value an explicit type too: `param: boolean = false`, never `param = false`.
- An object with several properties that is longer than 60 characters has each property on its own line, because they are easy to
  miss otherwise.
- Put a blank line before and after every `if`, `for`, `while`, `switch` and `try`, and around functions and other declarations that
  span several lines. The first and last statement of a block need none on the outside.
- In a class, private fields come before public ones.
- What a class reads from the settings or from storage has a method, such as `getUrl()`, with a `set…` next to it if it can be
  changed. What the class already holds is a property, such as `models` or `state`.
- Properties of interfaces and types are `readonly`, unless they really change, as in the mock gateway.
- In test files, every test and every hook, such as `beforeEach`, is inside a `describe`. If all tests of a file need the same hooks,
  one `describe` encloses them all.

### Comments

- JSDoc always spans several lines: `/**` and `*/` have their own lines, even around one sentence.
- Comments wrap at 90 columns. A line may have up to 100 if otherwise only the last word of a sentence would go on the next one.
  If only the first word of a sentence fits at the end of a line, it goes on the next one.
- Document every class, method and function that is important or not obvious, in plain words: what it is for and why it works that
  way. Leave out what the name says already. Explain OMP's protocol and VS Code's undocumented behaviour in as much detail as
  needed, because neither is documented elsewhere.
- Document a property of an interface or type right above the property, not in a list above the interface: VS Code then shows it
  wherever the property is used. Obvious names, such as `width`, need no comment. What concerns several properties together, or the
  variants of a type as in `WireMessage`, stays above the interface.
- A method that can throw something its callers should know about says so with `@throws`.
- The comment of a duration in milliseconds also says it in seconds, minutes, hours or days.
