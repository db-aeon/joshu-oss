# Joshu icons in the Tango style

This folder holds the icons that the box desktop needs and that the Tango icon set does not have. Each icon is made from a Tango icon, and each one has the size and the folder of the Tango library in [`../tango-icons/`](../tango-icons/) (256 by 256 pixels, by category).

The icons are here and not in `../tango-icons/`, because `scripts/build-arozos-tango-icon-library.sh` deletes and fills `../tango-icons/` again when it imports the Tango library.

| Icon | Made from | Script |
|---|---|---|
| `mimetypes/application-pdf.png` | `mimetypes/text-x-generic.png` with a red band and the letters "PDF" | [`scripts/make-tango-pdf-icon.py`](../../scripts/make-tango-pdf-icon.py) |

The Tango icons are in the public domain, and the letters use the default font of Pillow (Aileron, public domain), so these icons are in the public domain too.

`scripts/build-arozos-desktop-file-icons.sh` reads this folder and `../tango-icons/` to make the icons of the desktop. The theme script copies this folder to `web/img/tango/`, the address of the shared icon set, together with `../tango-icons/`.
