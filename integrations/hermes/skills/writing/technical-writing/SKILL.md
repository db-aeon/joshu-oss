---
name: technical-writing
description: Write a report, design doc, proposal, memo, or tutorial. Writes or revises clear, logically structured, human-sounding technical documentation using Barbara Minto's Pyramid Principle, Google's Technical Writing One & Two methodology, and live blader/humanizer. Enforces brief pushback, outline approval with locked taxonomies and concept order, multiple distinct drafts, and a fresh-context cold-read critic loop until all checks pass. Use only for reports and other long technical documents (design docs, proposals, tutorials, postmortems, analytical memos); for all other prose, use skill plain-writing when it is installed.
metadata:
  hermes:
    category: writing
    version: "1.0.0"
  joshu:
    harness: pi
    model: openrouter/deepseek/deepseek-v4.1-flash-1017
    tools: [read, write, edit, subagent]
    agents:
      reviewer: openrouter/anthropic/claude-haiku-5.5
---

# Technical Writing Process & Qualification Skill

Use this skill when writing or substantially revising technical whitepapers, design docs, proposals, tutorials, postmortems, or analytical memos.

## Mandatory Context

Read both references before Phase 1, also for a short document: Drafts 2 to 4 and Gates B and C check the text against them. Check them again whenever a rule or edge case is in doubt.

- **Technical writing guide:** [`references/technical-writing-guide.md`](references/technical-writing-guide.md)
  - **Part I (*The Pyramid Principle*):** Top-down structure, Minto's 3 rules, grouping logic (deductive, chronological, structural/MECE, comparative), SCQA, transitions, endings.
  - **Part II (Google Technical Writing One):** Terminology, acronyms, pronouns, active voice, verbs, short sentences, lists/tables, paragraphs, audience, document scope, punctuation, Markdown.
  - **Part III (Google Technical Writing Two):** Self-editing, personas, organizing large documents, progressive disclosure.
- **Humanizer guide (live, with local fallback):** Fetch the latest [`SKILL.md` from `blader/humanizer`](https://raw.githubusercontent.com/blader/humanizer/main/SKILL.md) (via `web_fetch`, `curl`, or `gh api repos/blader/humanizer/contents/SKILL.md`). If offline or the fetch fails, fall back to [`references/humanizer.md`](references/humanizer.md) (MIT License) and note the fallback in the final log.

## Core Execution Rules

1. **Push back on overloaded briefs.** If the user's request packs in conflicting audiences, competing taxonomies, too many jobs, or contradictory length-vs-depth constraints, say so explicitly and propose concrete cuts or splits before outlining. Never silently stuff conflicting goals into one document.
2. **Think and lock before drafting.** Build the Pyramid Outline, Canonical Taxonomy Lock, Concept-Introduction Table, and Locked Closing Beat, then **pause for user approval** before writing Draft 1 (skip the pause only if the user explicitly asked to run end-to-end; a detailed brief, a request for a file, a short document, or the pause rule of another skill is not such a request).
3. **Complete four distinct drafts—with Voice winning the final word.** Draft 1 (Substance) → Draft 2 (Structure, Subtraction & Altitude) → **Fresh-Context Cold-Read Critic** → Draft 3 (Fix Critic Blockers + Sentence Craft & Cadence) → Draft 4 (Final Humanizer & Read-Aloud Energy Pass). Never ship Draft 1, and never run pedantic critic loops *after* the final voice pass.
4. **Subtract, don't compress.** Cut whole dead paragraphs, secondary tangents, and caveats rather than cramming real ideas into dense noun-stacked sentences. In *Slow / Guided Descent* mode, prioritize breathing room and one worked example at a time over shrinking word count. Critic fixes must never grow draft length by more than 5% or add courtroom/statistical disclaimers.
5. **Run a bounded Cold-Read Critic (Hard Cap: Max 2 Passes).** Delegate Phase 4 to a fresh, **source-blind** subagent. Fix **P0 Blockers only** and reject pedantry nits. Never spin past 2 critic passes—if any trade-off remains after Pass 2, stop and surface it to the user.
6. **Do not invent facts.** Flag missing data as `[TBD]` during the checkpoint instead of guessing.
7. **End with the process log.** The reply that delivers the document ends with the Process & Cold-Read Critic Log of Phase 7, so the user can see that each phase ran. The log names Draft 1, Draft 2, Draft 3, and Draft 4, the critic, the second read of the humanizer, and the result of Gates A–D. Leave it out only if the user asked for the document alone.

---

## Process Steps

Keep working drafts internal (or in a scratch file for long docs, named after the document, such as `<doc-slug>-draft-2.md`, so that it does not clash with the drafts of another document) unless the user asks to see them.

### Phase 0: Intake & Brief Stress-Test (Push Back First)

1. Read `references/technical-writing-guide.md` and fetch live `blader/humanizer` (fallback: `references/humanizer.md`).
2. Identify nine inputs from the prompt and source materials:
   - **Primary audience persona:** Role, what they know, what they do not know.
   - **Reader shift (before → after):** Exact change in belief, understanding, or capability.
   - **Reader goal:** What the reader should decide, inspect, or do next.
   - **Scope & explicit non-scope:** What is in and what is deliberately out.
   - **Register:** Choose **Reference / Runbook** (neutral, strictly scannable) or **Narrative / Persuasive Technical** (whitepapers, design docs, CTO memos—grounded, conversational, energetic; overrides `humanizer.md`'s "neutral and plain" default).
   - **Pacing / Descent Mode:** Choose **Compact / Reference Brief** (for readers who already share the mental model and want fast lookup) or **Slow / Guided Descent** (for teaching a system to a smart reader new to the topic: give the high-level mental model its own dedicated section before walking into details, unpack one worked example at a time instead of stacking five into one paragraph, and let length expand naturally for legibility).
   - **Citation & Link Policy:** Choose **Clean narrative** (zero inline slide numbers, links, or source tables—default for approachable guides and explainers), **Endnotes / compact source list** (clean body prose, links parked at the end), or **Inline audit trail** (only when line-level traceability is the job, such as compliance reviews or canonical architecture docs).
   - **Visuals & Diagram Policy:** When inline diagrams are requested and skill `diagram-design` ([`cathrynlavery/diagram-design`](https://github.com/cathrynlavery/diagram-design)) is installed, prefer its custom editorial SVGs over Mermaid—choosing visual types that fit the idea (nested circles, funnels, horizontal bar charts, before/after splits) and recreating core mental-model visuals from source decks where helpful. When skill `diagram-design` is not installed, draw the diagram in Mermaid and skip its checks in Gate C5. Every diagram label must obey the Phase 1 Concept-Introduction Dependency Table. When you embed a `diagram-design` SVG in a prose document, make the figure container as wide as the `viewBox` of the diagram (960px by default), and keep the body text to its own narrower width inside the page. A 960px SVG in a text column of about 780px gets clipped or turns into a scroll pane.
   - **Length & density budget:** Target word count (relaxed in *Slow / Guided Descent* mode) and max 1–2 stats or technical mechanisms per paragraph.
3. **Stress-test the brief for five structural conflicts:**
   - *Competing audiences:* Trying to speak to a non-technical exec and a deep specialist at once.
   - *Competing taxonomies:* Source docs describe the same system with overlapping frameworks (e.g., 3 pillars + 4 stages + 2 ML engines) without one unified backbone.
   - *Too many jobs:* Trying to pitch a market, walk through a product, defend deep architecture, benchmark competitors, and sell a 5-year roadmap in one short piece.
   - *Contradictory constraints:* Asking for "short, breezy, and punchy" while also demanding every stat and engineering detail from 5 source files.
   - *Unproven premises:* Core claims or links missing from the provided evidence.
4. **Push back now if any conflict exists.** Before building a full outline, flag each conflict plainly and propose concrete options (pick one primary audience, retire competing taxonomies, cut or move secondary sections to a companion doc/appendix). Wait for the user's call.

### Phase 1: Plan, Lock & Pause (Mandatory User Checkpoint)

Reference: *Part I* and *Part III (Organizing large documents)*.

Build four concrete planning artifacts and **STOP for user approval** before writing Draft 1:

1. **Story Arc, Thesis Mantra & SCQA:**
   - Choose **Answer-first arc** (memos, proposals, specs) or **Discovery / journey arc** (skeptical readers, postmortems, narratives, tutorials).
   - **Lock a 1-sentence Thesis Mantra** (and, if useful, one concrete anchor hook such as *"every crash starts cold"*). Every section must visibly prove, protect, or advance this thesis—not merely echo its label as a slogan.
   - Draft SCQA (Situation, Complication, Question, Answer) on plain, uncontroversial real-world ground the reader already shares.
   - **Altitude Gradient:** Level 0–1 (Title + SCQA) stays plain and free of internal product taxonomy or Level-3 jargon; Level 2 grounds the reader with an intuitive mental model or concrete walkthrough *before* abstract subsystems; Level 3 introduces deep mechanics only where the reader asks *"How does that work?"*
2. **Canonical Taxonomy Lock:**
   - List the exact names and counts of every named pillar, stage, component, or domain term this document will use.
   - If two layers coexist (e.g., 3 pillars and 4 stages), write a 1-line mapping showing how they relate. Unlisted synonyms and silent trio swaps are forbidden in later drafts.
3. **Concept-Introduction Dependency Table:**
   - For every key concept, metaphor, or solution name (e.g., *"the loop"*, *"Playbook"*, *"landmark model"*), record the exact section where it is **first explained or proven**.
   - **Hard rule:** Never use a concept as a premise, heading, or table column before the section that earns it.
4. **Pyramid Outline, Story Spine & Locked Closing Beat:**
   - Build the indented Pyramid Tree obeying Minto's 3 rules (each parent summarizes the *essence* of its children; siblings sit at one level of abstraction; each sibling group is labeled deductive, chronological, structural/MECE, or comparative and kept to 2–5 items, max 7).
   - Verify the **Story Spine** (Title → SCQA → Section headings in order → Closing beat) reads as one causal story from *before* to *after*.
   - **Lock the exact closing beat now** (choose one: concrete next steps / verification checklist, a specific forward implication earned by the argument, or a clean stop on the final substantive point—never an improvised `## Wrap-up` or generic expansion pitch).

Present these four artifacts (plus any `[TBD]` gaps or remaining scope trade-offs) and ask the user to **approve or adjust**. Revise and re-confirm until approved.

### Phase 2: Draft 1 — Full Substance

Write complete prose directly from the approved outline and lock tables. Do not polish sentences yet.

- Follow the Altitude Gradient: open where the reader stands, with zero leaked Level-3 jargon.
- Respect the Concept-Introduction Dependency Table and Canonical Taxonomy Lock from line 1.
- **Maintain Thesis Gravity & Legible Framing Openers:** Open every H2 and H3 by orienting the reader and showing *why* the argument moves from the previous step to this one—never drop standalone architecture FAQs or pitch-deck slides that detach from the central argument. Recap/framing openers are encouraged when they take their time to do real work for the reader, but they must use **real human actors** (*executives*, *the team*, *analysts*) rather than inanimate tools doing human verbs or compressed consulting bumper stickers (*"Pool math narrowed the field, and a one-page scorecard captured executive judgment"*).
- State each summarizing idea before its supporting details; connect major groupings with natural transitions (never mechanical consulting signposts like *"Three empirical forces explain…"*).
- Execute the Locked Closing Beat cleanly, echoing and paying off the opening hook/motif where natural.

### Phase 3: Draft 2 — Structure, Subtraction & Audience Pass

Re-read Draft 1 as the target persona and produce **Draft 2**:

1. **Paragraph survival & subtraction pass:** Test every paragraph individually—*"What breaks in the argument if I delete this entire paragraph?"* Delete any defensive hedge, uninvited "balanced risks" tangent, or low-leverage detail (or move deep specs to a table/appendix). In *Compact* mode, aim to cut 15–25% of excess weight; in *Slow / Guided Descent* mode, cut only dead tangents and never compress multi-example walkthroughs into dense summary paragraphs.
2. **Altitude & concept-order pass:** Re-read the title, opening paragraphs, and **every inline diagram** cold. Push any leaked internal taxonomy or Level-3 jargon down. Confirm no heading, diagram label, table column, or claim presupposes a concept before the section that explains it.
3. **Taxonomy, Thesis Gravity & Story Spine pass:** Verify every named pillar/stage matches the Canonical Taxonomy Lock verbatim, and verify the headings-only spine tells a causal story. Check the opening sentence of every H2/H3: if a subsection reads like a standalone engineering FAQ or generic pitch slide instead of proving/protecting the Thesis Mantra (e.g., showing *why* a technical detail keeps the core promise from breaking), reframe its lead sentence or cut it. Ensure the closing beat pays off the opening hook instead of abandoning it.
4. **Paragraphs, lists & tables:** One topic per paragraph with the central point in sentence 1 (3–5 sentences max). Numbered lists for steps (imperative verbs); bulleted lists for unordered sets; parallel grammar; lead-in sentences before every list and table.
5. **Clean definitions & audience fit:** Remove curse-of-knowledge assumptions and idioms. Never jam 10+ word parenthetical definitions inside dense sentences—use plain English if the term isn't reused, give a core term its own short sentence, or group 4+ terms into a brief glossary/table. Expand reused acronyms once on first use.

### Phase 4: Fresh-Context Cold-Read Critic (Subagent Airlock — Max 2 Passes)

Run the cold-read critic on **Draft 2** *before* final sentence polish and humanizing so structural fixes never sandblast the final voice.

1. **Spawn a fresh subagent** (e.g., `rubber-duck` or a read-only reviewer) in an isolated context window.
   - **Pass ONLY:** (a) 1-sentence target audience persona + Phase 0 register, (b) the Phase 1 Thesis Mantra, Canonical Taxonomy Lock, Concept-Introduction Table, and Locked Closing Beat, and (c) Draft 2 itself.
   - **Withhold:** All source documents, research notes, outline rationale, and earlier drafts.
   - *(Fallback only if the runtime has no subagent tool: explicitly disclose that no isolated critic ran, run the 5 hunts visibly in a scratchpad, and include a copy-pasteable Cold-Read Critic prompt in Phase 7.)*
2. **Enforce the Anti-Pedantry Contract & Severity Split:** Instruct the critic to label every finding as either **`BLOCKER`** or **`NIT`** across the 5 hunts, and **explicitly forbid** asking for legal, courtroom, or peer-reviewed statistical disclaimers on plain-English prose or illustrative examples (e.g., never demand *"mutually exclusive"*, *"without counsel"*, *"hypothetical"*, *"under typical"*, or Medicare-lien caveats on an illustrative walkthrough):
   - **Hunt 1 — Forward-only concept dependency (`BLOCKER`):** Concept, metaphor, acronym, or solution name used in a heading, **diagram label**, table, or premise *before* the text explained or argued for it.
   - **Hunt 2 — Taxonomy drift (`BLOCKER`):** Synonym swap, dropped item, or snuck-in item violating the Canonical Taxonomy Lock.
   - **Hunt 3 — Paragraph survival (`BLOCKER` if whole dead paragraph, else `NIT`):** State in ≤8 words what breaks if each paragraph is deleted; flag paragraphs where nothing breaks as `CUT CANDIDATE`.
   - **Hunt 4 — Literal sense, arithmetic & causal integrity (`BLOCKER` for genuine errors only):** Actual factual errors, unit/margin conversion mismatches (e.g., treating gross revenue as EBIT), annual run-rate vs. multi-year cumulative conflation, chained percentage or multiplier errors, correlation-vs-causation leaps (treating historical cost gaps as proof of software savings), impossible verb-noun pairs (*"sharpen the next crash"*), clipped nonsense, or real certainty overclaims (*"will"* where *"may"* is truthful). **Not** stylistic caveats or missing edge-case disclaimers.
   - **Hunt 5 — Thesis gravity, closing payoff & register (`BLOCKER` if disconnected subsection or recap/boilerplate):** Subsections that drift into standalone engineering FAQs or pitch-deck slides without tying back to the Thesis Mantra; opening hooks abandoned without payoff; generic recap/expansion filler; or dry textbook tone on a narrative doc.
3. **Disposition & Length Ratchet:**
   - Fix every verified **`BLOCKER`** in Phase 5 (Draft 3).
   - Reject pedantic **`NIT`s** explicitly as `KEPT (pedantry — would bloat/dry prose)`.
   - **Length ratchet:** Fixing critic blockers must **not** increase total word count by >5% or inject defensive parenthetical clauses.
4. **Hard Termination Cap (Max 2 Critic Passes — NEVER infinite):**
   - **Pass 1:** Full 5-hunt cold read on Draft 2. If 0 `BLOCKER`s, proceed straight to Phase 5 (no Pass 2 needed).
   - **Pass 2 (verification only, ONLY if Pass 1 had `BLOCKER`s):** After fixing Pass 1 blockers in Draft 3, optionally spawn one verification-only critic to confirm the specific Pass 1 `BLOCKER`s are resolved and no new `BLOCKER` was introduced. **Pass 2 is strictly forbidden from opening new nitpicks or edge-case caveats.**
   - **Never run a 3rd critic pass.** If any blocker remains disputed after Pass 2, stop and surface the 1–2 concrete trade-offs to the user.

### Phase 5: Draft 3 — Critic Fixes, Sentence Craft & Cadence Pass

Reference: *Part II (Words, Active voice, Clear sentences, Short sentences, Punctuation, Markdown)* and *Part III (Self-editing)*.

Apply all Phase 4 `BLOCKER` fixes to Draft 2 and edit line-by-line to produce **Draft 3**:

1. **Resolve critic `BLOCKER`s cleanly:** Fix structural/concept-order/taxonomy issues by rewriting directly—never by bolting on defensive caveats or parenthetical hedges.
2. **Active voice, human actors & strong verbs:** Convert passive voice to `actor + verb + target` (unless passive is clearly justified). Run a **Human-Actor Test** on every section opener and framing transition: replace inanimate tools/abstractions doing human verbs (*"pool math narrowed"*, *"a scorecard captured judgment"*, *"the record leaves"*, *"the hat accepts"*) with the real people acting (*executives*, *the team*, *analysts*). Replace weak verb phrases and `there is` / `there are` openers.
3. **Anti-density & unpacked nominalizations:** One main concept per sentence. Unpack noun stacks into plain verbs (*"balance-sheet pricing and settlement execution"* → *"pricing crashes and settling them early"*).
4. **Cadence, ebb & flow:** Pair longer explanatory sentences (18–26 words) with crisp payoffs (4–10 words). Vary openings and shapes (conditionals, concrete mini-scenes, occasional genuine questions, rare 1-sentence emphasis paragraphs). Break up any run of 3+ consecutive sentences sharing the same length or `Subject + verb + object` shape.
5. **Pronouns, punctuation & Markdown:** Replace ambiguous `it`/`this`/`that`/`they` with the exact noun. Use clean punctuation (em dashes sparingly) and format code/paths/identifiers properly.
6. **Compression-scar check:** Verify edits did not create clipped syntax, literal verb-noun nonsense, or false certainty (*"will"* where *"may"* is truthful).

### Phase 6: Draft 4 — Final Humanizer, Voice & Gate Verification

Reference: Live `blader/humanizer` `SKILL.md` (fallback: `references/humanizer.md`).

Voice and readability always get the **final word**. Apply the live humanizer ruleset to Draft 3 (prose only—leave code, paths, data, and link targets untouched) to produce **Draft 4**:

0. **Read the humanizer again, in full, with a tool call, before you edit.** Fetch the live `SKILL.md` again, or read `references/humanizer.md` (with `skill_view` and `file_path`, or your file tool) if the fetch fails. The Phase 0 read does not count, also when its text is still in your context: a pass from memory checks only a few tells. Then go through Draft 3 against each pattern of the file, not only the ones below.
1. **Strip AI tells without leaving patch scars:** Remove tells across all active categories—staging instead of stating, rhythm by rule, inflation & borrowed authority, formatting by rule (`**Bold:**` bullet decoration, decorative headings), chat/draft leftovers, and wrong-reader over-explaining—plus any newly added live patterns. When removing a `Not X, Y` staging opener (e.g., *"Numbers alone did not decide the vote"*), never patch it into a compressed symmetric bridge (*"A did X, and B captured Y"*): either rewrite it as a relaxed, human-actor framing sentence that genuinely orients the reader, or delete it cleanly.
2. **Restore energy & preserve Phase 0 register:** Stay neutral/plain for *Reference / Runbook*; for *Narrative / Persuasive Technical* docs, restore conversational energy, crisp contrast, and forward momentum—strip any stiff legal/statistical hedging that crept in during critic fixes. Match any user writing sample if provided.
3. **Whiteboard & Read-Aloud Test:** Read the full draft aloud. Ask of every paragraph and transition: *"Would a sharp engineer actually say this out loud to a colleague at a whiteboard?"* Rewrite dry, robotic, or textbook sentences in plain spoken English.
4. **Verify the 16 Hard Gates below:** Confirm every gate is `PASS` and every kept fact, number, name, date, quote, and citation is undistorted. If any gate is `FAIL`, make **one** targeted polish pass (`Draft 4b`) to clear it—do not re-enter an unbounded critic loop.

---

## Qualification Checklist (16 Hard Gates)

Every applicable item must be `PASS` before exiting Phase 6.

### Gate A: Structure, Locks & Story Arc
- [ ] **A1. Single governing pyramid:** One clear Answer/main point; every parent summarizes the *essence* of its children; siblings share one level of abstraction, follow an explicit logical order, and stay within 2–5 items (max 7).
- [ ] **A2. Altitude gradient:** Title and SCQA opening start on plain, concrete, shared real-world ground (zero internal product taxonomy or Level-3 jargon); concrete example/mental model arrives before abstract subsystems.
- [ ] **A3. Forward-only concept order (Hunt 1):** Zero concepts, metaphors, acronyms, or solution names used as headings, diagram labels, table columns, or premises before they are explained/proven.
- [ ] **A4. Taxonomy lock (Hunt 2):** Every named pillar, stage, and key term matches the Phase 1 Canonical Taxonomy Lock verbatim (zero synonym cycling or silent trio swaps).
- [ ] **A5. Thesis gravity, story spine & locked ending (Hunt 5):** Every H2/H3 explicitly proves, protects, or advances the Phase 1 Thesis Mantra (zero standalone FAQ/pitch-slide detours); Title → SCQA → Headings → Closing beat reads as one causal story that pays off the opening hook and lands the agreed closing beat (never a `## Wrap-up` recap or generic expansion boilerplate).

### Gate B: Subtraction, Audience & Scannability
- [ ] **B1. Every paragraph earns its keep (Hunt 3):** No defensive hedges, uninvited tangents, or paragraphs whose deletion leaves the argument intact; secondary detail was pruned or moved to tables/appendices.
- [ ] **B2. Scope, audience & clean definitions:** Scope/non-scope and audience/prerequisites are explicit; zero curse-of-knowledge leaks or idioms; no 10+ word parenthetical definitions stuffed inside dense sentences.
- [ ] **B3. Paragraphs, lists & tables:** One topic per paragraph (lead sentence = central point, 3–5 sentences); numbered lists use imperative verbs; bulleted lists are parallel; every list/table has a lead-in.

### Gate C: Clarity, Cadence & Human Voice
- [ ] **C1. Active voice, strong verbs & unpacked prose:** Active voice dominant; weak verbs and `there is`/`there are` removed; one main concept per sentence; nominalizations unpacked into plain verbs.
- [ ] **C2. Natural cadence & Phase 0 register:** Sentence lengths and grammatical shapes ebb and flow (longer explanatory sentences paired with 4–10 word payoffs; no 3+ consecutive dense or identically shaped sentences); register matches Phase 0.
- [ ] **C3. Zero compression scars or literal nonsense (Hunt 4):** Zero verb-noun mismatches, clipped syntax, awkward metaphors, ambiguous pronouns, or certainty overclaims (*"will"* vs *"may"*).
- [ ] **C4. Live `blader/humanizer` & Whiteboard Test:** The humanizer was read again right before Draft 4, and the draft is cleared against all active patterns in live `blader/humanizer` (no staging, triads, em-dash crutches, stock buzzwords, `**Bold:**` bullet decoration, or draft leftovers); every paragraph passes the colleague-at-a-whiteboard test.
- [ ] **C5. Fact, Markdown & rendered-artifact fidelity:** Every kept fact, number, name, date, quote, citation, and code block is accurate and undistorted; headings never skip levels; Markdown avoids GFM rendering traps (no `~` strikethrough pairs in prose, no escaped `\$` inside `$$...$$` display math); and when diagrams or PDFs are produced, the automated checks of skill `diagram-design` (`self_check.py`, `verify_geometry.py`; skipped for Mermaid when that skill is not installed) and visual inspection of the **compiled** pages pass cleanly.

### Gate D: Process Verification
- [ ] **D1. Brief stress-tested & outline approved:** Scope/taxonomy conflicts were surfaced and resolved with the user, and Phase 1 locks were approved before Draft 1 (unless waived).
- [ ] **D2. Four drafts completed in voice-last order:** Draft 1 (Substance) → Draft 2 (Structure/Subtraction) → Cold-Read Critic → Draft 3 (Critic Fixes/Cadence) → Draft 4 (Final Humanizer & Read-Aloud Energy) ran in order.
- [ ] **D3. Bounded Cold-Read Critic passed (≤2 passes):** Fresh source-blind subagent ran (max 2 passes), every `BLOCKER` was resolved without >5% bloat or legalese disclaimers, and pedantry `NIT`s were explicitly rejected.

---

## Phase 7: Final Output

Once all 16 gates pass:

1. Output the **final polished document**.
2. Append a compact **Process & Cold-Read Critic Log** (omit if the user asked for only the final document):
   - Scope/pushback decisions locked in Phase 0–1.
   - Each draft by name (`Draft 1`, `Draft 2`, `Draft 3`, `Draft 4`, and `Draft 4b` if it ran) with its key changes and word count.
   - Cold-Read Critic pass count (1 or 2 max) and dispositions (`FIXED` / `KEPT (pedantry)`), whether the critic ran in an isolated subagent or in the same context (no subagent tool), whether live `blader/humanizer` or the local fallback was used, and that it was read again before Draft 4.
   - Confirmation that Gates A–D (all 16 checks) passed.
