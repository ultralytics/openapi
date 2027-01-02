# AGENTS.md

This repository turns any OpenAPI contract into a documentation site and a typed Python SDK.

## Core Principles

**Delete > Replace > Add.** The best change removes code, the next best edits what exists, and new code is the last resort, because every line kept costs review, maintenance and runtime. Duplicated code, and work spent improving code that should not exist, are our most common failures. Apply these to code you write and to code you review:

1. **Question it first.** Reason from first principles, not from the code or request as given: what real problem does this solve, and what breaks without it? Never optimize, extend or fix something that should not exist. When it solves no real problem for anyone, outside users included, delete it if it is in scope, otherwise say so before building on it.
2. **Deduplicate: modify existing code before adding new code.** Most duplication is new code written where existing code should have changed. Before adding a function, component, route, setting, workflow or file, search the whole repository for code that already does the job or nearly does it. Search for what the code does (the calls, constants, messages and strings it would contain), because a copy rarely has the same name. Then change that code to cover the new case: add a parameter or hook, or extract the shared part and call it from both places. Never copy a function, parent method or component to change one step, and never paste the same block into several places. When you add a shared owner, move every existing copy to it and delete the old code in the same PR. When the same change belongs in two copies, merge them first. Before opening a PR, compare every addition with the rest of the diff and with existing code outside it, and merge any copies. Keep two similar pieces only when they must behave differently, cannot share code, or merging them would leave more code, never because merging them is more work.
3. **Fix causes, not symptoms, without growing the code.** Change the code that causes the problem instead of hiding it behind a guard, flag, retry or `try/except`, or keeping two copies of state in sync. A bug fix should add no net lines of code, not counting docs and comments: correct the faulty lines, or delete what made the bug possible. If it cannot, add the fewest lines that solve it, and be able to say what breaks without each one.
4. **Keep it small: every line must earn its place.** Build the simplest complete solution to the problem at hand: no speculative options, compatibility shims, helpers with one caller, handling for states that cannot occur, or unrelated cleanup. There is no fixed line limit, but the more code a PR adds, not counting docs and comments, the stronger its reason must be for why it cannot be smaller. Add a test only for a high-risk path that existing tests miss.
5. **Keep it fast.** Do not add latency, memory, network calls, bundle size or cost that the result does not need. Look for repeated work, extra requests and queries, and sequential calls that could be batched. When you touch a hot path or claim a speedup, measure the complete operation before and after, and drop an optimization that does not earn its code.
6. **Ship it working.** Keep existing behavior unless removing it is the point of the change and the evidence shows nobody needs it. Run the real changed path, but never against production, remove everything the change leaves unused, and say what you did not verify.

**Review gate: duplication comes first, before looking for bugs.** Take each function, method, component, route, script and block of several lines the diff under review adds, one by one but with the searches batched, and search for its twin as principle 2 describes: in the rest of its file and parent class, elsewhere in the diff, and in the rest of the repository. Report every twin as a blocking finding, with the other copy's `file:line` and the change that leaves one owner, unless the code shows that a principle 2 exception applies. Then ask whether each addition should exist at all, whether deleting or modifying existing code would have been enough, and whether it makes anything measurably slower than the result needs. Those are blocking findings too, never suggestions. Judge the code, not the PR's title or description: they may be missing, outdated or wrong, and that is never a finding.

**Follow-up reviews finish a review, they do not start it over.** Check that earlier findings are settled, then review everything that changed since the last review as strictly as the first time, including fixes the reviewer asked for. On code that was already reviewed, raise something new only if it is HIGH or CRITICAL. Accept a maintainer's decision, and any rejection that holds up in the code. In every review, give the smallest fix for each finding, preferably one that deletes or changes lines, and never ask for a guard, option, test or abstraction that the problem does not need.

## PR Workflow

Work on a feature branch in a new git worktree (`git fetch origin main && git worktree add --no-track ../<name> -b <branch> origin/main`), because the primary checkout may hold in-flight work. Read your full diff against the Core Principles and fix what you find, then open a PR. Never push to `main` and never force-push. After opening a PR:

1. **Wait for the `actions` check and the review**, then pull. The check pushes an auto-format commit when needed. `UltralyticsAssistant` posts the opening review, except on PRs opened by bots or by that account. Every push runs the check, so a green check does not mean that a review you requested has arrived: look for the review itself.
2. **Handle every finding**, from `UltralyticsAssistant` and from people, suggestions included. Check each one against the code and the Core Principles first, since reviewers can be wrong:
   - **Accept:** fix it at its owner, everywhere it applies, push all fixes together, and reply with the commit.
   - **Reject:** reply with the evidence. Reject a finding whose fix would add code for a case that does not happen.
   - **Do not let fixes grow the PR.** Look first for the fix that deletes or changes code. When a round of fixes adds more code than it removes, ask whether the code that attracts the findings should exist at all.

   Reply in the finding's own thread and resolve it, or in the PR discussion if it has no thread. When you reject a person's finding, leave it for them to resolve. Silence is not an answer: the next review reads those replies.

3. **Request a new review** (`gh pr edit <number> --add-reviewer UltralyticsAssistant`) once your fixes are pushed, your replies are posted and the `actions` check for that push has finished, because a push does not start one. Then repeat from step 1. Skip it on that account's own PRs, when its last review left nothing blocking open on the live head, or when no commit or reply followed that review. Make **at most 3 requests per PR**, counting everyone's. Never flip code back and forth between findings: keep the version that fits the Core Principles and say why in the thread. Handle the last requested review like the others, then stop requesting. If a serious finding is still open, the approach is usually wrong: reconsider the change from principle 1, and comment on the PR with what is open and what you recommend, for a maintainer to decide.
4. **Read the full diff once more** against the Core Principles, or have a fresh agent do it when the automated review failed or did not run. Call the PR ready, or merge it, only when that read is clean on the live head, checks pass, every finding is answered, and no serious finding or person's objection is open.
5. **Share the branch.** Bots and people push to it too: `git pull --rebase` before pushing, and never reset or revert commits you did not author.
6. **Clean up after the merge:** remove the PR's worktree and branch, and fast-forward local `main` if nobody is working in it.

## A merge is a release

Consumers take this repository's `main`, without a version or tag, so every merge reaches them at once:

- **`ultralytics/sdk`** is generated from it. Its CI regenerates on every push to its `main` and every night, and merges the difference by itself when the checks pass, so nobody reviews a changed SDK after you merge here. Open PRs there fail until they are regenerated. Say in your PR what changes in the generated SDK, or that nothing does.
- **Ultralytics Platform** imports `lib/openapi.ts`, as `@ultralytics/openapi/openapi`, in server and browser code. Keep that file free of imports and of Node and Bun APIs. Removing or renaming an export breaks the Platform build, even when nothing here calls it, as with `addPythonCodeSamples`.
- **Everything in `dependencies`** is installed by consumers of the package. A consumer with a minimum release age cannot install a range that only a release from the last few days satisfies (#86).

Nothing here needs a version bump. The contract's `info.version` is the SDK's version, and a generator fix ships with the next one: see the `AGENTS.md` of [`ultralytics/sdk`](https://github.com/ultralytics/sdk).

## Product boundary

This is a standalone, general-purpose product, like Stainless or Scalar. Other companies must be able to use it for their own APIs without inheriting anything from Ultralytics.

- Keep Ultralytics endpoints, credentials, file locations, business rules and dependencies out of the code and its defaults. Making them configurable does not make them generic: an option to read saved keys from a settings file (#47) was removed again (#48).
- What one consumer needs goes in a file that consumer owns, which an optional key includes in the package: `python.authProvider`, `python.hooksProvider` or `python.cli`. Without the key, the output stays the same.
- `ultralytics/sdk` does not use every option. `python.version`, for example, is for other APIs.

## Decisions

- **Support what a real contract uses.** OpenAPI has endless edge cases. Following them in review added about 1,900 lines in #32, and #42 deleted hundreds again because no real contract needed them. Name the contract that needs a new case. Otherwise reject the finding, or stop generation with a clear error when the SDK would be wrong.
- **Fix an imprecise contract in the contract**, not with a guess in the generator (#44).
- **Method and argument names are the public API of published SDKs.** To rename a method, set `x-sdk-method` on the operation in its contract. A change to the naming rules can rename methods in every SDK.
- **Signatures, type hints and docstrings are read by code.** The SDK's `ul` command builds its arguments and help from them, so keep their format.
- **A write is not repeated by default.** Clients repeat a `POST`, `PUT`, `PATCH` or `DELETE` only after HTTP 429 on a JSON request, or when the caller opts in with `retry_methods` (#51, #53). Anything wider can run an operation twice.
- **`httpx2` is the only HTTP library.** A choice of two (#65) and a move to `requests` (#84) were rejected. The second replaced real async calls with threads and would have broken released `ultralytics` versions.

## Commands

```bash
bun install --frozen-lockfile
bun run generate # the example SDK, in generated/python
bun run typecheck && bun run lint && bun run knip && bun run test && bun run build

# What your change does to a real SDK: on an up-to-date main there is no difference
git clone --depth 1 https://github.com/ultralytics/sdk.git ../sdk-check
OPENAPI_CONFIG=../sdk-check/openapi.config.json bun run generate
diff -r generated/python ../sdk-check/sdk/python
```

- Bun, uv and Python 3.11 or newer are required. Generated code must run on Python 3.11, which CI tests and your local Python may not.
- Most tests compare generated text. When you change how a client behaves, also run the generated client, sync and async, against a local HTTP server.
- The Ruff version is set in `package.json` and `ci.yml` here and in `ci.yml` of `ultralytics/sdk`. Change all of them together, because another version can format the generated SDK differently.

## Conventions

- Change `README.md` and `README.zh-CN.md` together. They are the only documentation of the configuration keys.
- UI components use Base UI, which composes with `render`. The Radix `asChild` prop does not exist here.
- In the documentation site, API keys stay in browser memory: never store them or put them in a copied example.
- This repository is public. Keep private repository names, paths and links out of code, docs and PRs.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
