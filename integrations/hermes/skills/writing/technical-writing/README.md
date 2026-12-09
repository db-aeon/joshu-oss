# Skill technical-writing

This skill helps an AI agent write reports and other long technical documents, such as design documents, proposals, tutorials, postmortems, and memos. The agent first checks the brief, then builds an outline and waits for your approval. After that, it writes four drafts, has a fresh agent read the second draft cold, and checks the result against 16 rules before it gives you the document.

The skill builds on three sources:

- *The Pyramid Principle* by Barbara Minto, for the structure of the document.
- Google Technical Writing One and Two, for clear sentences, lists, and paragraphs.
- [`blader/humanizer`](https://github.com/blader/humanizer), for a last pass that removes the patterns that make text sound machine-written.

Joshu boxes use this skill, and you can install it in your own agent harness.

## Install

With the [`skills`](https://github.com/vercel-labs/skills) command-line tool, install the skill from its folder in `joshu-oss`:

```bash
npx skills add https://github.com/db-aeon/joshu-oss/tree/main/integrations/hermes/skills/writing/technical-writing
```

Add `-g` to install the skill for your user instead of the current project, and `-a <agent>` to choose the agent, for example `-a claude-code`.

You can also copy the folder by hand. Copy the whole folder `technical-writing`, with `references/`, into the skill folder of your harness:

| Harness | Skill folder |
|---------|--------------|
| Claude Code | `~/.claude/skills/` for all projects, or `.claude/skills/` in one project |
| Hermes | `~/.hermes/skills/` |
| Another harness | The folder where the harness looks for `SKILL.md` files |

Then start a new session, so the harness reads the skill.

## Skills that work well with this skill

The skill works alone. It uses these skills when you install them too:

- [`diagram-design`](https://github.com/cathrynlavery/diagram-design) draws each diagram as HTML with inline SVG and checks the layout. Without it, the skill draws diagrams in Mermaid. Install it with `npx skills add cathrynlavery/diagram-design`.
- `plain-writing`, in `.claude/skills/plain-writing/` of `joshu-oss`, is for all writing that is not a report, such as emails and commit messages.

## What the skill needs

- A tool that starts a subagent, for the cold read. Without one, the skill runs the cold read in the same session and says so in its process log.
- Web access, to read the newest version of the humanizer guide. Without it, the skill uses its local copy in `references/humanizer.md`.

The block `metadata.joshu` in the front matter of `SKILL.md` and the file `harness-checks.json` are for Joshu boxes only, where the skill runs in the skill harness pi with step checks. Other agent harnesses ignore them.

## Licenses

| File | License |
|------|---------|
| `SKILL.md`, `README.md`, `harness-checks.json` | AGPL-3.0, like the rest of `joshu-oss` |
| `references/technical-writing-guide.md`, Part I | A summary of *The Pyramid Principle*, published here with permission |
| `references/technical-writing-guide.md`, Parts II and III | From Google Technical Writing One and Two, under the Creative Commons Attribution 4.0 License. Code samples are under the Apache 2.0 License. |
| `references/humanizer.md` | A copy of `blader/humanizer`, under the MIT License. The license text is at the end of the file. |
