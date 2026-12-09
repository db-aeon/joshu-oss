# A piece of music

Read this file before you make music.

## The inputs of the provider endpoint

Read the inputs and the example of the provider endpoint with `mcp__joshu_router__catalog_get` before the first call, and pass each required input in `options`. When the provider endpoint has no input `prompt`, pass the request text in `options` under the name that the catalog lists.

## The request text

Describe the music in plain words, in this order:

1. the kind of music and the mood: "slow, calm piano music";
2. the instruments: "solo piano, soft strings in the second half";
3. the speed: "slow, about 70 beats in one minute";
4. how it starts and how it ends: "starts quietly, ends on one long note";
5. what it must not have: "no drums, no voice".

Say "instrumental" or "no voice" when the owner did not ask for singing. Do not name an artist or a song. Describe the sound in place of the name.

## The length

The length is an input of the provider endpoint, or the provider endpoint makes one fixed length. Read the inputs with `mcp__joshu_router__catalog_get`. When the provider endpoint cannot make the length that the owner asked for, tell the owner the length that it can make, and ask before the purchase.

## A long piece

A long piece of music can be too large for one purchase, or the provider can take too long. When a purchase fails for this reason, tell the owner, and offer a shorter piece. Do not buy several short pieces in its place unasked.

## Music for a video

You cannot put music under a clip. When the owner asks for music for a video, make the music as its own file with the length of the video, and tell the owner that the music and the clips are separate files on the whiteboard.

## The description

Write the kind, the mood, and the length: "Slow piano music, calm, 30 seconds".
