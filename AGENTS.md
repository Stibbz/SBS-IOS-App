# Instructions for AI agents

See **[CLAUDE.md](CLAUDE.md)** — it is the single source of truth for agent rules in this
repository, whichever tool you are.

The short version, if you read nothing else:

1. **This repository is public and the user's training data, home network and Apple
   account are all adjacent to it.** Never commit personal data. Use synthetic numbers in
   every example, test and screenshot.
2. **The SBS spreadsheets stay out of the repository.** They are free to download from
   Stronger By Science, which is not the same as free for us to mirror — they are still
   Greg Nuckols' copyrighted work. Link to his page instead. The `.gitignore` is a
   whitelist to enforce this — do not `git add -f` around it.
3. **`SBS-PWA/engine.js` implements someone else's training program.** Its `selfTest()`
   must keep passing; wrong numbers mean the user lifts wrong weights.
4. **Dark theme only. Never reachable without the login proxy. No telemetry. No dependencies without a reason.**
