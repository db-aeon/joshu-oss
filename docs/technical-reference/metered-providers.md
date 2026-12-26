# Metered providers

## Purpose

A metered provider is an outside service that the companion uses through an MCP server, and that costs money for each call. Joshu has two metered providers. The first is fal.ai (`fal`), which makes images, video, audio, and 3D. The second is Data Bodega (`router`), a service of the Joshu control plane with one catalog of the data and media that a box can ask for, for example the caption, the transcript, and the comments of one social media post, or the odds of a prediction market. The code calls Data Bodega the content router (`src/contentRouter/`), and the public catalog is at https://www.joshu.me/data. Data Bodega picks the cheapest working way to reach each provider endpoint (treg, fal.ai, Composio, or a provider key of Joshu) and takes the provider price plus the router markup from the usage wallet of the owner.

On a fleet box, the calls go through the control plane with the agent token of the box. On a self-hosted box, the owner saves their own key in Connectors: a fal.ai key for fal, and a router API key, which the owner creates in their account on joshu.me, for Data Bodega.

This document covers the box side: the provider definitions, the local metered MCP relay, the Hermes configuration, the Connectors card, the skill for social posts, the Hermes media plugin `joshu-media` with its tool `media_make`, and what the social sources of Research reports do when the usage wallet is empty. How the box asks Data Bodega for the social sources of Research reports is in [Research reports](research-reports.md). The billing and the channels of Data Bodega are in the private documents of the control plane.

## Motivation

These constraints shaped the design:

- A fleet box must never hold a provider key. A key on a box could leak to the companion, to a skill, or to a log, and it would let anyone with the box spend the money of Joshu.
- The owner pays for what the companion uses. The cost of a call is only known after the call, so the control plane checks the balance of the usage wallet before each billable call and takes the real cost after it.
- Hermes registers the tools of an MCP server once, when the gateway starts. A toolset that is on while the usage wallet is empty gives the companion tools that fail on each call, so the box turns the toolset off when the balance is zero.
- A self-hosted box has no control plane. The owner of a self-hosted box needs the same tools with their own key and no usage wallet.
- A second and a third provider should need a new definition, not new code. The first version of this code had fal in the name of each function.
- A login wall hides most of an Instagram or Facebook post from the shared browser. Data Bodega returns the full post from its link, so the companion needs a rule for when to use Data Bodega and when to use the shared browser.
- The companion should see one catalog and the owner one card. Two data providers with catalogs that overlap would give the companion two ways to do the same job, at two prices.
- Hermes makes images and videos with its own tools and a media provider plugin. Its managed tool gateway works only with a Nous Portal account, so the box needs its own media provider to send these calls to the usage wallet.

## Architecture

![Architecture diagram: Hermes on the box calls the metered MCP relay on port 8798, and the control plane passes the call to Data Bodega, which picks treg, fal, Composio, or a direct provider key and takes the cost plus the router markup from the usage wallet. The joshu-media plugin, with its providers and its tool media_make, and the social sources reach Data Bodega through the router client of the Joshu API, the gateway sync turns the router toolset and the media backend on or off, and the shared browser is the fallback.](diagrams/metered-providers.svg)

Source of the diagram: [`diagrams/metered-providers.json`](diagrams/metered-providers.json).

The parts:

- **Provider definitions** (`METERED_PROVIDER_DEFINITIONS` in `src/meteredProviders/config.ts`). Each definition has the id, the names of its settings (the mode, the relay URL, the usage summary URL, and the owner switch), the key name and the MCP URL for a self-hosted box, the local port, the Hermes MCP server name, and the Hermes toolset. The functions of `config.ts` take a definition: the mode, the owner switch, the relay check, the key of a self-hosted box, the local relay URL, and whether the toolset is on.
- **Usage summary.** `fetchUsageSummaryFromCp` reads the balance of the usage wallet from the control plane with the agent token of the box, and keeps it in a cache for 15 seconds. One usage summary serves each provider.
- **Local metered MCP relay** (`scripts/lib/metered-mcp-relay.mjs`). One process for each provider in relay mode, on `127.0.0.1` and the port of the provider. The relay is an MCP server for Hermes. It forwards `tools/list` and `tools/call` as JSON-RPC to the metered MCP relay route of the control plane, with the bearer `<instance id>.<agent token>`. `scripts/start-metered-mcp-relay.sh <provider id> <port>` starts it, and `scripts/start-fal-mcp-relay.sh` is a wrapper for fal that the release image still names.
- **MCP supervisor and health** (`src/mcpSupervisor.ts`, `src/mcpDependencyHealth.ts`). For each provider in relay mode, the health check probes `/health` of the local relay, and the supervisor restarts the relay when the probe fails.
- **Hermes configuration** (`src/meteredProviders/hermesConfig.ts`, called by the gateway sync in `src/hermesApi.ts`). For each provider, the sync writes one MCP server into `~/.hermes/config.yaml` (`fal_ai`, `joshu_router`) and adds or removes its toolset (`mcp-fal`, `mcp-joshu-router`). `src/hermesMcpAllowlist.ts` lists both server names as servers that Joshu owns. The sync also removes the MCP server `treg` and toolset `mcp-treg` of the releases before Data Bodega (`RETIRED_METERED_PROVIDERS`), because port 8798 now serves Data Bodega.
- **Connectors** (`src/connectors/meteredProviderRoutes.ts`, `apps/connectors/src/main.tsx`). One card for each provider in section "AI providers": the on or off switch, and either the balance with a link to the usage billing page (fleet box) or the key field with a line on where to get the key (self-hosted box).
- **Skills** (`integrations/hermes/skills/research/`). For a picture, a video, a voiceover, or music, skill `joshu-content-router` sends the companion to the skills `joshu-media-requests` and `joshu-video-ad` ([`whiteboard-media.md`](whiteboard-media.md)). Skill `joshu-content-router` tells the companion when and how to use the router tools, lists the default hints (for example "Seedance for the best video"), and tells how to write a hint of the owner into the box skill `joshu-content-cache`. Skill `joshu-social-posts` has the rule for a link to one post on Instagram, Facebook, TikTok, YouTube, Threads, or LinkedIn: the provider endpoint of the route cache for the post details, the transcript, and the comments, the limit of five calls for each link, and the fallback to the shared browser.
- **Data Bodega client** (`src/contentRouter/client.ts`). The client of the router call route and of the public catalog routes of the control plane, used by the social sources and the media route. It runs in the Joshu API, never in Hermes.
- **Media plugin `joshu-media`** (`.hermes/plugins/joshu-media/`) and the media route (`src/contentRouter/media.ts`). The plugin is the image provider and the video provider `joshu` of the Hermes tools `image_generate` and `video_generate`. It also has the tool `media_make`, which makes a picture, a video, or an audio file and can put the file on a whiteboard as a media card. The media cards are in [`whiteboard-media.md`](whiteboard-media.md).

## Theory of operation

### Modes

Each provider has a mode in its own setting (`JOSHU_FAL_MODE`, `JOSHU_ROUTER_MODE`). The box reads the provision file first and the process env second. A box needs no setting of its own: when the mode is not set, a fleet box (it has `CONTROL_PLANE_URL` and `INSTANCE_AGENT_TOKEN`) uses `relay`, and a self-hosted box uses `direct`. When `JOSHU_<ID>_RELAY_URL` is not set, the relay URL is `<CONTROL_PLANE_URL>/api/instances/providers/<id>/mcp`. Set `JOSHU_<ID>_MODE=off` only to turn a provider off on one box.

| Mode | Who | What Hermes calls |
|------|-----|-------------------|
| `relay` | A fleet box. The control plane writes the mode, the relay URL, and the usage summary URL at provision. | The local metered MCP relay on the port of the provider. The box ignores a provider key in the instance env. |
| `direct` | A self-hosted box. This is the default when the setting is missing. | The MCP URL of the provider (`https://mcp.fal.ai/mcp`, `https://hello.joshu.me/api/router/mcp`) with `Authorization: Bearer <key>`. The owner saves the key in Connectors, or sets `FAL_KEY` or `JOSHU_ROUTER_API_KEY` in the env. |
| `off` | A box where the provider is turned off. | Nothing. The MCP server is disabled. |

### When the toolset is on

At each gateway sync, the box first refreshes the usage summary when at least one provider is in relay mode. Then, for each provider, the toolset is on only when all of these are true:

1. The mode is not `off`.
2. The owner has not turned the provider off in Connectors. The owner switch is `FAL_MCP_USER_ENABLED` or `ROUTER_MCP_USER_ENABLED` in `connectors-providers.env` of the Joshu state folder. In relay mode, the default is on. In direct mode, the default follows whether a key is saved.
3. In relay mode: the relay URL is set, and the last usage summary shows a balance above zero. Before the first usage summary, the toolset is off.
4. In direct mode: a key is saved.

When a toolset is off, the sync sets `enabled: false` on its MCP server and removes the toolset from the toolset list. The toolset of one provider does not change the other provider.

### One router call on a fleet box

1. The owner sends a link to an Instagram reel and asks what the video says. Skill `joshu-social-posts` tells the companion to read the route cache, and to call `mcp__joshu_router__call` with `endpoint` `scrapecreators.x.v2-instagram-media-transcript` (the entry `instagram video transcript`) and `params` `{"url": "<link>"}`.
2. Hermes sends the MCP call to the local metered MCP relay of Data Bodega on port 8798.
3. The relay sends `tools/call` as JSON-RPC to `JOSHU_ROUTER_RELAY_URL`, the router path of the metered MCP relay route of the control plane, with the agent token of the box.
4. Data Bodega checks the balance of the usage wallet against the price of the provider endpoint, calls the cheapest channel that works, and takes the cost plus the router markup from the usage wallet. The reply is the reply of the provider, without the envelope of the channel.
5. The relay gives the reply to Hermes. When the control plane refuses the call, the relay gives Hermes an error result with the reason, for example `insufficient_balance`.
6. The companion answers from the transcript. When Data Bodega is off, has no provider endpoint for the site, or returns no data, the companion opens the link in the shared browser instead.

### One picture or video

The Hermes tools `image_generate` and `video_generate` take this path. For a file that the owner asks for, the skills send the companion to the tool `media_make` (section "One file for a whiteboard"), so this path is for a skill or a call that uses no whiteboard.

1. Hermes calls its tool `image_generate` for a picture of a red bicycle. The gateway sync set `image_gen.provider` to `joshu`, so Hermes gives the call to the image provider of plugin `joshu-media`.
2. The plugin posts the prompt, the options, and the provider endpoint, when the request names one, to `POST /api/router/media` of the Joshu API on localhost.
3. The Joshu API calls the router call route with capability `image.generate` (or `video.generate`) and provider endpoint `auto`, or the provider endpoint of a hint. A video can take up to 10 minutes.
4. Data Bodega reaches fal.ai and returns the fal result. The Joshu API downloads the file from the link in the result, saves it on the Desktop of the owner, and returns the path.
5. Hermes gets the path in its normal result shape and sends the file to the owner.

The tool `video_generate` of the pinned Hermes has an argument `model`, so the companion can pass the provider endpoint of a hint, for example a Seedance endpoint for "the best video". The tool `image_generate` has no such argument, so a picture uses `auto` unless `image_gen.model` is set in the Hermes configuration.

The gateway sync turns the media backend on together with the toolset `mcp-joshu-router`: it adds `joshu-media` to `plugins.enabled`, sets `image_gen.provider` and `video_gen.provider` to `joshu`, and adds the toolsets `image_gen`, `video_gen`, and `joshu-media`. Toolset `joshu-media` has the tool `media_make`. The sync also adds it to `platform_toolsets.api_server`, because the list of a platform replaces the global list for jChat, the phone, and text messages. When the router toolset is off, the sync removes the plugin, the toolset `joshu-media`, and the provider `joshu`, so Hermes has no media tool that would fail on each call. A media provider that the owner chose stays.

### One file for a whiteboard

1. The owner asks for a clip of scene 2 of a video ad. The companion calls the tool `media_make` with the kind `video`, the request text, the provider endpoint, the whiteboard, a description, the scene, and the media card of the product photo as a reference input: `inputs: {"image_url": "obj-0002"}`.
2. The tool posts the request to `POST /api/router/media` of the Joshu API on localhost.
3. Before the purchase, the media route checks the request. The whiteboard must exist, the storyboard must have the row, and each reference input must be a media card of kind picture on the same whiteboard. The provider endpoint must be in the catalog under a capability of the kind: `image.generate`, `image.from_image`, or a capability that starts with `image-gen.` for a picture, `video.generate` or `video.from_image` for a video, and a capability that starts with `voice-gen.` or `music-gen.` for audio. A request with `inputs` needs a provider endpoint of capability `image.from_image` or `video.from_image`, and each name of `inputs` must be an input that the catalog lists for it. Another provider endpoint would make the file without the picture and still answer with a file, and the companion would tell the owner that it used the picture. A refused request costs nothing.
4. For each reference input, the route makes a JPEG copy of the picture with a longest side of 1536 pixels (`makeReferenceCopy`, ffmpeg) and puts the copy into the parameters of the purchase as a data URI, under the name that the request gives.
5. The route calls Data Bodega with the options, the reference copies, and the request text. The request text goes as input `prompt`, unless the catalog lists the inputs of the provider endpoint and `prompt` is not one of them. A voice provider endpoint, for example, takes its words as `text`, and the companion passes them in the options. The route then finds the file in the reply (`findMediaInReply`). A link goes through the safe download. Data inside the reply is decoded. Audio that a browser cannot play, for example raw samples, becomes an MP3 file (`convertAudioToMp3`, ffmpeg).
6. The route writes the file into the media folder of the whiteboard and calls the media service, which checks the file, gives it its final name, makes the thumbnail, and adds the media card. With a scene, the media card belongs to the row of that scene.
7. The answer has the id of the media card, the path of the media file, the whiteboard link, and the cost. It never has file data.

A request without a whiteboard works as in section "One picture or video": the file goes to the Desktop, and no media card is made. An audio request always needs a provider endpoint, because Data Bodega picks none for audio.

How the route finds the file in a reply, in the order of the reply: a text that is a link whose path ends in an extension of the kind; an object that has a media type of the kind and a link; an object that has a media type of the kind and base64 text; a data URI of the kind. When none is there, the first link below a field whose name tells the kind is used, for example `video.url`. The three replies that were seen on a box fit the rule: fal.ai gives `images[0].url` or `video.url` with a `content_type`, and the MiniMax voice gives a link in `data.audio` whose path ends in `.mp3`. The path for data inside a reply is tested with the answer shape that the catalog describes for the Gemini voice and for music, and not yet with a real reply.

### The social sources when the usage wallet is empty

Data Bodega answers HTTP 402 when the balance is lower than the price of a call. The client of Data Bodega (`src/contentRouter/client.ts`) turns HTTP 402 into a `RouterError` of kind `usage wallet empty`, and makes no retry. The source gets the state "could not be reached" with engine status `usage wallet empty`, and the other sources of the run continue. `sourceListHtml` in `src/research/template.ts` writes the list "Sources searched" of a Research report and of a report update, with one line for each state. Such a source is on the line "Could not be reached because the usage wallet is empty", which links to the usage billing page of the control plane (`controlPlaneUsageDashboardUrl()`). On a self-hosted box without a router API key, the social sources are on the line that says that the social sources need a router API key in Connectors.

## Design decisions

### 2026-10-31: One set of functions for each metered provider

The functions of `src/meteredProviders/config.ts` take a provider definition, and each definition holds the names of its settings. The second provider was one new definition and no new function.

Alternatives: copy each fal function for the second provider. Rejected, because each later provider would add the same copies again, and the copies would drift.

### 2026-10-31: One start script for each provider

`scripts/start-metered-mcp-relay.sh <provider id> <port>` starts the local metered MCP relay of any provider, with one PID file and one log file for each provider in `~/.joshu/`. The MCP supervisor passes the id and the port of each definition, so the port is written once, in the definition. `scripts/start-fal-mcp-relay.sh` stays as a one-line wrapper, because older release images and runbooks name it.

Alternatives: one start script for each provider. Rejected for the same reason as the functions.

### 2026-10-31: One usage summary for all providers

The usage summary of the control plane has one balance for the owner, and the balance pays for each provider. The box keeps one cache, and uses the first usage summary URL that is set. Each provider still has its own usage summary setting, so that each provider has the same three settings.

### 2026-11-01: Data Bodega replaces treg as a metered provider

The box has one data provider, `router`, with toolset `mcp-joshu-router`, the local relay on port 8798, and the settings `JOSHU_ROUTER_MODE`, `JOSHU_ROUTER_RELAY_URL`, and `JOSHU_ROUTER_USAGE_SUMMARY_URL`. Treg is now one channel of Data Bodega on the control plane, and the box never calls treg itself. A self-hosted box connects to `https://hello.joshu.me/api/router/mcp` with the router API key of the owner (`JOSHU_ROUTER_API_KEY`), so it uses the same catalog and the same tools as a fleet box, and Data Bodega takes the cost from the usage wallet of that owner. The gateway sync removes the MCP server and the toolset of the old provider `treg`.

Alternatives: keep `treg` next to `router`. Rejected, because the companion would see two catalogs that overlap, and the owner would see two cards. A treg token on a self-hosted box was rejected for the same reason, and because it would give a self-hosted box a different catalog from a fleet box.

### 2026-11-01: Hermes media goes through the plugin `joshu-media`

Plugin `joshu-media` registers an image provider and a video provider named `joshu`. Each provider posts to `POST /api/router/media` of the Joshu API, which calls Data Bodega with capability `image.generate` or `video.generate`, waits for the result, and saves the file on the Desktop. So the Hermes tools `image_generate` and `video_generate` work on a fleet box with no fal.ai key on the box, and each picture or video takes its cost from the usage wallet. The plugin calls the Joshu API and not the control plane, so the agent token stays out of the Hermes environment.

The media route downloads the file only from an `https` link to a public host, checks the address of the host and of each redirect, and stops at 25 MB for an image and 200 MB for a video, because the link comes from the reply of a provider. It accepts a provider endpoint only when the catalog of Data Bodega lists it under a capability of the kind of the request, so a request cannot reach another paid endpoint.

Alternatives: the managed tool gateway of Hermes. Rejected, because Hermes uses it only with a Nous Portal account. The fal tools of `mcp-fal` stay for the companion, but the Hermes media tools are the ones that skills and the Hermes model know.

### 2026-11-30: One call makes the file and the media card

The media route takes a whiteboard, a description, and a scene, and it adds the media card before it answers. The companion has one tool for it, `media_make`.

Why one call: an earlier agent of ours made the file with one tool and registered it with a second tool, and it needed a guard that sent the model back when it forgot the second tool. One call needs no guard. The route also checks the whiteboard and the storyboard row before the purchase, so a wrong request costs nothing.

Why a tool of our plugin and not the router tool of the MCP server: the reply of a voice purchase can be megabytes of base64 text. That text must not enter the context of the model, and the model has no safe way to save it.

Why no rule for each provider in the code that reads a reply: a new provider endpoint in the catalog must work without a release of the box. The cost is that a reply with an unusual shape gives the error "the reply has no file", and the purchase is paid.

When the media card cannot be added after the purchase, the paid file stays in the media folder under the name `incoming-<random>.<extension>`, and the error names it. Action `addMedia` of jWhiteboard can then add its media card. Only a file that is not usable, for example a page of text behind a picture link, is removed.

The limits are 25 MB for a picture, 25 MB for an audio file, and 200 MB for a video. An error names the limit.

Alternatives:

- A change of the Hermes tools `image_generate` and `video_generate`. Rejected, because their arguments are fixed in the pinned Hermes, and Hermes has no tool for audio that fits music.
- The Hermes hook for text to speech. Rejected, because it covers a voice and no music, and it has no argument for a whiteboard.

### 2026-11-30: A reference input is a media card, sent as a small copy

`inputs` maps the name of an input of the provider endpoint to one media card id or a list of ids. The route accepts at most four ids, only media cards of kind picture, and only media cards of the whiteboard of the request. A value that is not a media card id, for example a file path or a link, is refused.

Why ids and no paths: a request can then send only a file that the owner or the companion put on that whiteboard. No other file of the Owner Desktop can leave the box through this route.

Why a small copy: a call of the control plane has a size limit of a few megabytes, and a photo from a phone is larger. A copy with a longest side of 1536 pixels is under one megabyte. A test purchase on a box showed that fal.ai accepts a picture as a data URI for a video from a picture.

Why a request with `inputs` needs a provider endpoint: the name of an input, for example `image_url`, comes from the provider endpoint, so `auto` cannot know it.

Alternative: a route of the control plane that uploads a reference file to the provider and returns a link. Not chosen, because it needs a change in a second repository. It is the fallback when a provider endpoint refuses a data URI.

### 2026-11-30: A reference picture is marked on its media card

A request for a picture can have `role: "reference"`. The media card then has the role reference picture. The companion reads the step of a video ad from the whiteboard, and the reference pictures are one of the steps, so the mark must be on the whiteboard and not in the memory of a session.

### 2026-10-31: The rule for social post links is a factory skill

The rule goes into the factory skill `joshu-social-posts`, which reaches each box through the skills seed. The skill points to the route cache, which starts with the ScrapeCreators provider endpoint of each site and job, so the companion does not search the catalog of Data Bodega for each link, and it uses provider endpoints with a fixed price.

Alternatives: add the rule to a skill that a companion wrote on one box. Rejected, because such a skill is not in the repository and does not reach the other boxes.

### 2026-12-15: Data Bodega first for specialized data

HERMES.md has section "Where to look something up" (`lookupContextLines` in `src/hermesContextFile.ts`). The companion asks whether the information is specialized information that people normally pay for, or get from a dedicated tool. If so, it searches the catalog of Data Bodega first, which is free. If not, it uses web search. The shared browser comes last, or when the job is to do something on a site.

Why a question and not a list of topics: the catalog changes each day, and the model knows which kinds of information people pay for. Why in HERMES.md and not only in the skill: the model picks a tool before it opens a skill. A companion used the shared browser for a domain rating although the catalog has that score, because the skill index shows only 60 characters of a description, and those characters did not say what the skill is for. The description of skill `joshu-content-router` now fits in 60 characters and names Data Bodega.

Alternatives: the free tools first, then Data Bodega. This was the earlier rule. Rejected, because in that case the shared browser needed six calls for the score of one site, and one router call gives the same kind of score for less than a cent. A fixed order with Data Bodega before web search for each question was rejected, because most questions need only a free web search. A guard in the code that blocks the shared browser was rejected, because the model can judge this.

### 2026-10-31: The social sources name an empty usage wallet

HTTP 402 from Data Bodega becomes the failure kind `usage wallet empty`, and the source list of the report links to the usage billing page. The source state stays "could not be reached", so the code that ranks source states does not change.

Alternatives: leave HTTP 402 as a plain error. Rejected, because the owner then sees "could not be reached" and cannot know that money fixes it.

## Limits and failure modes

- **Empty usage wallet.** The toolsets of the metered providers and the Hermes media tools are off, and the social sources of Research reports return nothing. The rest of a Research report still works. The toolsets come back at the next gateway sync after the owner adds money.
- **Stale balance.** The usage summary cache is 15 seconds old at most, and the toolset changes only at a gateway sync. A call can still reach the control plane after the balance went to zero. The control plane then refuses the call with `insufficient_balance` before it calls the provider.
- **Control plane not reachable.** The usage summary keeps its last value. Calls through the relay fail, and the companion uses the shared browser for social post links.
- **Relay process stops.** The MCP supervisor restarts it within a minute. Until Hermes connects again, the tools of the provider fail.
- **Large replies.** A page of comments can be long. The relay gives it to Hermes unchanged, and the skill asks for comments only when the owner asks about them.
- **Slow video.** A video can take minutes. The media route waits up to 10 minutes, and the plugin waits up to 11 minutes for the Joshu API.
- **Bad key on a self-hosted box.** When the owner turns a provider on in direct mode, the box probes the MCP URL of the provider with the key and refuses to turn it on after HTTP 401 or 403.
- **The relay of the control plane bills one call for each request.** The box sends one tool call for each request.

## Code map

| Area | Path |
|------|------|
| Provider definitions and modes | `src/meteredProviders/config.ts` |
| Hermes MCP servers and toolsets | `src/meteredProviders/hermesConfig.ts`, called from `src/hermesApi.ts` |
| Managed MCP server names | `src/hermesMcpAllowlist.ts` |
| Local metered MCP relay | `scripts/lib/metered-mcp-relay.mjs` |
| Start scripts | `scripts/start-metered-mcp-relay.sh`, `scripts/start-fal-mcp-relay.sh` |
| Supervisor and health | `src/mcpSupervisor.ts`, `src/mcpDependencyHealth.ts` |
| Connectors REST | `src/connectors/meteredProviderRoutes.ts` (`GET /api/connectors/providers`, `POST …/providers/:id/toggle`, `POST …/providers/:id/setup`) |
| Connectors card | `apps/connectors/src/main.tsx` |
| Skills | `integrations/hermes/skills/research/joshu-content-router/SKILL.md`, `integrations/hermes/skills/research/joshu-social-posts/SKILL.md` |
| Data Bodega client and HTTP 402 | `src/contentRouter/client.ts`, `src/research/template.ts` (`sourceListHtml`) |
| Media plugin and media route | `.hermes/plugins/joshu-media/` (`providers.py`, and `tools.py` for `media_make`), `src/contentRouter/media.ts` (`POST /api/router/media`, `findMediaInReply`), `makeReferenceCopy` and `convertAudioToMp3` in `src/excalidraw/mediaTools.ts`, `syncMediaBackend` in `src/meteredProviders/hermesConfig.ts` |
| Tests | `npm run test:metered-providers-config`, `npm run test:content-router`, `npm run test:joshu-media`, `npm run test:research-social` |

Settings of a fleet box, which the control plane writes:

| Setting | Purpose |
|---------|---------|
| `JOSHU_FAL_MODE`, `JOSHU_ROUTER_MODE` | Optional. `relay`, `direct`, or `off`. Default: `relay` on a fleet box, `direct` on a self-hosted box |
| `JOSHU_FAL_RELAY_URL`, `JOSHU_ROUTER_RELAY_URL` | Optional. The metered MCP relay route of the control plane for the provider. Default: from `CONTROL_PLANE_URL` |
| `JOSHU_FAL_USAGE_SUMMARY_URL`, `JOSHU_ROUTER_USAGE_SUMMARY_URL` | The usage summary of the control plane |
| `JOSHU_INSTANCE_ID`, `INSTANCE_AGENT_TOKEN` | The agent token for the relay and the usage summary |
| `JOSHU_FAL_MCP_HTTP_URL`, `JOSHU_ROUTER_MCP_HTTP_URL` | Optional. Another base URL for the local relay (default `http://127.0.0.1:8797` and `http://127.0.0.1:8798`) |
| `JOSHU_ROUTER_URL` | Optional. Another base URL of Data Bodega for the client of the Joshu API (default `CONTROL_PLANE_URL` on a fleet box, `https://hello.joshu.me` on a self-hosted box) |

Keys of a self-hosted box: `FAL_KEY` (or `FAL_API_KEY`) and `JOSHU_ROUTER_API_KEY`, in Connectors or in the env.

To run a laptop as a fleet box against the production control plane, the control plane repository has `scripts/issue-local-dev-relay-env.ts <box>`. The script writes `.local/instance.env`, which Joshu reads through `JOSHU_COMPOSE_ENV_FILE`. The script makes a new agent token, so a live box with the same name stops working until it gets the new token.
