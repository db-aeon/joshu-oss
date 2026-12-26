---
name: joshu-media-requests
description: Make a picture, a video clip, a voiceover, or a piece of music that the owner asks for with tool media_make, and send the owner the file in the same conversation; put the file on a whiteboard of jWhiteboard as a media card when that helps; use the media cards that the owner selects or names as reference pictures.
metadata:
  hermes:
    category: media
    version: "1.2.1"
---

# Media requests

Use this skill when the owner asks for a picture, a video clip, a voiceover, or a piece of music, on any channel. You make the file and send it in the same conversation. A whiteboard of jWhiteboard holds the files of a bigger piece of work as media cards, and you use one only when it helps (section 2).

For a video ad, or another video with more than one scene, use skill `joshu-video-ad`. That skill uses the rules of this skill for each file.

## 0. Who does the work

Only one of you works on a request. Your context file can have a rule that a longer request is a task (tool `mcp__joshu_connectors__task_start`). Follow that rule. When you start a task for a request, tell the owner that you are on it and end the turn: the worker of the task follows this skill, and you make no file in that turn. When you are the worker of a task, complete the task with the answer of section 7 as its result.

## 1. Check that you can make files

You can make files when you have the tool `media_make`. The tool goes through the content router (skill `joshu-content-router`), and each file takes its cost from the usage wallet of the owner.

When you do not have the tool, the content router is off or the usage wallet is empty. Tell the owner that they can add money on the usage billing page of their Joshu account. Do not use another tool in its place.

Use `media_make` for each file that the owner asks for. Do not use `mcp__joshu_router__call` for a file: the reply can hold the whole file, and it would enter your context. `media_make` also makes audio, which the tools `image_generate` and `video_generate` do not.

## 2. Whiteboard or not

Send the file in the conversation. Put it on a whiteboard only in these cases:

- The owner has a whiteboard open in jWhiteboard, and the request came from the chat of jWhiteboard. Use that whiteboard. Its path is `loadedFile` in the GUI snapshot.
- The owner names a whiteboard, or asks for one ("put them on a whiteboard"). Find a named whiteboard with action `listBoards`.
- The file belongs to a video ad (skill `joshu-video-ad`).
- You need a reference picture (section 5).
- The conversation cannot carry the file: a text message, a phone call, a video clip by email, and the result of a task of the owner. The owner then needs a link, and only a file on a whiteboard has one.
- The conversation continues a piece of work that already has a whiteboard. Use that whiteboard. Its path is in the whiteboard link of your earlier answer (`path=`). When you do not see that answer, call `listBoards`, which lists the newest whiteboard first.

In each other case, for example one picture in jChat or by email, make no whiteboard. Leave out `board`, and the file is saved on the Desktop of the owner.

When you need a whiteboard and none fits, make one with action `createBoard`, and name it after the request, for example "Water bottle pictures". When `createBoard` answers that a whiteboard with this name exists, use that whiteboard if it is about the same work, and otherwise pick another name.

The actions of jWhiteboard work with no window open. Call them on localhost:

```bash
curl -fsS -X POST http://127.0.0.1:8788/joshu/api/apps/excalidraw/invoke \
  -H 'Content-Type: application/json' \
  -d '{"action":"createBoard","args":{"name":"Water bottle pictures"}}'
```

- `listBoards` (no arguments): each whiteboard with its `path`, its `name`, and the number of its media cards.
- `createBoard` with `name`: makes an empty whiteboard in folder `Planning` and returns its `path` and its `whiteboardLink`.
- `listMedia` with `path`: the media cards of one whiteboard, each with its `id`, its kind, and its description, the storyboard, and the `whiteboardLink`.
- `describeMedia` with `path`, `id`, and `description`: changes the description of a media card.
- `addMedia` with `path`, `file`, and `description`: adds the media card for a file that you copied into the media folder of the whiteboard (section 5).

## 3. Pick the provider endpoint

- **A picture or a video clip with no special wish:** leave out `endpoint`. The content router picks.
- **An audio file (a voiceover, music, a sound effect, or another sound):** use `kind: "audio"`, and name a provider endpoint. Look in the route cache first: read the file `~/.hermes/skills/joshu-content-cache/references/routes.json` with `read_file`, or search it with `search_files`. Do not read it with a script (`python3 -`, `node -e`, or a heredoc), because the box asks the owner to approve each script. When it has no entry, call `mcp__joshu_router__catalog_search` with words for the job, such as "voice", "music", or "sound effect", and pick a provider endpoint with a low price and a high success rate.
- **A hint fits:** the default hints of skill `joshu-content-router` and the hints of the owner name a provider for a kind of request, for example "Seedance for the best video". Find its provider endpoint with `mcp__joshu_router__catalog_search`.
- **A reference picture (section 5):** you must name a provider endpoint that makes the file from a picture: capability `image.from_image` for a picture, and `video.from_image` for a clip. Search the catalog with words such as "image edit" for a picture, or "image to video" for a clip, and read the capability of the provider endpoint. The tool refuses a reference picture for each other provider endpoint, because such a provider ignores the picture.

Before the first call of a provider endpoint, read its inputs with `mcp__joshu_router__catalog_get`. Pass each input in `options`, with the name that the catalog lists, and pass each input that the catalog marks as required. The tool sends `prompt` to the provider as input `prompt` when the provider endpoint has that input. A voice provider endpoint often takes its words under another name, for example `text`, and needs more inputs, for example the model and the voice. Then pass the words in `options` under that name too. When the provider endpoint has an input for the form of the answer, ask for a link, for example `"output_format": "url"`.

## 4. Call `media_make`

One call makes one file. Without `board`, the file is saved on the Desktop of the owner. With `board`, the same call saves the file in the media folder of the whiteboard and adds its media card.

```json
{
  "kind": "image",
  "prompt": "A blue steel water bottle on a flat grey rock next to a mountain lake, early morning light, subject along the right vertical line",
  "board": "Planning/Water bottle pictures.excalidraw",
  "description": "Blue water bottle on a rock next to a mountain lake"
}
```

- `kind`: `image` for a picture, `video` for a clip, `audio` for a voiceover or music.
- `prompt`: the request text for the provider. For a voiceover, the words that the voice says, and nothing else.
- `endpoint` and `options`: section 3.
- `board`: the path of the whiteboard, when section 2 says to use one.
- `description`: with `board`, one short sentence that tells what the file shows or says. The owner reads it on the media card, and you find the media card by it later. Do not copy the request text.
- `inputs`: section 5.

How to write the request text:

- A picture: `references/picture-prompts.md`. For a picture that must look like a film still: `references/cinematic-still.md`.
- A voiceover: `references/voice.md`.
- Music: `references/music.md`.
- A video clip: `references/video-prompts.md` of skill `joshu-video-ad`.

The answer has `path` (the file on the box) and `cost_usd`. With `board` it also has `id` (the media card), `whiteboard_link`, and `media_card_link`. It never has file data. A picture takes seconds, audio takes up to 5 minutes, and a clip takes up to 10 minutes.

Tell the owner that a file is on a whiteboard only after `media_make` answered `ok: true` with an `id`.

## 5. Reference pictures

A reference picture is a media card of kind picture that the purchase gets as an input, so that a product, a person, or a place looks the same in the new file.

Use a reference picture when:

- the owner selected media cards in jWhiteboard and says "this" or "these" ("put this bottle on a beach"). The GUI snapshot lists them in `selectedItems`: an entry with `mediaKind` is a media card, and `cwmObjectId` is its id;
- the owner names a media card ("use the bottle photo on the Spring campaign whiteboard"). Find it with `listMedia` by its description.

Pass the ids in `inputs`, under the name of the picture input of the provider endpoint:

```json
{
  "kind": "image",
  "prompt": "The same bottle on a white sand beach at noon",
  "endpoint": "<a provider endpoint that takes a picture>",
  "board": "Planning/Spring campaign.excalidraw",
  "description": "The bottle on a beach",
  "inputs": { "image_url": "obj-0002" }
}
```

- The name of the input (`image_url`, `image_urls`, or another) comes from `mcp__joshu_router__catalog_get`. An input that takes a list gets a list of ids.
- `inputs` takes only ids of media cards of kind picture on the same whiteboard, at most four. It takes no file path and no link, so a reference picture needs a whiteboard.
- A photo that the owner sent in the conversation: pick or make a whiteboard (section 2), copy the photo into the media folder of the whiteboard (the folder next to the whiteboard file, with the name of the whiteboard and the ending `.media`), and add its media card with action `addMedia`. Then pass its `id` in `inputs`.
- When the provider endpoint does not make a file from a picture, or has no input of that name, the tool refuses the call before the purchase. Pick a provider endpoint that takes a picture.
- Tell the owner that you used their picture only when the call had it in `inputs` and answered `ok: true`.
- When no provider endpoint in the catalog takes a picture for this kind of file, or the provider refuses the picture, tell the owner that you could not use the reference. Ask whether to make the file from the description alone. Do not make it without the reference unasked.

## 6. One purchase for each file

- Make one file for each file that the owner asked for. "Three pictures of the bottle" is three calls.
- Send the first result. When you think that the file could be better, say what you would change, and make a second version only when the owner asks.
- When a purchase fails with an error of the provider, try one other provider endpoint of the same kind. When that fails too, stop and tell the owner what failed. A failed purchase costs nothing.
- Never buy a file to test a provider endpoint. A file that the owner did not ask for costs the owner money.
- When a voiceover or a piece of music fails because the file is too large, or because the provider does not answer in time, tell the owner, and offer a shorter one. A long piece of music can be too large for one purchase.
- When a call answers that the usage wallet is empty, tell the owner that they can add money on the usage billing page. Do not try again.
- Make at most five purchases for one request, unless the owner asks for more.

## 7. Answer in the same conversation

Send each file in one answer, with one short sentence for each file.

A file that is not on a whiteboard:

- **Email** (worker of `ea-owner-reply`): reply on the thread with `nylas_send_message`, and put the `path` of each file into `attachments`. All the files of one reply together can be at most 3 MB.
- **jChat, Slack, and Telegram, when you answer in the chat yourself:** put each file on its own line as `MEDIA:` and its `path`, for example `MEDIA:/path/to/picture.png`. jChat shows each such file in the chat: a picture, or a player for a video or an audio file, with a download link. Slack and Telegram attach each file. Do not write the path anywhere else in the answer, because the owner cannot open a path.

A file on a whiteboard:

- **Email** (worker of `ea-owner-reply`): put the `path` of each file into `attachments` when all the files of the reply together are at most 3 MB. A picture or a voiceover is usually smaller. For a video clip, read its size first (`ls -l` with its `path`). For a file that does not fit, put its `media_card_link` on its own line in place of the attachment. Put the `whiteboard_link` alone on the last line. When the send fails because the attachments are too large, send the reply again with no attachments and with the `media_card_link` of each file.
- **Text message and phone call** (worker of a task of the owner): complete the task with one sentence, then the `media_card_link` of each file on its own line, then the `whiteboard_link` alone on the last line. Joshu sends that text to the owner.
- **Slack and Telegram** (worker of a task of the owner): the same text as for a text message. Joshu uploads the file of each `media_card_link` with the text.
- **Worker of a task of the owner:** the same text as for a text message, as the result when you complete the task, or with your question when you block the task. Joshu sends it to the owner on the channel of the request.
- **jChat**: answer with one sentence for each file and its `media_card_link` as a Markdown link, for example "Open the picture", and the `whiteboard_link` as a Markdown link named "Open the whiteboard". Then call `desktop_open` with `kind: "file"` and the path of the whiteboard as `target`.
- **Chat of jWhiteboard**: the media card appears on the open whiteboard by itself within a few seconds. Say in one sentence what you added, and give the `media_card_link` as a Markdown link, for example "Open the picture", and the `whiteboard_link` as a Markdown link named "Open on a phone".

The whiteboard link opens the whiteboard view, which needs the sign-in of the desktop. Do not tell the owner that anyone with the link can see the files.

## 8. What you cannot make

- **A file that the catalog cannot make**, for example the sound of a door when the catalog has no provider endpoint for sound effects: search the catalog first, the same as for each other file. When no provider endpoint makes that kind of file, tell the owner in one sentence that you cannot make it yet, and offer only the kinds of file that the catalog can make, for example a voiceover or music. Do not offer a file from another source, for example a stock library, and do not send another kind of file in its place unless the owner agrees. Make no purchase.
- **One joined video:** you cannot join clips, cut a video, or add music to a clip. Do not offer it, and do not say that you did it. When the owner asks for one video file of several clips, tell the owner that the video is one clip for each scene, and that each clip has a download button on the whiteboard. Send the clips and the whiteboard link.
