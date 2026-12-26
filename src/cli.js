#!/usr/bin/env node
import path from 'node:path';
import { DownloadTask, BandwidthLimiter } from './engine/downloader.js';
import { formatBytes, formatDuration, getDefaultDownloadDir } from './engine/utils.js';

function printHelp() {
  console.log(`
  ⚡ BoltDM CLI — Fast Zero-Merge Adaptive Downloader

  Usage:
    node src/cli.js <url> [options]

  Options:
    -o, --dir <path>       Output directory (default: ~/Downloads/BoltDM)
    -f, --filename <name>  Custom output filename
    -c, --max-conn <num>   Max adaptive connections (default: 16)
    -l, --limit <MB/s>     Bandwidth limit in MB/s (default: unlimited)
    -m, --mirror <url>     Additional mirror URL (can be passed multiple times)
    --sha256 <hash>        Verify SHA-256 hash automatically after download
    --md5 <hash>           Verify MD5 hash automatically after download
    -h, --help             Show this help
`);
}

function parseArgs(argv) {
  const opts = {
    url: null,
    downloadDir: getDefaultDownloadDir(),
    filename: null,
    maxConnections: 16,
    limitBytes: 0,
    mirrors: [],
    expectedHash: null,
    hashAlgorithm: 'sha256',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    } else if (arg === '-o' || arg === '--dir') {
      opts.downloadDir = path.resolve(argv[++i]);
    } else if (arg === '-f' || arg === '--filename') {
      opts.filename = argv[++i];
    } else if (arg === '-c' || arg === '--max-conn') {
      opts.maxConnections = Number(argv[++i]) || 16;
    } else if (arg === '-l' || arg === '--limit') {
      opts.limitBytes = Math.round((Number(argv[++i]) || 0) * 1024 * 1024);
    } else if (arg === '-m' || arg === '--mirror') {
      opts.mirrors.push(argv[++i]);
    } else if (arg === '--sha256') {
      opts.expectedHash = argv[++i];
      opts.hashAlgorithm = 'sha256';
    } else if (arg === '--md5') {
      opts.expectedHash = argv[++i];
      opts.hashAlgorithm = 'md5';
    } else if (!arg.startsWith('-') && !opts.url) {
      opts.url = arg;
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.url) {
    printHelp();
    process.exit(1);
  }

  const limiter = new BandwidthLimiter(opts.limitBytes);
  const task = new DownloadTask(opts, limiter);
  const startTime = Date.now();

  task.on('update', (s) => {
    const barWidth = 28;
    const filled = Math.round((s.progress / 100) * barWidth);
    const bar = '█'.repeat(filled) + '░'.repeat(Math.max(0, barWidth - filled));
    const line = `\r  ⚡ [${bar}] ${s.progress.toFixed(1).padStart(5)}% | ${formatBytes(s.speed).padStart(9)}/s | ${s.activeWorkers}/${s.targetConnections} conn | ETA ${formatDuration(s.eta).padEnd(7)}`;
    process.stdout.write(line);
  });

  process.once('SIGINT', async () => {
    process.stdout.write('\n  Pausing and saving checkpoint...\n');
    await task.pause();
    process.exit(0);
  });

  await task.start();

  if (task.state === 'completed') {
    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`\n\n  ✓ Saved to: ${task.filePath}`);
    console.log(`    Size: ${formatBytes(task.totalSize > 0 ? task.totalSize : task.downloadedBytes)} | Time: ${elapsedSec}s | Peak: ${formatBytes(task.peakSpeed)}/s | Merge time: 0ms`);
    if (task.expectedHash) {
      console.log(`    ${task.hashAlgorithm.toUpperCase()}: ${task.hashStatus === 'valid' ? '✓ MATCH' : '✕ MISMATCH'} (${task.computedHash})`);
      if (task.hashStatus !== 'valid') process.exit(2);
    }
  } else {
    console.error(`\n\n  ✕ Download failed: ${task.error}`);
    process.exit(1);
  }
}

main();
