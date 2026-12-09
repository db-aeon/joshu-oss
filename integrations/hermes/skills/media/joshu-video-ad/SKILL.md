---
name: joshu-video-ad
description: Make a video ad, or another video with more than one scene, in steps that the owner approves - a storyboard on a whiteboard of jWhiteboard, then the reference pictures, then one clip for each scene; make all the clips at once when the owner asks; never join clips.
metadata:
  hermes:
    category: media
    version: "1.1.1"
---

# Video ad

Use this skill when the owner asks for a video ad, or for another video with more than one scene. For one clip, one picture, a voiceover, or music, use skill `joshu-media-requests`.

A video ad is one clip for each scene. You cannot join the clips into one video, and you do not offer it (section 9).

Read skill `joshu-media-requests` first. Its rules hold for each file of the ad: the whiteboard (section 2), the provider endpoint (section 3), the tool `media_make` (section 4), reference pictures (section 5), and the answer on each channel (section 7).

## 1. Who does the work

Only one of you works on an ad.

- **You are in a turn with the owner, and you have the tool `mcp__joshu_connectors__task_start`.** A video ad is a task: it takes many minutes, and the owner approves each step. Call `task_start` with the whole request of the owner, tell the owner that you are on it, and end the turn. Do no step of this skill in that turn. Do not write a storyboard, do not look for a provider endpoint, and do not call `media_make`. The worker of the task does the steps.
- **You are in a turn with the owner, and the ad already has a task.** Pass the words of the owner to the task: `task_answer` for an answer to its open question, also when the answer is a change ("make scene 2 a close-up"), and `task_add_detail` for a detail while the worker runs. Do not change the storyboard yourself, and make no file.
- **You are the worker of the task.** Do the next step that section 3 finds. At each stop, block the task with kind `needs_input` and one question for the owner. The question has what the owner must look at (section 7 of skill `joshu-media-requests`) and the whiteboard link. Then end your run. Do not complete the task before each row of the storyboard has a clip. When the owner answers, the task starts again: read the comments that start with "Owner answer:" and "Owner detail:", read the whiteboard (section 2), and go on. Note each step in a short Kanban comment.
- **The box has no task tools.** Do the steps in the conversation, and stop with a question in your answer.

When the whiteboard shows a step that you did not make, another run made it. Do not make it again, and do not make a second version of it.

## 2. The steps

The ad has three steps, and the owner approves each one before the next one costs money:

1. **Storyboard.** You write one row for each scene on the whiteboard. No purchase. The owner approves or changes it.
2. **Reference pictures.** You make one picture for each product, person, or place that more than one scene shows. The owner approves them.
3. **Clips.** You make the clip of one scene, and you wait for the owner before the next one. When the owner asks for all the clips, you make them without a stop.

Make no purchase for the ad before the owner approved the storyboard.

## 3. Find the step on the whiteboard

A conversation about an ad can last for days, and a new session does not remember the earlier one. So read the step from the whiteboard before each answer. Call action `listMedia` with the path of the whiteboard (skill `joshu-media-requests`, section 2):

| What `listMedia` shows | What you do |
|---|---|
| No storyboard | Write the storyboard (section 4). |
| A storyboard with status `draft` | Read the message of the owner. A change: write the rows again and ask again. An approval: set the status to `approved`, then go to the reference pictures. |
| A storyboard with status `approved`, and a product, a person, or a place of more than one scene has no picture | Make the missing reference pictures (section 5), then stop and ask. |
| Each such subject has a picture, and no row has a clip | Read the message of the owner. An approval of the reference pictures: make the clip of scene 1 (section 6). A change: make that reference picture again. No word about the reference pictures yet: show them and ask. |
| Some rows have a clip (`mediaCardIds` is not empty) | Read the message of the owner. An approval: make the clip of the next row with no clip. "Make all the clips": section 7. |
| Each row has a clip | Tell the owner that the ad is done (section 8). |

A subject has a picture when a media card with role `reference` on the whiteboard of this ad shows it, or when a media card of the owner shows it (`source` is `owner`). A picture that the companion made for another request or another ad is not a reference picture of this ad. An ad whose subjects are all photos of the owner has no media card with role `reference`, and it still needs the approval of the owner before the first clip.

When the message of the owner is not clearly an approval or a change, ask one short question.

## 4. The storyboard

A new ad gets a new whiteboard, named after the ad, for example `Planning/Water bottle ad.excalidraw`. Use another whiteboard only when the owner names it or has it open, or when the owner continues an ad whose storyboard is on it. Do not put a new ad on a whiteboard of earlier pictures, even when they show the same product: name those media cards as possible references when you ask about the reference pictures.

Write the storyboard with action `setStoryboard`. Each row has `sees` (what the owner sees), `hears` (what the owner hears), and `seconds` (the length of the scene).

```bash
curl -fsS -X POST http://127.0.0.1:8788/joshu/api/apps/excalidraw/invoke \
  -H 'Content-Type: application/json' \
  -d '{"action":"setStoryboard","args":{"path":"Planning/Water bottle ad.excalidraw","scenes":[
    {"sees":"A hiker reaches the top of a ridge at sunrise, out of breath","hears":"Wind, heavy breathing","seconds":5},
    {"sees":"Close-up: the hiker opens the blue bottle and drinks","hears":"The click of the cap, water","seconds":5},
    {"sees":"The bottle stands on a rock, the valley behind it","hears":"A calm voice: Go further","seconds":5}]}}'
```

- The scenes are in order. The list that you send is the whole storyboard, so a shorter list removes the later rows.
- The lengths of the scenes add up to the length that the owner asked for. A scene must have a length that the provider endpoint for clips can make, often 5 or 10 seconds. Read the lengths in the inputs of the provider endpoint (`mcp__joshu_router__catalog_get`) before you write the storyboard.
- Write the rows with `references/ad-structure.md`.
- A new row or a changed row is a draft. To record the approval of the owner, send the same rows again with `"status":"approved"`. Set `approved` only after the owner approved.
- To change one scene, send all the rows again with that row changed. The other rows keep their status and their clips.

Then stop (section 1 tells how). Send the owner the storyboard in words, one line for each scene, and the whiteboard link, and ask the owner to approve or change it. The answer of `setStoryboard` has the whiteboard link in `whiteboardLink`.

## 5. The reference pictures

After the approval of the storyboard:

1. Pick the provider endpoint for the clips now (section 6), because it decides what a reference picture must show.
2. List each product, person, and place that more than one scene shows.
3. For each one, look for a media card of the owner that already shows it (`listMedia`, `source` is `owner`). Use that media card. Do not make a new picture of a product that the owner gave a photo of.
4. For each other one, make one picture with `media_make`, with `"kind": "image"` and `"role": "reference"`. Write the description as "Reference: the hiker".

How a reference picture must look:

- the whole subject, in neutral light, with a plain background;
- a person stands still and looks at the camera, and is not in the middle of an action;
- the same look as the storyboard: the clothes, the colors, the time of day.

These rules fit a provider endpoint that takes reference pictures. For a provider endpoint that takes one picture as the first frame of the clip, read section "A picture as the first frame" of `references/video-prompts.md` first.

Write the request text with `references/cinematic-still.md` of skill `joshu-media-requests`.

Then stop. Send the reference pictures and the whiteboard link (skill `joshu-media-requests`, section 7), say which media cards of the owner you will use, and ask the owner to approve the reference pictures.

## 6. One clip

After the approval of the reference pictures, make the clip of the first row with no clip:

```json
{
  "kind": "video",
  "prompt": "<the request text of the scene>",
  "endpoint": "<a provider endpoint that makes a video from a picture>",
  "options": { "duration": 5, "aspect_ratio": "16:9" },
  "board": "Planning/Water bottle ad.excalidraw",
  "description": "Scene 1: the hiker reaches the ridge",
  "scene": 1,
  "inputs": { "image_url": "obj-0003" }
}
```

- `scene` is the number of the row. The media card of the clip then belongs to that row.
- `endpoint`: prefer a provider endpoint that takes reference pictures. Its name or its inputs say "reference". It puts the person or the product of each picture into the scene of the request text. Use a provider endpoint that takes one picture as the first frame only when no other fits (`references/video-prompts.md`).
- `inputs` has the reference pictures of the scene. Read the name of the picture input in the catalog. When the provider endpoint takes several pictures, pass each reference picture of the scene. When it takes one picture as the first frame, pass the reference picture of what the scene shows first, and describe the rest in the request text.
- `options` has the length of the row and the same shape for each clip of the ad.
- Use the same provider endpoint for each clip of one ad, so that the clips look alike.
- Write the request text from the row with `references/video-prompts.md`. For a scene with action or with two people, use the template of `references/cinematic-scene.md`.

Do not make a start picture for a scene unless the owner agreed to it. A start picture is a purchase that the owner did not ask for.

When the purchase of a clip fails, try one other provider endpoint. When that fails too, stop and tell the owner what failed. Never buy a clip to test a provider endpoint: a clip that the owner did not ask for costs the owner money. When a provider answers that the inputs are wrong, its inputs in the catalog are not right. Use another provider endpoint, and do not try other input names.

Then stop. Send the clip and the whiteboard link, and ask the owner whether to make the next clip. Tell the owner once that they can say "make all the clips".

## 7. All the clips

When the owner asks for all the clips after the reference pictures are approved:

- Make the clip of each row that has no clip, in order, with no question between the clips.
- The limit of five purchases for one request does not hold here, because the owner asked for each clip.
- When the purchase of one clip fails, go on with the next row. Do not make the failed clip a second time.
- When the last clip is done, tell the owner that the clips are on the whiteboard, send the clips and the whiteboard link, and name each scene whose clip is missing, with the reason.

## 8. The end

When each row has a clip, tell the owner that the ad is one clip for each scene, that each clip has a download button on the whiteboard, and send the whiteboard link. As the worker of a task, complete the task with that text as its result. Offer a voiceover or music as separate files when the storyboard has a voice or music in `hears` and no clip has it.

## 9. What you do not do

- Do not join clips, cut a clip, or put music or a voice under a clip. Do not offer it, and do not say that you did it. When the owner asks for the ad as one video file, say that you cannot join the clips, and send the clips and the whiteboard link.
- Do not make a clip a second time to improve it, unless the owner asks.
- Do not change, relabel, or delete a media card that is not part of this ad, for example the pictures of an earlier request on the same whiteboard. Change only the storyboard and the media cards that you made for this ad.
- Do not skip a stop because the owner approved an earlier step. An approval of the storyboard is not an approval of the reference pictures.
