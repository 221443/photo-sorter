const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const YAML = require('yaml');
const { ExifTool } = require('exiftool-vendored');

const CASE_INSENSITIVE_PATHS = process.platform === 'win32' || process.platform === 'darwin';

const DEFAULT_EXTENSIONS = {
  media: [
    '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.heic', '.heif', '.tif', '.tiff',
    '.dng', '.nef', '.cr2', '.arw', '.rw2', '.orf', '.mp4', '.mov', '.avi', '.mkv', '.webm',
    '.3gp', '.m4v', '.wmv', '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.oga'
  ],
  documents: [
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.rtf', '.odt', '.ods',
    '.odp', '.csv', '.tsv', '.md', '.html', '.htm', '.epub', '.pages', '.numbers', '.key'
  ]
};

const METADATA_PRIMARY_FIELDS = [
  'DateAcquired',
  'SubSecDateTimeOriginal',
  'DateTimeOriginal',
  'DateTaken',
  'CreateDate',
  'CreationDate',
  'MediaCreateDate',
  'TrackCreateDate',
  'ContentCreateDate'
];

const METADATA_READ_ARGS = [
  '-fast',
  '-DateAcquired',
  '-SubSecDateTimeOriginal',
  '-DateTimeOriginal',
  '-DateTaken',
  '-CreateDate',
  '-CreationDate',
  '-MediaCreateDate',
  '-TrackCreateDate',
  '-ContentCreateDate'
];

const IGNORED_DIRECTORY_NAMES = new Set([
  'system volume information',
  '$recycle.bin'
]);

function normalizePathKey(filePath) {
  const resolvedPath = path.resolve(filePath);
  return CASE_INSENSITIVE_PATHS ? resolvedPath.toLowerCase() : resolvedPath;
}

function normalizeComparable(value) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function uniqueExtensions(values) {
  return [...new Set(values.map((value) => (value.startsWith('.') ? value : `.${value}`).toLowerCase()))];
}

function mergeExtensions(rawExtensions = {}) {
  return {
    media: uniqueExtensions([...(DEFAULT_EXTENSIONS.media || []), ...(rawExtensions.media || [])]),
    documents: uniqueExtensions([...(DEFAULT_EXTENSIONS.documents || []), ...(rawExtensions.documents || [])])
  };
}

async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isSameOrNested(basePath, candidatePath) {
  const relative = path.relative(basePath, candidatePath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isValidDateParts(year, month, day) {
  const value = new Date(Date.UTC(year, month - 1, day));
  return value.getUTCFullYear() === year
    && value.getUTCMonth() === month - 1
    && value.getUTCDate() === day;
}

function parseFilenameDate(fileName) {
  const bareName = path.basename(fileName, path.extname(fileName));
  const candidates = [];

  const compactMatches = bareName.match(/(?:^|[^\d])((?:19|20)\d{2})([01]\d)([0-3]\d)(?:[^\d]?([0-2]\d)([0-5]\d)([0-5]\d))?(?:$|[^\d])/g) || [];
  for (const match of compactMatches) {
    const parts = match.match(/((?:19|20)\d{2})([01]\d)([0-3]\d)(?:[^\d]?([0-2]\d)([0-5]\d)([0-5]\d))?/);
    if (!parts) {
      continue;
    }
    const year = Number(parts[1]);
    const month = Number(parts[2]);
    const day = Number(parts[3]);
    if (!isValidDateParts(year, month, day)) {
      continue;
    }
    candidates.push(new Date(Date.UTC(year, month - 1, day, Number(parts[4] || 0), Number(parts[5] || 0), Number(parts[6] || 0))));
  }

  const separated = bareName.match(/((?:19|20)\d{2})[-_.]([01]\d)[-_.]([0-3]\d)/);
  if (separated) {
    const year = Number(separated[1]);
    const month = Number(separated[2]);
    const day = Number(separated[3]);
    if (isValidDateParts(year, month, day)) {
      candidates.push(new Date(Date.UTC(year, month - 1, day)));
    }
  }

  const epochMatch = bareName.match(/(?<!\d)(\d{10}|\d{13})(?!\d)/);
  if (epochMatch) {
    const rawValue = Number(epochMatch[1]);
    const epochValue = epochMatch[1].length === 13 ? rawValue : rawValue * 1000;
    const parsed = new Date(epochValue);
    if (!Number.isNaN(parsed.getTime())) {
      candidates.push(parsed);
    }
  }

  const filtered = candidates
    .filter((value) => value.getUTCFullYear() >= 1970 && value.getUTCFullYear() <= 2100)
    .sort((left, right) => left.getTime() - right.getTime());

  return filtered[0] || null;
}

function coerceMetadataDate(value) {
  if (!value) {
    return null;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value === 'object') {
    if (typeof value.toDate === 'function') {
      const converted = value.toDate();
      return converted instanceof Date && !Number.isNaN(converted.getTime()) ? converted : null;
    }

    if (typeof value.year === 'number' && typeof value.month === 'number' && typeof value.day === 'number') {
      const converted = new Date(Date.UTC(
        value.year,
        value.month - 1,
        value.day,
        value.hour || 0,
        value.minute || 0,
        value.second || 0
      ));
      return Number.isNaN(converted.getTime()) ? null : converted;
    }

    return null;
  }

  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  const exifStyleMatch = trimmed.match(/^(\d{4}):(\d{2}):(\d{2})(.*)$/);
  const normalized = exifStyleMatch
    ? `${exifStyleMatch[1]}-${exifStyleMatch[2]}-${exifStyleMatch[3]}${exifStyleMatch[4]}`
    : trimmed;

  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function getYearBucket(dateValue, unknownYearFolder) {
  return dateValue ? String(dateValue.getUTCFullYear()) : unknownYearFolder;
}

function buildCollisionPath(targetPath, index) {
  const extension = path.extname(targetPath);
  const stem = path.basename(targetPath, extension);
  const directory = path.dirname(targetPath);
  return path.join(directory, `${stem} (${index})${extension}`);
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;

      if (currentIndex >= items.length) {
        return;
      }

      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function createHashStream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = require('node:fs').createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function formatCount(value) {
  return Number(value || 0).toLocaleString('en-US');
}

function formatDuration(milliseconds) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) {
    return '--:--';
  }

  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function formatProgressBar(current, total, width = 24) {
  if (!Number.isFinite(total) || total <= 0) {
    return `[${'-'.repeat(width)}]`;
  }

  const ratio = Math.max(0, Math.min(1, current / total));
  const filled = Math.round(ratio * width);
  return `[${'#'.repeat(filled)}${'-'.repeat(width - filled)}]`;
}

class ProgressReporter {
  constructor(stream = process.stdout) {
    this.stream = stream;
    this.isTTY = Boolean(stream && stream.isTTY);
    this.stage = null;
    this.lastLineLength = 0;
    this.spinnerIndex = 0;
  }

  startStage(label, total = null, detail = '') {
    this.finishStage();
    this.stage = {
      label,
      total,
      detail,
      current: 0,
      startedAt: Date.now(),
      lastRenderedAt: 0,
      lastLoggedCurrent: -1
    };
    this.render(true);
  }

  set(current, detail) {
    if (!this.stage) {
      return;
    }

    if (typeof current === 'number') {
      this.stage.current = current;
    }

    if (typeof detail === 'string') {
      this.stage.detail = detail;
    }

    this.render(false);
  }

  advance(delta = 1, detail) {
    if (!this.stage) {
      return;
    }

    this.stage.current += delta;
    if (typeof detail === 'string') {
      this.stage.detail = detail;
    }

    this.render(false);
  }

  finishStage(detail) {
    if (!this.stage) {
      return;
    }

    if (typeof detail === 'string') {
      this.stage.detail = detail;
    }

    this.render(true, true);
    this.stage = null;
    this.lastLineLength = 0;
  }

  log(message) {
    if (!message) {
      return;
    }

    if (this.isTTY && this.stage) {
      this.stream.write('\n');
      this.stream.write(`${message}\n`);
      this.lastLineLength = 0;
      this.render(true);
      return;
    }

    console.log(message);
  }

  render(force = false, done = false) {
    if (!this.stage) {
      return;
    }

    const now = Date.now();
    if (!force && now - this.stage.lastRenderedAt < 200) {
      return;
    }

    const line = this.composeLine(now, done);

    if (this.isTTY) {
      const paddedLine = line.padEnd(this.lastLineLength);
      this.stream.write(`\r${paddedLine}`);
      this.lastLineLength = Math.max(this.lastLineLength, line.length);
      if (done) {
        this.stream.write('\n');
        this.lastLineLength = 0;
      }
    } else {
      const shouldLog = force || done || this.stage.total === null || this.stage.current !== this.stage.lastLoggedCurrent;
      if (shouldLog) {
        console.log(line);
        this.stage.lastLoggedCurrent = this.stage.current;
      }
    }

    this.stage.lastRenderedAt = now;
  }

  composeLine(now, done) {
    const elapsed = now - this.stage.startedAt;
    const detail = this.stage.detail ? ` | ${this.stage.detail}` : '';

    if (typeof this.stage.total === 'number') {
      const percent = this.stage.total === 0 ? 100 : (this.stage.current / this.stage.total) * 100;
      const eta = this.stage.current > 0 && this.stage.current < this.stage.total
        ? (elapsed / this.stage.current) * (this.stage.total - this.stage.current)
        : 0;
      const bar = formatProgressBar(this.stage.current, this.stage.total);
      const etaText = this.stage.current > 0 && this.stage.current < this.stage.total ? ` | eta ${formatDuration(eta)}` : '';
      return `${done ? 'Done' : 'Work'} ${this.stage.label} ${bar} ${percent.toFixed(1).padStart(5, ' ')}% ${formatCount(this.stage.current)}/${formatCount(this.stage.total)} | elapsed ${formatDuration(elapsed)}${etaText}${detail}`;
    }

    const spinnerFrames = ['-', '\\', '|', '/'];
    const spinner = done ? 'Done' : spinnerFrames[this.spinnerIndex++ % spinnerFrames.length];
    return `${spinner} ${this.stage.label} | elapsed ${formatDuration(elapsed)}${detail}`;
  }
}

async function normalizeConfig(configPath) {
  const resolvedConfigPath = path.resolve(configPath);
  const configDirectory = path.dirname(resolvedConfigPath);
  const content = await fs.readFile(resolvedConfigPath, 'utf8');
  const rawConfig = YAML.parse(content);

  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw new Error('Config file must contain a YAML object at the top level.');
  }

  if (typeof rawConfig.source !== 'string' || typeof rawConfig.destination !== 'string') {
    throw new Error('Config file must include string values for source and destination.');
  }

  const source = path.resolve(configDirectory, rawConfig.source);
  const destination = path.resolve(configDirectory, rawConfig.destination);
  const operation = String(rawConfig.operation || '').toLowerCase();

  if (!['copy', 'move'].includes(operation)) {
    throw new Error('operation must be either copy or move.');
  }

  if (normalizePathKey(source) === normalizePathKey(destination)) {
    throw new Error('Source and destination must not be the same path.');
  }

  if (isSameOrNested(source, destination) || isSameOrNested(destination, source)) {
    throw new Error('Source and destination must not be nested inside each other.');
  }

  const sourceExists = await fileExists(source);
  if (!sourceExists) {
    throw new Error(`Source folder does not exist: ${source}`);
  }

  return {
    configPath: resolvedConfigPath,
    source,
    destination,
    operation,
    dryRun: Boolean(rawConfig.dryRun),
    detectDuplicatesInDryRun: rawConfig.detectDuplicatesInDryRun === true,
    unknownYearFolder: String(rawConfig.unknownYearFolder || 'unknown'),
    reportPath: rawConfig.reportPath ? path.resolve(configDirectory, rawConfig.reportPath) : null,
    extensions: mergeExtensions(rawConfig.extensions || {})
  };
}

class PhotoSorter {
  constructor(config) {
    this.config = config;
    this.fullHashCache = new Map();
    this.quickFingerprintCache = new Map();
    this.metadataCache = new Map();
    this.destinationEntriesByPath = new Map();
    this.destinationEntriesBySize = new Map();
    this.destinationEntriesByHash = new Map();
    this.destinationEntriesByFingerprint = new Map();
    this.actionPrintCount = 0;
    this.actionPrintLimit = this.config.dryRun ? 25 : 10;
    this.actionLogSuppressed = false;
    this.progressLogInterval = 1000;
    this.progress = new ProgressReporter();
    this.exiftoolMaxProcs = Math.max(2, Math.min(8, Math.ceil(this.getAvailableParallelism() / 2)));
    this.exiftool = new ExifTool({
      maxProcs: this.exiftoolMaxProcs,
      minDelayBetweenSpawnMillis: 0,
      streamFlushMillis: 10
    });
    this.resolutionConcurrency = Math.max(4, this.exiftoolMaxProcs * 4);
  }

  async close() {
    await this.exiftool.end();
  }

  getAvailableParallelism() {
    return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  }

  shouldDetectDuplicates() {
    return !this.config.dryRun || this.config.detectDuplicatesInDryRun;
  }

  async run() {
    const report = {
      operation: this.config.operation,
      dryRun: this.config.dryRun,
      source: this.config.source,
      destination: this.config.destination,
      scannedSourceFiles: 0,
      scannedDestinationFiles: 0,
      plannedWrites: 0,
      copied: 0,
      moved: 0,
      deletedDuplicateSources: 0,
      skippedDuplicates: 0,
      unknownYearCount: 0,
      metadataFilesHandled: 0,
      renamedOnCollision: 0,
      skippedSymlinks: 0,
      skippedUnreadableEntries: 0,
      ambiguousSidecars: [],
      failures: [],
      startedAt: new Date().toISOString(),
      finishedAt: null
    };

    this.progress.log(`Starting ${this.config.dryRun ? 'dry-run' : this.config.operation} from ${this.config.source} to ${this.config.destination}`);

    const sourceScan = await this.walkFiles(this.config.source, 'Scanning source tree');
    report.scannedSourceFiles = sourceScan.files.length;
    report.skippedSymlinks += sourceScan.skippedSymlinks;
    report.skippedUnreadableEntries += sourceScan.skippedUnreadableEntries;
    report.failures.push(...sourceScan.failures);

    const destinationExists = await fileExists(this.config.destination);
    const destinationScan = destinationExists
      ? await this.walkFiles(this.config.destination, 'Scanning destination tree')
      : { files: [], skippedSymlinks: 0, skippedUnreadableEntries: 0, failures: [] };
    report.scannedDestinationFiles = destinationScan.files.length;
    report.skippedSymlinks += destinationScan.skippedSymlinks;
    report.skippedUnreadableEntries += destinationScan.skippedUnreadableEntries;
    report.failures.push(...destinationScan.failures);

    this.registerExistingDestinationFiles(destinationScan.files);

    const sourceRecords = sourceScan.files.map((entry) => this.createRecord(entry));
    const sidecarPlan = this.buildSidecarAssignments(sourceRecords, report);

    const assignedSidecars = new Set(sidecarPlan.sidecarToMedia.keys());
    const mediaRecords = sourceRecords.filter((record) => record.category === 'media');
    const regularRecords = sourceRecords.filter((record) => !assignedSidecars.has(record.absPath) && record.category !== 'media');
    const orderedRecords = [...mediaRecords, ...regularRecords];
    const actions = [];
    let resolvedCount = 0;
    let plannedCount = 0;
    const resolutionStats = {
      filename: 0,
      metadata: 0,
      filesystem: 0,
      unknown: 0,
      errors: 0
    };

    this.progress.startStage('Resolving years', orderedRecords.length, 'filename 0 | metadata 0 | filesystem 0 | unknown 0');
    const resolutions = await mapWithConcurrency(
      orderedRecords,
      this.resolutionConcurrency,
      async (record) => {
        try {
          const resolution = await this.resolveYear(record);
          resolvedCount += 1;
          if (resolution.source === 'filename') {
            resolutionStats.filename += 1;
          } else if (resolution.source === 'metadata') {
            resolutionStats.metadata += 1;
          } else if (resolution.source === 'mtime' || resolution.source === 'birthtime') {
            resolutionStats.filesystem += 1;
          } else {
            resolutionStats.unknown += 1;
          }
          this.progress.set(
            resolvedCount,
            `filename ${formatCount(resolutionStats.filename)} | metadata ${formatCount(resolutionStats.metadata)} | filesystem ${formatCount(resolutionStats.filesystem)} | unknown ${formatCount(resolutionStats.unknown)}`
          );
          return { record, resolution, error: null };
        } catch (error) {
          resolvedCount += 1;
          resolutionStats.errors += 1;
          this.progress.set(
            resolvedCount,
            `filename ${formatCount(resolutionStats.filename)} | metadata ${formatCount(resolutionStats.metadata)} | filesystem ${formatCount(resolutionStats.filesystem)} | unknown ${formatCount(resolutionStats.unknown)} | errors ${formatCount(resolutionStats.errors)}`
          );
          return { record, resolution: null, error };
        }
      }
    );
    this.progress.finishStage(`filename ${formatCount(resolutionStats.filename)} | metadata ${formatCount(resolutionStats.metadata)} | filesystem ${formatCount(resolutionStats.filesystem)} | unknown ${formatCount(resolutionStats.unknown)} | errors ${formatCount(resolutionStats.errors)}`);

    let plannedWrites = 0;
    let plannedDuplicates = 0;
    let plannedMetadata = 0;
    let plannedRenames = 0;
    this.progress.startStage('Planning actions', orderedRecords.length, 'writes 0 | duplicates 0 | metadata 0 | renames 0');

    for (const item of resolutions) {
      const record = item.record;
      try {
        if (item.error) {
          throw item.error;
        }

        const resolution = item.resolution;
        const yearBucket = getYearBucket(resolution.date, this.config.unknownYearFolder);
        if (!resolution.date) {
          report.unknownYearCount += 1;
        }

        const action = await this.planAction(record, yearBucket, record.category, resolution.source, report);
        actions.push(action);
        if (action.kind === 'duplicate') {
          plannedDuplicates += 1;
        } else {
          plannedWrites += 1;
          if (action.wasRenamed) {
            plannedRenames += 1;
          }
          if (action.category === 'metadata') {
            plannedMetadata += 1;
          }
        }

        if (record.category === 'media') {
          const sidecars = sidecarPlan.mediaToSidecars.get(record.absPath) || [];
          for (const sidecar of sidecars) {
            const sidecarAction = await this.planAction(sidecar, yearBucket, 'metadata', `sidecar:${record.name}`, report);
            actions.push(sidecarAction);
            if (sidecarAction.kind === 'duplicate') {
              plannedDuplicates += 1;
            } else {
              plannedWrites += 1;
              plannedMetadata += 1;
              if (sidecarAction.wasRenamed) {
                plannedRenames += 1;
              }
            }
          }
        }

        plannedCount += 1;
        this.progress.set(
          plannedCount,
          `writes ${formatCount(plannedWrites)} | duplicates ${formatCount(plannedDuplicates)} | metadata ${formatCount(plannedMetadata)} | renames ${formatCount(plannedRenames)}`
        );
      } catch (error) {
        report.failures.push({ source: record.absPath, message: error.message });
      }
    }
    this.progress.finishStage(`writes ${formatCount(plannedWrites)} | duplicates ${formatCount(plannedDuplicates)} | metadata ${formatCount(plannedMetadata)} | renames ${formatCount(plannedRenames)}`);

    report.plannedWrites = actions.filter((action) => action.kind === 'copy' || action.kind === 'move').length;

    for (const action of actions) {
      this.printAction(action);
    }

    await this.executeActions(actions, report);
    report.finishedAt = new Date().toISOString();
    return report;
  }

  printAction(action) {
    if (this.actionPrintCount >= this.actionPrintLimit) {
      if (!this.actionLogSuppressed) {
        const prefix = this.config.dryRun ? '[DRY RUN]' : '[PLAN]';
        console.log(`${prefix} additional actions suppressed after ${this.actionPrintLimit} entries`);
        this.actionLogSuppressed = true;
      }
      return;
    }

    this.actionPrintCount += 1;
    const prefix = this.config.dryRun ? '[DRY RUN]' : '[PLAN]';

    if (action.kind === 'duplicate') {
      const deleteNote = action.deleteSource ? ' and delete source duplicate' : '';
      console.log(`${prefix} DUPLICATE ${action.sourcePath} -> keep ${action.duplicateOf}${deleteNote}`);
      return;
    }

    const renamedNote = action.wasRenamed ? ' [renamed]' : '';
    console.log(`${prefix} ${action.kind.toUpperCase()} ${action.sourcePath} -> ${action.targetPath}${renamedNote}`);
  }

  async executeActions(actions, report) {
    const writeActions = actions.filter((action) => action.kind === 'copy' || action.kind === 'move');
    const duplicateDeleteActions = actions.filter((action) => action.kind === 'duplicate' && action.deleteSource);

    if (this.config.dryRun) {
      this.progress.log(`Dry-run complete: ${formatCount(writeActions.length)} planned writes, ${formatCount(actions.filter((action) => action.kind === 'duplicate').length)} duplicates skipped.`);
      report.skippedDuplicates = actions.filter((action) => action.kind === 'duplicate').length;
      report.metadataFilesHandled = writeActions.filter((action) => action.category === 'metadata').length;
      report.renamedOnCollision = writeActions.filter((action) => action.wasRenamed).length;
      return;
    }

    const totalOperations = writeActions.length + duplicateDeleteActions.length;
    let completedOperations = 0;
    this.progress.startStage(
      `Executing ${this.config.operation} actions`,
      totalOperations,
      `copied ${formatCount(report.copied)} | moved ${formatCount(report.moved)} | duplicate deletes ${formatCount(report.deletedDuplicateSources)} | failures ${formatCount(report.failures.length)}`
    );

    for (const action of writeActions) {
      try {
        const finalTarget = await this.ensureExecutionTarget(action);
        await fs.mkdir(path.dirname(finalTarget), { recursive: true });

        if (action.kind === 'copy') {
          await fs.copyFile(action.sourcePath, finalTarget);
          report.copied += 1;
        } else {
          await this.moveFile(action.sourcePath, finalTarget);
          report.moved += 1;
        }

        if (action.category === 'metadata') {
          report.metadataFilesHandled += 1;
        }
        if (action.wasRenamed || finalTarget !== action.targetPath) {
          report.renamedOnCollision += 1;
        }
      } catch (error) {
        report.failures.push({ source: action.sourcePath, message: error.message });
      }

      completedOperations += 1;
      this.progress.set(
        completedOperations,
        `copied ${formatCount(report.copied)} | moved ${formatCount(report.moved)} | duplicate deletes ${formatCount(report.deletedDuplicateSources)} | failures ${formatCount(report.failures.length)}`
      );
    }

    for (const action of duplicateDeleteActions) {
      try {
        const duplicateTargetExists = await fileExists(action.duplicateOf);
        if (!duplicateTargetExists) {
          report.failures.push({
            source: action.sourcePath,
            message: `Skipped deleting duplicate because the kept file does not exist yet: ${action.duplicateOf}`
          });
          continue;
        }
        await fs.unlink(action.sourcePath);
        report.deletedDuplicateSources += 1;
      } catch (error) {
        report.failures.push({ source: action.sourcePath, message: error.message });
      }

      completedOperations += 1;
      this.progress.set(
        completedOperations,
        `copied ${formatCount(report.copied)} | moved ${formatCount(report.moved)} | duplicate deletes ${formatCount(report.deletedDuplicateSources)} | failures ${formatCount(report.failures.length)}`
      );
    }

    report.skippedDuplicates = actions.filter((action) => action.kind === 'duplicate').length;
    this.progress.finishStage(`copied ${formatCount(report.copied)} | moved ${formatCount(report.moved)} | duplicate deletes ${formatCount(report.deletedDuplicateSources)} | failures ${formatCount(report.failures.length)}`);
  }

  async ensureExecutionTarget(action) {
    let targetPath = action.targetPath;
    let collisionIndex = 1;

    while (await fileExists(targetPath)) {
      if (await this.areFilesEquivalent(action.sourcePath, targetPath, action.record.stats.size)) {
        return targetPath;
      }

      targetPath = buildCollisionPath(action.targetPath, collisionIndex);
      collisionIndex += 1;
      action.wasRenamed = true;
    }

    return targetPath;
  }

  async moveFile(sourcePath, targetPath) {
    try {
      await fs.rename(sourcePath, targetPath);
    } catch (error) {
      if (error.code !== 'EXDEV') {
        throw error;
      }
      await fs.copyFile(sourcePath, targetPath);
      await fs.unlink(sourcePath);
    }
  }

  buildSidecarAssignments(records, report) {
    const mediaByDirectory = new Map();
    const jsonByDirectory = new Map();

    for (const record of records) {
      if (record.category === 'media') {
        const list = mediaByDirectory.get(record.directory) || [];
        list.push(record);
        mediaByDirectory.set(record.directory, list);
      }

      if (record.extension === '.json') {
        const list = jsonByDirectory.get(record.directory) || [];
        list.push(record);
        jsonByDirectory.set(record.directory, list);
      }
    }

    const mediaToSidecars = new Map();
    const sidecarToMedia = new Map();
    const totalJsonRecords = [...jsonByDirectory.values()].reduce((sum, entries) => sum + entries.length, 0);
    let processedJsonRecords = 0;

    this.progress.startStage('Matching JSON sidecars', totalJsonRecords, 'matched 0 | ambiguous 0');

    for (const [directory, jsonRecords] of jsonByDirectory.entries()) {
      const mediaRecords = mediaByDirectory.get(directory) || [];
      for (const jsonRecord of jsonRecords) {
        const matches = mediaRecords.filter((mediaRecord) => this.isLikelySidecar(jsonRecord, mediaRecord));

        if (matches.length === 1) {
          const mediaRecord = matches[0];
          const sidecars = mediaToSidecars.get(mediaRecord.absPath) || [];
          sidecars.push(jsonRecord);
          mediaToSidecars.set(mediaRecord.absPath, sidecars);
          sidecarToMedia.set(jsonRecord.absPath, mediaRecord.absPath);
        } else if (matches.length > 1) {
          report.ambiguousSidecars.push({
            json: jsonRecord.absPath,
            matches: matches.map((entry) => entry.absPath)
          });
        }

        processedJsonRecords += 1;
        this.progress.set(
          processedJsonRecords,
          `matched ${formatCount(sidecarToMedia.size)} | ambiguous ${formatCount(report.ambiguousSidecars.length)}`
        );
      }
    }

    this.progress.finishStage(`matched ${formatCount(sidecarToMedia.size)} | ambiguous ${formatCount(report.ambiguousSidecars.length)}`);

    return { mediaToSidecars, sidecarToMedia };
  }

  isLikelySidecar(jsonRecord, mediaRecord) {
    const jsonLower = jsonRecord.name.toLowerCase();
    const mediaLower = mediaRecord.name.toLowerCase();
    const mediaStem = path.basename(mediaRecord.name, mediaRecord.extension).toLowerCase();
    const normalizedJson = normalizeComparable(jsonLower);
    const normalizedStem = normalizeComparable(mediaStem);

    if (jsonLower.includes(mediaLower) || jsonLower.includes(mediaStem)) {
      return true;
    }

    return normalizedStem.length >= 6 && normalizedJson.includes(normalizedStem);
  }

  createRecord(entry) {
    const extension = path.extname(entry.name).toLowerCase();
    return {
      absPath: entry.absPath,
      name: entry.name,
      extension,
      directory: entry.directory,
      stats: entry.stats,
      category: this.getCategory(extension)
    };
  }

  getCategory(extension) {
    if (this.config.extensions.media.includes(extension)) {
      return 'media';
    }

    if (this.config.extensions.documents.includes(extension)) {
      return 'documents';
    }

    return 'other';
  }

  registerExistingDestinationFiles(files) {
    for (const entry of files) {
      const destinationEntry = {
        outputPath: entry.absPath,
        comparePath: entry.absPath,
        size: entry.stats.size
      };

      this.destinationEntriesByPath.set(normalizePathKey(entry.absPath), destinationEntry);
      if (this.shouldDetectDuplicates()) {
        const sizeEntries = this.destinationEntriesBySize.get(entry.stats.size) || [];
        sizeEntries.push(destinationEntry);
        this.destinationEntriesBySize.set(entry.stats.size, sizeEntries);
      }
    }
  }

  registerPlannedDestination(targetPath, record) {
    const destinationEntry = {
      outputPath: targetPath,
      comparePath: record.absPath,
      size: record.stats.size
    };

    this.destinationEntriesByPath.set(normalizePathKey(targetPath), destinationEntry);
    if (this.shouldDetectDuplicates()) {
      const sizeEntries = this.destinationEntriesBySize.get(record.stats.size) || [];
      sizeEntries.push(destinationEntry);
      this.destinationEntriesBySize.set(record.stats.size, sizeEntries);
    }
  }

  async getHashIndexForSize(size) {
    if (this.destinationEntriesByHash.has(size)) {
      return this.destinationEntriesByHash.get(size);
    }

    const hashIndex = new Map();
    const sizeEntries = this.destinationEntriesBySize.get(size) || [];

    for (const entry of sizeEntries) {
      const hash = await this.computeFullHash(entry.comparePath);
      if (!hashIndex.has(hash)) {
        hashIndex.set(hash, entry);
      }
    }

    this.destinationEntriesByHash.set(size, hashIndex);
    return hashIndex;
  }

  async getFingerprintIndexForSize(size) {
    if (this.destinationEntriesByFingerprint.has(size)) {
      return this.destinationEntriesByFingerprint.get(size);
    }

    const fingerprintIndex = new Map();
    const sizeEntries = this.destinationEntriesBySize.get(size) || [];

    for (const entry of sizeEntries) {
      const fingerprint = await this.computeQuickFingerprint(entry.comparePath, size);
      const bucket = fingerprintIndex.get(fingerprint) || [];
      bucket.push(entry);
      fingerprintIndex.set(fingerprint, bucket);
    }

    this.destinationEntriesByFingerprint.set(size, fingerprintIndex);
    return fingerprintIndex;
  }

  async registerHashEntry(entry) {
    if (!this.shouldDetectDuplicates()) {
      return;
    }

    if (!this.destinationEntriesByHash.has(entry.size) && !this.destinationEntriesByFingerprint.has(entry.size)) {
      return;
    }

    if (this.destinationEntriesByFingerprint.has(entry.size)) {
      const fingerprintIndex = this.destinationEntriesByFingerprint.get(entry.size);
      const fingerprint = await this.computeQuickFingerprint(entry.comparePath, entry.size);
      const bucket = fingerprintIndex.get(fingerprint) || [];
      bucket.push(entry);
      fingerprintIndex.set(fingerprint, bucket);
    }

    if (this.destinationEntriesByHash.has(entry.size)) {
      const hashIndex = this.destinationEntriesByHash.get(entry.size);
      const hash = await this.computeFullHash(entry.comparePath);
      if (!hashIndex.has(hash)) {
        hashIndex.set(hash, entry);
      }
    }
  }

  async planAction(record, yearBucket, category, dateSource, report) {
    const duplicateEntry = await this.findDuplicate(record);
    if (duplicateEntry) {
      return {
        kind: 'duplicate',
        sourcePath: record.absPath,
        duplicateOf: duplicateEntry.outputPath,
        deleteSource: this.config.operation === 'move',
        category,
        dateSource
      };
    }

    let targetPath = this.buildTargetPath(record.name, yearBucket, category);
    const baseTargetPath = targetPath;
    let collisionIndex = 1;
    let wasRenamed = false;

    while (true) {
      const existingEntry = this.destinationEntriesByPath.get(normalizePathKey(targetPath));
      if (!existingEntry) {
        break;
      }

      if (!this.shouldDetectDuplicates()) {
        targetPath = buildCollisionPath(baseTargetPath, collisionIndex);
        collisionIndex += 1;
        wasRenamed = true;
        continue;
      }

      if (await this.areFilesEquivalent(record.absPath, existingEntry.comparePath, record.stats.size)) {
        return {
          kind: 'duplicate',
          sourcePath: record.absPath,
          duplicateOf: existingEntry.outputPath,
          deleteSource: this.config.operation === 'move',
          category,
          dateSource
        };
      }

      targetPath = buildCollisionPath(baseTargetPath, collisionIndex);
      collisionIndex += 1;
      wasRenamed = true;
    }

    this.registerPlannedDestination(targetPath, record);
    await this.registerHashEntry({
      outputPath: targetPath,
      comparePath: record.absPath,
      size: record.stats.size
    });

    return {
      kind: this.config.operation,
      sourcePath: record.absPath,
      targetPath,
      record,
      category,
      dateSource,
      yearBucket,
      wasRenamed
    };
  }

  buildTargetPath(fileName, yearBucket, category) {
    if (category === 'media') {
      return path.join(this.config.destination, yearBucket, fileName);
    }

    if (category === 'metadata') {
      return path.join(this.config.destination, yearBucket, 'metadata', fileName);
    }

    return path.join(this.config.destination, yearBucket, category, fileName);
  }

  async resolveYear(record) {
    const filenameDate = parseFilenameDate(record.name);
    if (filenameDate) {
      return { date: filenameDate, source: 'filename' };
    }

    if (record.category === 'media') {
      const metadataDate = await this.readMetadataDate(record.absPath);
      if (metadataDate) {
        return { date: metadataDate, source: 'metadata' };
      }
    }

    if (record.stats.mtime instanceof Date && !Number.isNaN(record.stats.mtime.getTime())) {
      return { date: record.stats.mtime, source: 'mtime' };
    }

    if (record.stats.birthtime instanceof Date && !Number.isNaN(record.stats.birthtime.getTime())) {
      return { date: record.stats.birthtime, source: 'birthtime' };
    }

    return { date: null, source: 'unknown' };
  }

  async readMetadataDate(filePath) {
    if (this.metadataCache.has(filePath)) {
      return this.metadataCache.get(filePath);
    }

    let value = null;
    try {
      const tags = await this.exiftool.readRaw(filePath, {
        readArgs: METADATA_READ_ARGS,
        ignoreMinorErrors: true
      });
      for (const fieldName of METADATA_PRIMARY_FIELDS) {
        const parsed = coerceMetadataDate(tags[fieldName]);
        if (parsed) {
          value = parsed;
          break;
        }
      }
    } catch {
      value = null;
    }

    this.metadataCache.set(filePath, value);
    return value;
  }

  async findDuplicate(record) {
    if (!this.shouldDetectDuplicates()) {
      return null;
    }

    const sizeEntries = this.destinationEntriesBySize.get(record.stats.size) || [];
    if (sizeEntries.length === 0) {
      return null;
    }

    const recordFingerprint = await this.computeQuickFingerprint(record.absPath, record.stats.size);
    const fingerprintIndex = await this.getFingerprintIndexForSize(record.stats.size);
    const candidateEntries = fingerprintIndex.get(recordFingerprint) || [];
    if (candidateEntries.length === 0) {
      return null;
    }

    const recordHash = await this.computeFullHash(record.absPath);
    const hashIndex = await this.getHashIndexForSize(record.stats.size);
    return hashIndex.get(recordHash) || null;
  }

  async areFilesEquivalent(leftPath, rightPath, leftSize) {
    try {
      const rightStats = await fs.stat(rightPath);
      if (leftSize !== rightStats.size) {
        return false;
      }
    } catch {
      return false;
    }

    const [leftHash, rightHash] = await Promise.all([
      this.computeFullHash(leftPath),
      this.computeFullHash(rightPath)
    ]);

    return leftHash === rightHash;
  }

  async computeFullHash(filePath) {
    if (!this.fullHashCache.has(filePath)) {
      this.fullHashCache.set(filePath, createHashStream(filePath));
    }

    return this.fullHashCache.get(filePath);
  }

  async computeQuickFingerprint(filePath, size) {
    if (!this.quickFingerprintCache.has(filePath)) {
      this.quickFingerprintCache.set(filePath, this.createQuickFingerprint(filePath, size));
    }

    return this.quickFingerprintCache.get(filePath);
  }

  async createQuickFingerprint(filePath, size) {
    const handle = await fs.open(filePath, 'r');

    try {
      const sampleSize = Math.min(65536, size);
      const headBuffer = Buffer.alloc(sampleSize);
      await handle.read(headBuffer, 0, sampleSize, 0);

      const hash = crypto.createHash('sha1');
      hash.update(String(size));
      hash.update(headBuffer);

      if (size > sampleSize) {
        const tailSize = Math.min(65536, size - sampleSize);
        const tailBuffer = Buffer.alloc(tailSize);
        await handle.read(tailBuffer, 0, tailSize, size - tailSize);
        hash.update(tailBuffer);
      }

      return hash.digest('hex');
    } finally {
      await handle.close();
    }
  }

  async walkFiles(rootPath, stageLabel = 'Scanning files') {
    const files = [];
    let skippedSymlinks = 0;
    let skippedUnreadableEntries = 0;
    const failures = [];
    const pending = [rootPath];
    let scannedDirectories = 0;

    this.progress.startStage(stageLabel, null, '0 directories | 0 files');

    while (pending.length > 0) {
      const currentPath = pending.pop();
      let entries;
      scannedDirectories += 1;

      try {
        entries = await fs.readdir(currentPath, { withFileTypes: true });
      } catch (error) {
        skippedUnreadableEntries += 1;
        failures.push({ source: currentPath, message: error.message });
        this.progress.set(undefined, `${formatCount(scannedDirectories)} directories | ${formatCount(files.length)} files | unreadable ${formatCount(skippedUnreadableEntries)}`);
        continue;
      }

      for (const entry of entries) {
        const absolutePath = path.join(currentPath, entry.name);

        if (entry.isSymbolicLink()) {
          skippedSymlinks += 1;
          continue;
        }

        if (entry.isDirectory()) {
          if (IGNORED_DIRECTORY_NAMES.has(entry.name.toLowerCase())) {
            skippedUnreadableEntries += 1;
            failures.push({ source: absolutePath, message: 'Skipped ignored system directory.' });
            continue;
          }
          pending.push(absolutePath);
          continue;
        }

        if (!entry.isFile()) {
          continue;
        }

        let stats;

        try {
          stats = await fs.stat(absolutePath);
        } catch (error) {
          skippedUnreadableEntries += 1;
          failures.push({ source: absolutePath, message: error.message });
          continue;
        }

        files.push({
          absPath: absolutePath,
          name: entry.name,
          directory: currentPath,
          stats
        });
      }

      this.progress.set(undefined, `${formatCount(scannedDirectories)} directories | ${formatCount(files.length)} files | unreadable ${formatCount(skippedUnreadableEntries)}`);
    }

    files.sort((left, right) => left.absPath.localeCompare(right.absPath));
    this.progress.finishStage(`${formatCount(scannedDirectories)} directories | ${formatCount(files.length)} files | unreadable ${formatCount(skippedUnreadableEntries)}`);
    return { files, skippedSymlinks, skippedUnreadableEntries, failures };
  }
}

module.exports = {
  DEFAULT_EXTENSIONS,
  PhotoSorter,
  normalizeConfig
};