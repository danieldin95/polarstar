# AGENTS.md

This file defines repository-wide constraints for coding agents.

## Commit messages

- Before creating or amending a commit, read the `update-it` skill and inspect
  the actual patch at `HEAD`. Base the message on that patch, not on memory.
- Write a specific subject that describes the change. Do not use placeholders
  such as `update it`, `update`, or `wip`.
- The subject must be at most 80 UTF-8 bytes, not 80 characters.
- Separate the subject from the body with one blank line.
- Wrap every body line to at most 80 characters. Do not rely on terminal
  wrapping.
- Keep trailers such as `Co-authored-by` at the end, with nothing after them.
- When improving the latest commit message, amend only `HEAD` with
  `git commit --amend`, without adding unrelated staged or unstaged changes.
  Do not push unless the user explicitly asks.
- Before finishing, verify the subject byte length and body line width:

  ```bash
  git log -1 --format=%s | tr -d '\n' | wc -c
  git log -1 --format=%b | awk 'length > 80 {print NR": "length}'
  ```

  macOS `awk` counts bytes, so non-ASCII body text is checked conservatively.

## History rewrites

- Do not rewrite earlier commits unless the user explicitly requests a batch
  history rewrite.
- For an authorized batch rewrite, preserve each commit's tree, parents,
  author, and committer metadata, plus annotated-tag metadata. Keep a backup
  ref first and verify that only the intended messages changed before updating
  branches or tags.
