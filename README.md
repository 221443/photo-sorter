# Photo Sorter

This project provides a Node CLI that cleans up a mixed folder tree into a normalized year-based structure driven by YAML.

## Destination layout

- Media files go to `<destination>/<year>/`
- Document files go to `<destination>/<year>/documents/`
- Everything else goes to `<destination>/<year>/other/`
- Matched JSON sidecars for media go to `<destination>/<year>/metadata/`
- Files without a usable year go to `<destination>/unknown/...`

## Date resolution order

1. Date parsed from the filename, for example `20250106`, `2025-01-06`, `IMG_20210125_215448`, or Unix timestamps.
2. Embedded metadata via ExifTool when the filename does not contain a usable date.
3. Filesystem timestamps, preferring modified time and then created time.

This is cross-platform. It approximates Windows fields such as Date taken and Media created by reading portable metadata tags through ExifTool instead of using Windows shell properties directly.

## Duplicate handling

- Duplicate detection applies to all file types.
- A size precheck is followed by SHA-256 hashing for confirmation.
- Identical files keep one output copy only.
- In `move` mode, redundant source duplicates are removed after the canonical file is safely preserved.
- If two different files want the same destination name, the later file is auto-renamed with a numeric suffix.

## Config

Start from `photo-sorter.config.yaml` or copy `photo-sorter.config.example.yaml`.

Important keys:

- `source`: folder to scan recursively
- `destination`: folder where organized files are written
- `operation`: `copy` or `move`
- `dryRun`: when `true`, print actions without changing files
- `unknownYearFolder`: folder name for undated files
- `reportPath`: optional JSON summary output
- `extensions`: optional extra extension buckets merged into built-in defaults

## Usage

Install dependencies:

```bash
npm install
```

Run with the default config file:

```bash
npm run sort:sample
```

Run with a custom config file:

```bash
node src/index.js --config ./photo-sorter.config.yaml
```

## Notes

- Source and destination cannot be the same folder or nested inside each other.
- Empty source folders are preserved in `move` mode.
- Ambiguous JSON sidecars are not guessed. They are reported and then treated like normal files.
