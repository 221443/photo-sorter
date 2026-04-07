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
- `detectDuplicatesInDryRun`: when `true`, keep exact duplicate confirmation during dry-run. Default `false` for faster previews on large folders.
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
- Large dry-runs use a faster path by default: duplicate confirmation is skipped unless `detectDuplicatesInDryRun` is enabled.

# Photo Sorter Logic And Performance Flow

This is a simplified map of how the sorter works and where time is usually spent.

## Mermaid Overview

```mermaid
flowchart TD
    A[Load YAML config] --> B[Walk source tree recursively]
    B --> C[Build file records]
    C --> D[Group media and JSON files by folder]
    D --> E[Match JSON sidecars to media]
    E --> F[Resolve year for each source record]

    F --> F1{Date in filename?}
    F1 -->|Yes| F2[Use filename year]
    F1 -->|No| F3{Media file?}
    F3 -->|No| F6[Use mtime or birthtime]
    F3 -->|Yes| F4[Read metadata date with ExifTool]
    F4 --> F5{Metadata date found?}
    F5 -->|Yes| F7[Use metadata year]
    F5 -->|No| F6[Use mtime or birthtime]

    F2 --> G[Plan destination path]
    F6 --> G
    F7 --> G

    G --> H{Duplicate detection enabled?}
    H -->|No| I[Skip duplicate hash checks]
    H -->|Yes| J[Quick fingerprint by size and head or tail sample]
    J --> K{Possible duplicate?}
    K -->|No| I
    K -->|Yes| L[Full SHA-256 hash compare]
    L --> M{Same file content?}
    M -->|Yes| N[Mark as duplicate]
    M -->|No| O[Rename on collision if needed]

    I --> O
    N --> P[Add duplicate action]
    O --> Q[Add copy or move action]

    P --> R{Dry run?}
    Q --> R
    R -->|Yes| S[Print summary only]
    R -->|No| T[Copy or move files]
    T --> U[Write final report]

    V[Hot path: file traversal and stat calls] -.-> B
    W[Hot path: metadata reads for media without filename dates] -.-> F4
    X[Hot path: duplicate hashing when enabled] -.-> J
    Y[Hot path: real copy or move I O] -.-> T

    classDef hot fill:#ffe3e3,stroke:#b42318,stroke-width:2px,color:#111;
    classDef io fill:#e0f2fe,stroke:#0369a1,stroke-width:1.5px,color:#111;
    class B,F4,J,L,T,V,W,X,Y hot;
    class B,T io;
```

## Simple Reading Guide

### Fast stages

- Load config.
- Parse filename dates.
- Build the basic file records.
- Print the summary.

### Usually medium cost

- Match JSON sidecars to media in the same folder.
- Plan destination paths.
- Rename-on-collision planning when duplicates are disabled in dry-run.

### Usually expensive

- Recursive file walking in `walkFiles()` because every file must be discovered and stat'ed.
- Metadata reads in `readMetadataDate()` for media files that do not contain a usable date in the filename.
- Duplicate detection in `findDuplicate()` when `shouldDetectDuplicates()` is `true`.
- Real file copy or move operations in `executeActions()` when this is not a dry-run.

## What Took Time In Your Large Run

For the `D:\Vše foto` dry-run, these were the meaningful cost centers:

1. Source scan: about 48k files had to be enumerated.
2. Date resolution: many media files needed metadata fallback because not every file had a usable date in its name.
3. Planning collisions: many files targeted the same destination names, which produced a large rename count.
4. Sidecar matching: Google Takeout JSON metadata created extra matching work and some ambiguous cases.

The current optimized dry-run avoids the most expensive duplicate hashing path unless `detectDuplicatesInDryRun: true` is enabled.

## Optimization Checklist

If you need more speed, optimize in this order:

1. Keep `dryRun: true` with `detectDuplicatesInDryRun: false` while testing.
2. Improve filename-date extraction so fewer files fall back to metadata.
3. Narrow media extensions if you know some formats do not matter.
4. Improve sidecar matching rules for Google Takeout to reduce ambiguous matches.
5. Only enable full duplicate detection when you actually need exact duplicate confirmation.
6. For real runs, use a destination on a fast local SSD.

## Code Hotspots

- `walkFiles()` is the filesystem traversal hotspot.
- `resolveYear()` is the main decision point.
- `readMetadataDate()` is the metadata hotspot.
- `findDuplicate()` is the duplicate hotspot.
- `planAction()` is the collision and routing hotspot.
- `executeActions()` is the heavy I O hotspot for real runs.