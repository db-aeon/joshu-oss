# A voiceover

Read this file before you make a voiceover.

## The inputs of the provider endpoint

Read the inputs and the example of the provider endpoint with `mcp__joshu_router__catalog_get` before the first call. A voice provider endpoint often has no input `prompt`. It takes the words under another name, for example `text`, and it needs more inputs, for example the model, the voice, and the form of the answer. Pass each required input in `options`, with the values of the example where you have no reason for another value:

```json
{
  "kind": "audio",
  "prompt": "Welcome to the spring sale.",
  "endpoint": "<a voice provider endpoint>",
  "options": {
    "text": "Welcome to the spring sale.",
    "model": "<the model of the example>",
    "output_format": "url",
    "voice_setting": { "voice_id": "<a voice>", "speed": 1, "vol": 1, "pitch": 0 }
  },
  "board": "Planning/Spring campaign.excalidraw",
  "description": "Voiceover, calm voice: Welcome to the spring sale"
}
```

The names in this example are from one provider. Use the names of the provider endpoint that you call.

## The words

- `prompt` is the words that the voice says, and nothing else. Do not put a direction such as "say calmly" into the words, unless the inputs of the provider endpoint say that it reads directions.
- Write the words as people speak. Write numbers, dates, and short forms as words when the way to say them is not clear: "twenty twenty-six", "doctor Lee".
- Use commas and periods for the pauses. A new sentence gives a longer pause.
- A voice speaks about 150 words in one minute. Tell the owner when the words do not fit the length that the owner asked for, and do not cut the words yourself.

## The voice

- The kind of voice (low, calm, young, a language, an accent) is an input of the provider endpoint, often named `voice_id` or `voice`. Read the inputs with `mcp__joshu_router__catalog_get`.
- When the provider has a list of voices, look in the catalog for a provider endpoint that lists them. Pick the voice that fits the words of the owner ("a calm, low voice"). Tell the owner which voice you picked.
- Speed, pitch, and feeling are inputs of some provider endpoints. Set them only when the owner asked for them.

## The answer of the provider

When the provider endpoint has an input for the form of the answer, ask for a link, for example `"output_format": "url"`. The box then downloads an audio file that a browser can play.

## The description

Write what the voiceover says in a few words, and the voice: "Voiceover, calm low voice: Welcome to the spring sale".
