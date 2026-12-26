'use strict';

const readline = require('node:readline');

function isInteractiveTty({ stdin, stderr, json = false } = {}) {
  return Boolean(!json && stdin && stdin.isTTY && stderr && stderr.isTTY);
}

function promptLine(promptText, { stdin, stderr } = {}) {
  return new Promise((resolve) => {
    if (stderr && typeof stderr.write === 'function') {
      stderr.write(promptText);
    }
    const rl = readline.createInterface({
      input: stdin,
      crlfDelay: Infinity,
      terminal: false,
    });
    let settled = false;
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(answer);
    };
    rl.once('line', (line) => finish(String(line).trim()));
    rl.once('close', () => finish(''));
  });
}

function ensureNonTtyConfirmationAllowed({
  yes = false,
  stdin = process.stdin,
  stderr = process.stderr,
  json = false,
  actionDescription = 'this destructive action',
  requireNonTtyYes = true,
} = {}) {
  if (yes) return;
  if (!requireNonTtyYes) return;
  if (!isInteractiveTty({ stdin, stderr, json })) {
    throw new Error(
      `Refusing to run ${actionDescription} in non-interactive mode without --yes (-y). Re-run with --yes to confirm.`,
    );
  }
}

async function confirmDestructiveAction({
  promptText,
  actionDescription = 'this destructive action',
  yes = false,
  stdin = process.stdin,
  stderr = process.stderr,
  json = false,
  promptLineImpl = promptLine,
  requireNonTtyYes = true,
} = {}) {
  if (yes) {
    return true;
  }

  if (!isInteractiveTty({ stdin, stderr, json })) {
    if (requireNonTtyYes) {
      throw new Error(
        `Refusing to run ${actionDescription} in non-interactive mode without --yes (-y). Re-run with --yes to confirm.`,
      );
    }
    return true;
  }

  const answer = await promptLineImpl(`${promptText} [y/N] `, {
    stdin,
    stderr,
  });
  const normalized = String(answer || '')
    .trim()
    .toLowerCase();
  return normalized === 'y' || normalized === 'yes';
}

module.exports = {
  isInteractiveTty,
  promptLine,
  ensureNonTtyConfirmationAllowed,
  confirmDestructiveAction,
};
