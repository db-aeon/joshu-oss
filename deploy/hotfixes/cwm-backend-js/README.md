# Compiled from `src/excalidraw/*.ts`.

Fallback for host `dist/excalidraw/` when a pulled image is missing `errors.js`
(0.1.41 Vite `emptyOutDir` wiped tsc output). Rebuilt `0.1.41` GHCR tags include
these files. The host script that copied this directory (`sync-dist-from-image.sh`)
was removed, so the directory is only a record.
