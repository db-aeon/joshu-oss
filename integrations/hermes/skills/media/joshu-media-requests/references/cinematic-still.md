# A picture that looks like a film still

Read this file when the owner asks for a picture that must look like a frame of a film, and for each reference picture of a video ad. The file has templates with blanks. Fill each blank, keep the order, and leave out a part that the picture does not need.

Note: form prompts more like systems or directions, fill in the blanks and expand where necessary.

FILL-IN GUIDE:
- Replace every `[PLACEHOLDER]` with your specifics.
- Keep the headings/ordering; it makes the prompt easy for a model to follow.
- When in doubt: be concrete (materials, era, lens, lighting direction, weather).

CODE-DERIVED PROMPT FORMAT EXAMPLES (TEMPLATES):
- Keep the structure tight: try not to add extra commentary between bracketed fields.
- Prefer **one clear subject** per image prompt (especially for “Photograph of …”).

1) Cinematographer “styling” template (used to generate a reusable style suffix):
`Cinematic Still of [SUBJECT], [POSE OR ACTION], [SETTING/BACKGROUND], [CAMERA ANGLE], [LIGHTING]. Cinematographer notes: [CAMERA PROPERTIES], [FILM PROPERTIES], [COLOR GRADING], in style of [STYLE].`

2) Scene illustration template (used to illustrate a specific scene):
`Photograph of [SUBJECT], [POSE OR ACTION, WITH PROP IF APPLICABLE], [SET or SETTING/BACKGROUND], [CAMERA ANGLE], [LIGHTING].`

ALLOWED VALUES / OPTION SETS (FROM CODE):
Camera angles (pick one):
- Extreme Close-Up
- Medium Close Up
- Medium Long-Shot
- Close-Up
- Medium Shot
- Wide Shot
- Ultra-Wide Shot
- Over-the Shoulder Shot
- Two Shot
- Symmetrical Shot
- Asymmetrical Shot

Camera properties (examples — mix and match):
- Camera body: Aaton LTR, ARRI ALEXA 65, Bolex H16, RED Digital Cinema Camera, Canon EOS 5D, Fujifilm X-T4, Hasselblad X1D II, Lumix GH5, Pentax 645Z, Super 8 Camera, Technicolor Camera, IMAX Camera, Arri Alexa, Blackmagic Ursa Mini Pro
- Lens focal length: pick any lens from `[10mm–500mm]` (example: `[35mm]`)
- Aperture: pick an f-stop between `[f/1–f/22]` (example: `[f/2.8]`) — lower f-stop = shallower depth of field

Film properties (examples):
- Kodak Portra 400
- Ilford HP5
- Eastman EXR 100T
- Kodak Vision2 500T
- Kodak Vision 2 200T

Color grading (pick one):
- Warm Vintage Color Grading
- Cool Modern Color Grading
- Sepia Color Grading
- High Contrast Color Grading
- Pastel Dream Color Grading
- Desaturated Matte Color Grading
- Vibrant Pop Color Grading
- Teal and Orange Color Grading
- Naturalistic Color Grading
- Black and White Color Grading
- Autochrome

Style (examples):
- A director or cinematographer reference: `in style of [DIRECTOR_OR_CINEMATOGRAPHER]`
- Or an era + genre + medium: `in the style of a [1990s action movie]` / `a [2010s drama TV show]` / `a [1950s sci-fi film]`

SCENE PROMPT CONSTRAINTS (FROM CODE):
- Use **one and only one** primary subject/actor when the scene calls for it, and **use the actor’s name** if applicable.
- If relevant, explicitly indicate whether the actor is **speaking**.
- Prefer expressive actions (often smiling/talking) unless the story clearly calls for something else.
- Try to avoid mirrors.
- Target length (scene prompt): approximately `[~120 words]`.

DIRECTIVE:
Generate a `[QUALITY_LEVEL]` `[REALISM_LEVEL]` cinematic film still.
`[SHOT_DESCRIPTION]` (e.g., “[COMPOSITION] of [SUBJECT_A] vs [SUBJECT_B] in [SETTING], captured at [TIME_OF_DAY]”).

SUBJECT/CHARACTER DEFINITIONS:
Character A (`[POSITION_IN_FRAME]`):
- Identity/archetype: `[CHARACTER_A_ARCHETYPE]`
- Age / build / height: `[CHARACTER_A_AGE]`, `[CHARACTER_A_BUILD]`, `[CHARACTER_A_HEIGHT]`
- Wardrobe/props: `[CHARACTER_A_WARDROBE]`, `[CHARACTER_A_PROPS]`
- Pose/action: `[CHARACTER_A_POSE]`
- Defining details: `[CHARACTER_A_DISTINCTIVE_DETAILS]` (scars, accessories, texture, grime, etc.)

Character B (`[POSITION_IN_FRAME]`):
- Identity/archetype: `[CHARACTER_B_ARCHETYPE]`
- Scale / silhouette: `[CHARACTER_B_SCALE]`, `[CHARACTER_B_SILHOUETTE]`
- Wardrobe/props: `[CHARACTER_B_WARDROBE]`, `[CHARACTER_B_PROPS]`
- Pose/action: `[CHARACTER_B_POSE]`
- Surface/material detail: `[CHARACTER_B_SURFACE_DETAILS]` (skin/fabric/metal wear, dust, micro-texture)

SCENE & LAYOUT:
Composition:
- Camera angle: `[CAMERA_ANGLE]` (e.g., strict side-profile, 3/4 profile, low-angle)
- Aspect ratio / format: `[ASPECT_RATIO]` (e.g., anamorphic 2.39:1)
- Spatial relationships: `[BLOCKING_AND_SYMMETRY]` (equal height, mirrored stance, strong leading lines, etc.)

Framing:
- Shot size: `[SHOT_SIZE]` (wide / medium-wide / medium / close-up)
- Primary tension point: `[TENSION_FOCAL_POINT]` (negative space, eye-line gap, object between them, etc.)

Environment:
- Era & location: `[ERA]`, `[LOCATION_TYPE]`
- Mood/atmosphere: `[AMBIENCE]` (silent, crowded, foggy, stormy, sterile, etc.)
- Environmental motion: `[ENVIRONMENTAL_MOTION]` (wind-blown dust, rain streaks, drifting snow, neon flicker)
- Key set dressing: `[SET_DRESSING_DETAILS]` (street props, signage, debris, vehicles, architecture)

TECHNICAL SPECS:
Camera:
- Capture medium: `[CAPTURE_MEDIUM]` (35mm film / digital cinema / large format)
- Film stock or sensor look: `[FILM_STOCK_OR_SENSOR]`
- Lens: `[LENS_SYSTEM]` (anamorphic/spherical), `[FOCAL_LENGTH]`, `[APERTURE]`
- Focus: `[FOCUS_BEHAVIOR]` (sharp on both subjects, shallow DOF on A, rack focus, background falloff)
- Texture: `[GRAIN_AND_SHARPNESS]` (fine grain, halation, crisp micro-contrast, etc.)

Lighting:
- Key source: `[KEY_LIGHT_SOURCE]` (sun, practicals, neon, moonlight, softbox)
- Direction & quality: `[LIGHT_DIRECTION_AND_QUALITY]` (top-down harsh, side-lit soft, backlit rim, etc.)
- Contrast level: `[CONTRAST_LEVEL]` (high contrast, soft rolloff, deep shadows)
- Practical effects: `[OPTICAL_OR_ATMOSPHERIC_EFFECTS]` (heat shimmer, volumetric beams, lens flare, haze)

Style:
- Genre/aesthetic: `[GENRE_AESTHETIC]` (noir, sci-fi, western, prestige drama, docu-real)
- Color palette: `[COLOR_PALETTE]` (desaturated ochres, teal-orange, monochrome, pastel neon, etc.)
- Finishing: `[COLOR_GRADE_NOTES]` (bleach bypass, film emulation, muted highlights, lifted blacks)

