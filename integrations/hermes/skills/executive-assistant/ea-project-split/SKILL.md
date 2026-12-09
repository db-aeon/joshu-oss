---
name: ea-project-split
description: Split a project over the size limit into child projects.
metadata:
  hermes:
    category: executive-assistant
    version: "1.0.0"
---

# EA project split — split one large project

Joshu preloads this skill on each split task (`kind: project_split`, board `project-<slug>`). The proactive tick queues a split task when `about.md` or `todo.md` of a project is larger than the project size limit. The body of the split task names the project slug, the size of both files in bytes, and the limit.

This skill is preloaded, so do **not** call `skill_view('ea-project-split')`. For the rules of the project files, links, and project matching, read sections "Project files", "Link discipline (required)", and "Canonical project matching" with `skill_view('ea-mail-track')`.

## Goal

When you finish, these things are true:

- `about.md` and `todo.md` of the parent project are each smaller than the project size limit.
- Each child project has its own `about.md`, `todo.md`, and journal, and its `about.md` names the parent project.
- The `about.md` of the parent project lists each child project.
- No text is lost. Text that leaves `about.md` or `todo.md` goes into a journal entry.

## Steps

1. **Read the parent project.** Read `Projects/<slug>/about.md`, `todo.md`, and the `journal_YYYY-MM-DD.md` files of the last 14 days. A file can be very large: read it in parts with `head`, `sed -n`, or `grep`, and do not print a whole file over 100,000 bytes at once.
2. **Choose the groups of work.** Look for the natural groups in the threads and tasks: a role, a client, a deal, a property, or a workstream. You decide the groups. Make few child projects, each with enough work for its own outcome, usually 2 to 6. Work that fits no group stays in the parent project.
3. **Check for existing projects.** Before you make a child project, look for a project that already covers the group (section "Canonical project matching" of `ea-mail-track`). Move the work into that project instead of making a second one.
4. **Make each child project.** Copy `Projects/_template/` to `Projects/<child slug>/`. Use a short, plain slug that starts with the subject of the parent when that helps, for example `hiring-lead-data-scientist` for a hiring project. Then write:
   - `about.md`: the title, the outcome of the group, `status: active`, urgency and importance from the parent, the line `Parent project: [<parent title>](../<slug>/about.md)`, and the "Active threads" list of the group with one short line for each thread.
   - `todo.md`: the rows of the group, moved from the parent `todo.md` without changes to their text.
   - `journal_<today>.md`: an entry "Split from project <slug>" with the long text about the group that you take out of the parent `about.md` and `todo.md`. Keep the text as it was, so that the owner can still read the history.
5. **Rewrite the parent project.** The parent `about.md` keeps its frontmatter, its outcome, a section "Child projects" with one line and a link for each child project, and one short line for each thread that stays. The parent `todo.md` keeps only the rows that stay. Move the long text that leaves the parent into the journal entry of the child project that it belongs to. When the text belongs to no child project, put it into the parent journal entry of step 6.
6. **Write the parent journal.** Add an entry "Project split" to `Projects/<slug>/journal_<today>.md` that lists each child project and how many threads and rows moved into it.
7. **Check the sizes.** Run `wc -c` on the parent `about.md` and `todo.md`. When a file is still over the limit, move more of the oldest closed threads and done rows into journal entries, and check again.
8. **Finish the split task.** Complete the split task with `kanban_complete` and a summary that names the child projects and the new sizes of the parent files.

## Rules

- **Start with old and closed work.** When the project is too large to finish in one run, first move the oldest closed threads and done rows. A split that stops early still makes the parent smaller, and the proactive tick queues a new split task after 7 days when the parent is still over the limit.
- **Do not touch open tracks.** Do not move, complete, block, or edit a Kanban task of board `project-<slug>` other than the split task. Open tracks keep working on the parent board.
- **Do not message the owner.** A project split is housekeeping. The parent `about.md` and its journal show the owner what changed.
- **Do not delete text.** Move text into a journal entry instead. The git history of the owner Desktop also keeps the old files.
- **Do not paste mail bodies.** Keep the `joshu://` links as they are (section "Link discipline (required)" of `ea-mail-track`).
- **Do not split a child project in the same run.** A child project that is still large gets its own split task later.
