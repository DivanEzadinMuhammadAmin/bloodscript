# Brand assets

Everything that makes up BloodScript's shipped visual identity. Clean, metadata-free files only are committed here.

## Shipping files (clean — no embedded metadata)

| File | Description | Used by |
| --- | --- | --- |
| [`icon.svg`](icon.svg) | **Master mark — the core logo:** gradient drop (`#E5243F` → `#8E0B21`) with `{ }` braces and an inner drop cut out (976 bytes) | Base for the 16px file icons and the extension icon |
| [`logo-light.svg`](logo-light.svg) | Horizontal wordmark with the **core** mark, dark text (`#17131A`) for light backgrounds (527×128) | `README.md` header (light mode) |
| [`logo-dark.svg`](logo-dark.svg) | Horizontal wordmark with the **core** mark, light text (`#F6F1F2`) for dark backgrounds (527×128) | `README.md` header (dark mode), `social-preview.png` |
| [`icon-tile.svg`](icon-tile.svg) | Core mark on a white rounded tile (`rx="26"`) | Source for `editors/vscode/icon.png` (128×128) |
| [`social-preview.png`](social-preview.png) | 1280×640 GitHub repository social preview | GitHub **Settings → Social preview** |
| [`alternates/braces.svg`](alternates/braces.svg) | Alternate mark: centered `{ }` cutout drop | Optional / reference |
| [`alternates/prompt.svg`](alternates/prompt.svg) | Alternate mark: terminal `>_` prompt cutout drop | Optional / reference |

File-extension icons for `.bs`, `.bloodscript` and `.bhtml` are derived from the core mark and live with the VS Code extension: `editors/vscode/icons/bloodscript-file.svg` (default, gradient `#E5243F` → `#8E0B21`), `bloodscript-file-light.svg` (`#E5243F` → `#A4132A`) and `bloodscript-file-dark.svg` (`#FF6B78` → `#E5243F`). They are redrawn for crisp 16px display (pixel-aligned braces + inner drop cutouts).

## Original sources (local only — ignored by git)

The reference archives below stay in the local working copy but are **not committed** to the public repository (see `.gitignore`):

| Local folder | Contents |
| --- | --- |
| `newlogos/` | **Original supplied files for the current logo set** (with embedded C2PA metadata, untouched): `bloodscript-core.svg`, `bloodscript-braces.svg`, `bloodscript-prompt.svg`, `bloodscript-logo-light.svg`, `bloodscript-logo-dark.svg`. `icon.svg`, `logo-light.svg`, `logo-dark.svg` and `alternates/*` are the cleaned versions of these. |
| `source/old/` | Previous logo drafts kept for reference (drop with centered braces, older file-icon drafts): `bloodscript-v2-cutout.svg`, `bloodscript-v2.svg`, `bloodscript-file-dark.svg`, `bloodscript-file-light.svg`. |

Cleaning only strips the embedded C2PA `<metadata>` / `xmlns:c2pa` blocks and collapses whitespace; the artwork is unchanged.
