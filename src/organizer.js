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
    this.actionPrintLimit = 200;
    this.actionLogSuppressed = false;
    this.progressLogInterval = 1000;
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

    const sourceScan = await this.walkFiles(this.config.source);
    report.scannedSourceFiles = sourceScan.files.length;
    report.skippedSymlinks += sourceScan.skippedSymlinks;
    report.skippedUnreadableEntries += sourceScan.skippedUnreadableEntries;
    report.failures.push(...sourceScan.failures);

    const destinationExists = await fileExists(this.config.destination);
    const destinationScan = destinationExists
      ? await this.walkFiles(this.config.destination)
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
    const resolutions = await mapWithConcurrency(
      orderedRecords,
      this.resolutionConcurrency,
      async (record) => {
        try {
          const resolution = await this.resolveYear(record);
          resolvedCount += 1;
          if (resolvedCount === this.progressLogInterval || resolvedCount % this.progressLogInterval === 0 || resolvedCount === orderedRecords.length) {
            console.log(`Progress: resolved dates for ${resolvedCount}/${orderedRecords.length} files`);
          }
          return { record, resolution, error: null };
        } catch (error) {
          resolvedCount += 1;
          if (resolvedCount === this.progressLogInterval || resolvedCount % this.progressLogInterval === 0 || resolvedCount === orderedRecords.length) {
            console.log(`Progress: resolved dates for ${resolvedCount}/${orderedRecords.length} files`);
          }
          return { record, resolution: null, error };
        }
      }
    );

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

        if (record.category === 'media') {
          const sidecars = sidecarPlan.mediaToSidecars.get(record.absPath) || [];
          for (const sidecar of sidecars) {
            const sidecarAction = await this.planAction(sidecar, yearBucket, 'metadata', `sidecar:${record.name}`, report);
            actions.push(sidecarAction);
          }
        }

        plannedCount += 1;
        if (plannedCount === this.progressLogInterval || plannedCount % this.progressLogInterval === 0 || plannedCount === orderedRecords.length) {
          console.log(`Progress: planned actions for ${plannedCount}/${orderedRecords.length} source files`);
        }
      } catch (error) {
        report.failures.push({ source: record.absPath, message: error.message });
      }
    }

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
      report.skippedDuplicates = actions.filter((action) => action.kind === 'duplicate').length;
      report.metadataFilesHandled = writeActions.filter((action) => action.category === 'metadata').length;
      report.renamedOnCollision = writeActions.filter((action) => action.wasRenamed).length;
      return;
    }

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
    }

    report.skippedDuplicates = actions.filter((action) => action.kind === 'duplicate').length;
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
      }
    }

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
      const hash = await this.computeHash(entry.comparePath);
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

  async walkFiles(rootPath) {
    const files = [];
    let skippedSymlinks = 0;
    let skippedUnreadableEntries = 0;
    const failures = [];
    const pending = [rootPath];

    while (pending.length > 0) {
      const currentPath = pending.pop();
      let entries;

      try {
        entries = await fs.readdir(currentPath, { withFileTypes: true });
      } catch (error) {
        skippedUnreadableEntries += 1;
        failures.push({ source: currentPath, message: error.message });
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
    }

    files.sort((left, right) => left.absPath.localeCompare(right.absPath));
    return { files, skippedSymlinks, skippedUnreadableEntries, failures };
  }
}

module.exports = {
  DEFAULT_EXTENSIONS,
  PhotoSorter,
  normalizeConfig
};