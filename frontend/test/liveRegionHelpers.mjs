/**
 * Wait for a pre-mounted LiveStatusRegion (which stays mounted with className="sr-only"
 * and empty children while inactive) to become active: attached, lacking `sr-only`,
 * and containing non-empty trimmed text (optionally matching `expectedText`).
 *
 * Do NOT use on `visuallyHidden={true}` regions that keep `sr-only` when active.
 *
 * @param {import('playwright').Locator} locator
 * @param {{ timeout?: number, expectedText?: string | RegExp }} [options]
 */
export async function waitForActiveLiveRegion(locator, options = {}) {
  const { timeout, expectedText } = options;
  const hasPositiveTimeout = typeof timeout === 'number' && timeout > 0;
  const deadline = hasPositiveTimeout ? Date.now() + timeout : undefined;

  const getTimeoutOptions = () => {
    if (deadline !== undefined) {
      return { timeout: Math.max(1, deadline - Date.now()) };
    }
    if (timeout !== undefined) {
      return { timeout };
    }
    return undefined;
  };

  await locator.waitFor({ state: 'attached', ...getTimeoutOptions() });
  const handle = await locator.elementHandle(getTimeoutOptions());
  if (!handle) {
    throw new Error('Expected live region element to be attached');
  }

  try {
    const expectedString = typeof expectedText === 'string' ? expectedText : null;
    const expectedRegex =
      expectedText instanceof RegExp
        ? { source: expectedText.source, flags: expectedText.flags }
        : null;

    await locator.page().waitForFunction(
      ([el, expectedStr, expectedRe]) => {
        if (!el || !el.isConnected || el.classList.contains('sr-only')) {
          return false;
        }
        const trimmed = (el.textContent || '').trim();
        if (trimmed.length === 0) {
          return false;
        }
        if (expectedStr !== null) {
          return trimmed.includes(expectedStr);
        }
        if (expectedRe !== null) {
          return new RegExp(expectedRe.source, expectedRe.flags).test(trimmed);
        }
        return true;
      },
      [handle, expectedString, expectedRegex],
      getTimeoutOptions()
    );
  } finally {
    await handle.dispose().catch(() => {});
  }
}
