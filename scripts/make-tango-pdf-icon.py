#!/usr/bin/env python3
"""Draw the PDF icon of the box desktop in the Tango style.

Tango has no PDF icon, so this script takes the Tango page icon
(mimetypes/text-x-generic.png) and draws a red band with the letters "PDF" on it.
The colors are the scarlet red of the Tango palette. The letters use the default
font of Pillow (Aileron, public domain), so the icon stays free of any font license.
The Tango icons are public domain too.

Usage: python3 scripts/make-tango-pdf-icon.py
Writes arozos/tango-icons-joshu/mimetypes/application-pdf.png (256 x 256 pixels).
Needs Pillow 10.1 or later.
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "arozos" / "tango-icons" / "mimetypes" / "text-x-generic.png"
TARGET = ROOT / "arozos" / "tango-icons-joshu" / "mimetypes" / "application-pdf.png"

# Tango palette, scarlet red: light, middle, dark.
RED_LIGHT = (239, 41, 41, 255)
RED = (204, 0, 0, 255)
RED_DARK = (164, 0, 0, 255)
WHITE = (255, 255, 255, 255)

# The page of text-x-generic.png covers x 26 to 228 and y 1 to 237.
BAND = (26, 138, 228, 198)


def main() -> None:
    icon = Image.open(SOURCE).convert("RGBA")
    draw = ImageDraw.Draw(icon)
    left, top, right, bottom = BAND
    draw.rectangle(BAND, fill=RED, outline=RED_DARK, width=2)
    draw.line((left + 2, top + 2, right - 2, top + 2), fill=RED_LIGHT, width=2)

    font = ImageFont.load_default(size=44)
    text = "PDF"
    box = draw.textbbox((0, 0), text, font=font, stroke_width=2)
    width, height = box[2] - box[0], box[3] - box[1]
    x = left + (right - left - width) / 2 - box[0]
    y = top + (bottom - top - height) / 2 - box[1]
    draw.text((x, y), text, font=font, fill=WHITE, stroke_width=2, stroke_fill=WHITE)

    TARGET.parent.mkdir(parents=True, exist_ok=True)
    icon.save(TARGET)
    print(f"[make-tango-pdf-icon] {TARGET.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
