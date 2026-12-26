---
name: joshu-content-router
description: "Data Bodega: specialized data you'd pay or need a tool for."
metadata:
  hermes:
    category: research
    version: "1.2.0"
---

# Content router (Data Bodega)

The content router is a service of Joshu. Its public name is Data Bodega: use that name when you talk to the owner. It has one catalog of the data and media that the box can ask for, and one call that picks the cheapest working way to reach each provider endpoint. Each call takes the provider price plus the router markup from the usage wallet of the owner. The web search of the box (You.com or Exa) is a base source: it does not go through the content router and costs the owner nothing. News, research papers, stock prices, and SEC filings of a Research report go through the content router.

Use this skill when:

- you start a Research report or a recurring report (tools `research_report_make` and `research_recurring_save`): pass the hints that fit (section 4);
- the owner asks for a picture, a video, a voiceover, or music (section 5 sends you to the skill for it);
- you look up specialized information that people normally pay for, or get from a dedicated tool, for example the domain authority or the backlinks of a site, the profile of a company, the reviews of a product, the odds of a prediction market, or the posts of one account. Search the catalog before web search and before the browser;
- the owner tells you which source to use for a kind of request (section 6).

For a link to one social post, use skill `joshu-social-posts`.

## 1. Check that the content router is on

The content router is on when you have the tools of toolset `mcp-joshu-router`:

- `mcp__joshu_router__catalog_search` with `q` (words) and `limit`: finds capabilities and provider endpoints, with the price, the success rate, and the latency of each one. Free.
- `mcp__joshu_router__catalog_get` with `endpoint_id` or `capability_id`: the inputs and an example reply of one provider endpoint. Free.
- `mcp__joshu_router__call` with `endpoint` (a provider endpoint id, or `auto` with `capability`) and `params`: calls the provider endpoint. Costs money.

When you do not have these tools, the content router is off, or the usage wallet is empty. Use web search and the browser, and tell the owner when it matters, for example when the owner asks for a video: Data Bodega is not available now, and the owner can check the usage wallet and the switch in Connectors.

## 2. Make a call

1. Look for the job in the route cache first: `~/.hermes/skills/joshu-content-cache/references/routes.json` maps a kind of goal (for example "youtube videos" or "instagram video transcript") to a provider endpoint and the input name of the query.
2. When the route cache has no entry, call `mcp__joshu_router__catalog_search` with a few words about the job. Pick a provider endpoint with a low price and a high success rate. Read its inputs with `mcp__joshu_router__catalog_get` before the first call.
3. Call `mcp__joshu_router__call`. Make at most five paid calls for one request of the owner, unless the owner asks for more. When you stop at the limit and more data is available, tell the owner.
4. When you need the same data for many items, look for a provider endpoint that takes a list, for example `targets` with up to 1000 domains. One call for the list is one paid call.
5. When the catalog has no provider endpoint for the job, or the call fails, use web search, then the browser. Tell the owner when you could not get the data.

When a call fails with `insufficient_balance` (HTTP 402), the usage wallet is empty. Tell the owner that they can add money on the usage billing page of their Joshu account. Do not try again.

## Default social goals

The social posts of each Research report and each report update come from these goals, with the social query of the report. The Joshu API reads this table, so a change here changes the default goals of each report.

| Id | Goal | Label |
|----|------|-------|
| reddit | Reddit posts | Reddit |
| youtube | YouTube videos | YouTube |
| tiktok | TikTok videos | TikTok |
| instagram | Instagram reels | Instagram |
| x | X posts | X |

## 3. Default hints

A hint is one short line that adds a kind of source to a request or names the provider to prefer for it. These hints hold for every owner:

- Seedance for the best video.
- Polymarket for prediction market odds on political topics.

The hints of the owner are in section "Hints of the owner" of skill `joshu-content-cache`. A hint of the owner wins over a default hint.

## 4. Pass hints to the research tools

Before you call `research_report_make` or `research_recurring_save`, read the default hints above and the hints of the owner. Pass each hint that fits the topic in argument `hints`, word for word. Examples:

- The owner asks for research on the 2028 primaries: pass `["Polymarket for prediction market odds on political topics"]`. The report then gets a goal "prediction market odds" with the odds of each market.
- The owner asks for research on electric bike subscriptions: no default hint fits, so leave out `hints`.

Do not pass a hint that does not fit: each extra goal costs money on each report.

## 5. Pictures, videos, voiceovers, and music

When the owner asks for a picture, a video clip, a voiceover, or a piece of music, use skill `joshu-media-requests`. It makes the file with the tool `media_make`, tells when the file also goes on a whiteboard of jWhiteboard as a media card, and tells how to answer on each channel. For a video ad, or another video with more than one scene, use skill `joshu-video-ad`.

- Each file takes its cost from the usage wallet, like each other call of the content router.
- Without a hint, leave out `endpoint` for a picture or a video: the content router picks with `auto`. A voiceover or music always needs a provider endpoint.
- When a hint names a provider for the request, for example "Seedance for the best video" when the owner asks for the best quality video, find its provider endpoint with `mcp__joshu_router__catalog_search` (words "seedance video") and pass the id in argument `endpoint` of `media_make`.
- Do not use `mcp__joshu_router__call` for a media file. The reply can hold the whole file, and the file would get no media card.

The Hermes tools `image_generate` and `video_generate` also go through the content router and save the file on the Desktop of the owner. They add no media card and make no audio, so use `media_make` for a file that the owner asks for.

## 6. Write a hint of the owner

When the owner tells you which source to use for a kind of request, for example "use Polymarket for election odds" or "for videos, always use Veo", add one line to section "Hints of the owner" of `~/.hermes/skills/joshu-content-cache/SKILL.md` with `skill_manage` (action `patch`). Write the hint in the form "<provider> for <kind of request>". Then tell the owner that you will use it from now on.

Do not edit the files in `~/.hermes/skills/joshu-content-cache/references/`. The Joshu API writes them.
