import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getFolderBreadcrumbAriaProps } from '../src/hooks/useFolderNavigationFocus.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(__dirname, '../src');

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(srcRoot, relPath), 'utf8');
}

describe('useFolderNavigationFocus and shared folder navigation contracts', () => {
  it('enforces aria-current="location" only on the active breadcrumb item', () => {
    assert.deepEqual(getFolderBreadcrumbAriaProps(true), { 'aria-current': 'location' });
    assert.deepEqual(getFolderBreadcrumbAriaProps(false), {});
  });

  it('builds useFolderNavigationFocus on top of useFocusTransition', () => {
    const hookSrc = readSrc('hooks/useFolderNavigationFocus.ts');
    assert.match(hookSrc, /import\s+\{\s*useFocusTransition\s*\}\s+from\s+'\.\/useFocusTransition\.ts'/);
    assert.match(hookSrc, /useFocusTransition\(/);
    assert.match(hookSrc, /aria-current="location"/);
    assert.match(hookSrc, /allowProgrammaticTabIndex:\s*true/);
  });

  it('adopts useFolderNavigationFocus in ShareFolderBrowser, VaultExplorerChrome, and VaultMoveModal without altering Vault drag-and-drop', () => {
    const shareFolderSrc = readSrc('components/ShareFolderBrowser.tsx');
    assert.match(shareFolderSrc, /useFolderNavigationFocus/);
    assert.match(shareFolderSrc, /navigateWithFocus/);
    assert.match(shareFolderSrc, /getCrumbAriaProps/);
    assert.match(shareFolderSrc, /<LiveStatusRegion[\s\S]*?politeness="polite"[\s\S]*?active=\{loading\}/);
    assert.match(
      shareFolderSrc,
      /<LiveStatusRegion[\s\S]*?politeness="assertive"[\s\S]*?active=\{!loading && Boolean\(loadError\)\}/
    );
    assert.match(
      shareFolderSrc,
      /<LiveStatusRegion[\s\S]*?politeness="polite"[\s\S]*?active=\{!loading && !loadError && entries\.length === 0\}/
    );

    const vaultChromeSrc = readSrc('components/VaultExplorerChrome.tsx');
    assert.match(vaultChromeSrc, /useFolderNavigationFocus/);
    assert.match(vaultChromeSrc, /navigateWithFocus/);
    assert.match(vaultChromeSrc, /getCrumbAriaProps\(true\)/);
    assert.equal(vaultChromeSrc.includes('aria-current="page"'), false);
    assert.match(vaultChromeSrc, /onDragOver=/);
    assert.match(vaultChromeSrc, /onDrop=/);
    assert.match(vaultChromeSrc, /VAULT_MOVE_MIME/);

    const vaultMoveSrc = readSrc('components/VaultMoveModal.tsx');
    assert.match(vaultMoveSrc, /useFolderNavigationFocus/);
    assert.match(vaultMoveSrc, /navigateWithFocus/);
    assert.match(vaultMoveSrc, /getCrumbAriaProps\(true\)/);
    assert.equal(vaultMoveSrc.includes('disabled={isLast}'), false);
  });

  it('wires ShareDownloadPage bundle folder toggle and directory download buttons to localized Label in Name keys', () => {
    const sharePageSrc = readSrc('components/ShareDownloadPage.tsx');
    assert.match(
      sharePageSrc,
      /isFolderExpanded\s*\?\s*t\('shareDownload\.hideFolderAria',\s*\{\s*name:\s*item\.name\s*\}\)\s*:\s*t\('shareDownload\.browseFolderAria',\s*\{\s*name:\s*item\.name\s*\}\)/
    );
    assert.match(
      sharePageSrc,
      /item\.isDirectory\s*\?\s*t\('shareDownload\.downloadZipItemAria',\s*\{\s*name:\s*item\.name\s*\}\)\s*:\s*t\('shareDownload\.downloadItemAria',\s*\{\s*name:\s*item\.name\s*\}\)/
    );
  });
});
