import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CONCURRENCY,
  formatDuration,
  parseConcurrency as parseSharedConcurrency,
  runSuite,
  runSuites as runSharedSuites,
} from './run-playwright-suites.mjs';

const __filename = fileURLToPath(import.meta.url);

export { DEFAULT_CONCURRENCY, formatDuration, runSuite };

export const LIVE_REGION_SUITES = [
  'test/colocatedLiveRegions.test.mjs',
];

export const A11Y_FLOW_SHARD_1_SUITES = [
  'test/joinRoom.test.mjs',
  'test/stackedModalAndPeerRenameA11y.test.mjs',
  'test/peerChatAndBadgesA11y.test.mjs',
  'test/videoPreviewPlayerA11y.test.mjs',
  'test/vaultInlineRenameFocus.test.mjs',
  'test/clipboardLightboxA11y.test.mjs',
  'test/wizardAndRoomLimitA11y.test.mjs',
];

export const A11Y_FLOW_SHARD_2_SUITES = [
  'test/focusHandoffFlows.test.mjs',
  'test/directDropModalA11y.test.mjs',
  'test/activeLinksDrawer.test.mjs',
  'test/dynamicIslandKeyboard.test.mjs',
  'test/incomingTransferModalEscape.test.mjs',
  'test/outboxTransitions.test.mjs',
  'test/slidingIndicatorReducedMotion.test.mjs',
];

export const A11Y_FLOW_SUITES = [
  ...LIVE_REGION_SUITES,
  ...A11Y_FLOW_SHARD_1_SUITES,
  ...A11Y_FLOW_SHARD_2_SUITES,
];

export const A11Y_FLOW_SHARDS = Object.freeze({
  all: A11Y_FLOW_SUITES,
  'live-regions': LIVE_REGION_SUITES,
  '1': A11Y_FLOW_SHARD_1_SUITES,
  '2': A11Y_FLOW_SHARD_2_SUITES,
});

export function resolveA11yFlowShard(argv = []) {
  let shard = 'all';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--shard') {
      const nextValue = argv[i + 1];
      if (!nextValue || nextValue.trim() === '') {
        throw new Error('Missing value for --shard option. Expected one of: all, live-regions, 1, 2.');
      }
      shard = nextValue.trim();
      i += 1;
      continue;
    }

    if (arg.startsWith('--shard=')) {
      const value = arg.slice('--shard='.length).trim();
      if (value === '') {
        throw new Error('Missing value for --shard option. Expected one of: all, live-regions, 1, 2.');
      }
      shard = value;
      continue;
    }

    throw new Error(`Unknown option "${arg}".`);
  }

  if (!Object.prototype.hasOwnProperty.call(A11Y_FLOW_SHARDS, shard)) {
    throw new Error(
      `Invalid --shard="${shard}"; expected one of: ${Object.keys(A11Y_FLOW_SHARDS).join(', ')}.`,
    );
  }

  const suites = A11Y_FLOW_SHARDS[shard];
  const label =
    shard === 'all'
      ? 'accessibility flow'
      : shard === 'live-regions'
        ? 'live regions'
        : `accessibility flow (shard ${shard})`;
  const summaryTitle =
    shard === 'all'
      ? 'Accessibility Flow Suite Summary'
      : shard === 'live-regions'
        ? 'Live Regions Suite Summary'
        : `Accessibility Flow Suite Summary (Shard ${shard})`;

  return { shard, suites, label, summaryTitle };
}

export function parseConcurrency(
  rawValue,
  suiteCount = A11Y_FLOW_SUITES.length,
  envVarName = 'A11Y_FLOWS_CONCURRENCY',
) {
  return parseSharedConcurrency(rawValue, suiteCount, envVarName);
}

export async function runSuites(suites = A11Y_FLOW_SUITES, options = {}) {
  return runSharedSuites(suites, {
    label: 'accessibility flow',
    summaryTitle: 'Accessibility Flow Suite Summary',
    cachePrefix: '.vite-a11y-',
    concurrencyEnvVars: ['A11Y_FLOWS_CONCURRENCY', 'PLAYWRIGHT_SUITES_CONCURRENCY'],
    ...options,
  });
}

async function main(argv = process.argv.slice(2)) {
  try {
    const { suites, label, summaryTitle } = resolveA11yFlowShard(argv);
    const summary = await runSuites(suites, { label, summaryTitle });
    if (summary.failedCount > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`a11y-flows runner error: ${message}\n`);
    process.exitCode = 1;
  }
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === __filename;

if (isMainModule) {
  await main();
}
