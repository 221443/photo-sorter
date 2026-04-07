const fs = require('node:fs/promises');
const path = require('node:path');

const { PhotoSorter, normalizeConfig } = require('./organizer');

function printUsage() {
  console.log('Usage: node src/index.js [--config <path>] [--help]');
  console.log('');
  console.log('Defaults:');
  console.log('  --config photo-sorter.config.yaml');
}

function parseArgs(argv) {
  const args = { configPath: 'photo-sorter.config.yaml', help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];

    if (value === '--help' || value === '-h') {
      args.help = true;
      continue;
    }

    if (value === '--config' || value === '-c') {
      const nextValue = argv[index + 1];
      if (!nextValue) {
        throw new Error('Missing value for --config.');
      }
      args.configPath = nextValue;
      index += 1;
      continue;
    }

    throw new Error(`Unknown argument: ${value}`);
  }

  return args;
}

function printSummary(report) {
  console.log('');
  console.log('Summary');
  console.log('-------');
  console.log(`Mode: ${report.operation}${report.dryRun ? ' (dry-run)' : ''}`);
  console.log(`Scanned source files: ${report.scannedSourceFiles}`);
  console.log(`Scanned destination files: ${report.scannedDestinationFiles}`);
  console.log(`Planned writes: ${report.plannedWrites}`);
  console.log(`Copied: ${report.copied}`);
  console.log(`Moved: ${report.moved}`);
  console.log(`Duplicate source deletions: ${report.deletedDuplicateSources}`);
  console.log(`Skipped duplicates: ${report.skippedDuplicates}`);
  console.log(`Unknown year: ${report.unknownYearCount}`);
  console.log(`Metadata sidecars handled: ${report.metadataFilesHandled}`);
  console.log(`Renamed on collision: ${report.renamedOnCollision}`);
  console.log(`Ambiguous sidecars: ${report.ambiguousSidecars.length}`);
  console.log(`Symlinks skipped: ${report.skippedSymlinks}`);
  console.log(`Unreadable entries skipped: ${report.skippedUnreadableEntries}`);
  console.log(`Failures: ${report.failures.length}`);

  if (report.ambiguousSidecars.length > 0) {
    console.log('');
    console.log('Ambiguous sidecars');
    console.log('------------------');
    for (const entry of report.ambiguousSidecars) {
      console.log(`${entry.json} -> ${entry.matches.join(', ')}`);
    }
  }

  if (report.failures.length > 0) {
    console.log('');
    console.log('Failures');
    console.log('--------');
    for (const entry of report.failures) {
      console.log(`${entry.source}: ${entry.message}`);
    }
  }
}

async function writeReportFile(report, reportPath) {
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const config = await normalizeConfig(args.configPath);
  const sorter = new PhotoSorter(config);

  try {
    const report = await sorter.run();
    printSummary(report);

    if (config.reportPath && !config.dryRun) {
      await writeReportFile(report, config.reportPath);
      console.log('');
      console.log(`Report written to ${config.reportPath}`);
    } else if (config.reportPath && config.dryRun) {
      console.log('');
      console.log(`Dry-run skipped writing report file: ${config.reportPath}`);
    }
  } finally {
    await sorter.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});