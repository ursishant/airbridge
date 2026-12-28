import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../src');

function readSrc(relativePath: string): string {
  return fs.readFileSync(path.join(SRC_DIR, relativePath), 'utf8');
}

describe('InlineTextInput focus-visible contract and static guards', () => {
  it('defines .ab-inline-input focus, focus-visible, density, mono, and inset rules in index.css', () => {
    const css = readSrc('index.css');

    assert.match(css, /\.ab-inline-input\s*\{/, 'index.css must define .ab-inline-input');
    assert.match(css, /\.ab-inline-input:focus\s*\{/, 'index.css must define .ab-inline-input:focus');
    assert.match(
      css,
      /\.ab-inline-input:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\)/s,
      '.ab-inline-input:focus-visible must use --focus-ring outline token'
    );
    assert.match(
      css,
      /\.ab-inline-input:focus-visible\s*\{[^}]*box-shadow:\s*0 0 0 2px var\(--focus-ring-offset\)/s,
      '.ab-inline-input:focus-visible must use --focus-ring-offset halo token'
    );
    assert.match(css, /\.ab-inline-input-compact\s*\{/, 'index.css must define .ab-inline-input-compact');
    assert.match(css, /\.ab-inline-input-default\s*\{/, 'index.css must define .ab-inline-input-default');
    assert.match(css, /\.ab-inline-input-mono\s*\{/, 'index.css must define .ab-inline-input-mono');
    assert.match(
      css,
      /\.ab-inline-input-inset:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus-ring\)[^}]*outline-offset:\s*-2px[^}]*box-shadow:\s*inset 0 0 0 4px var\(--focus-ring-offset\)/s,
      '.ab-inline-input-inset:focus-visible must define inset two-color focus ring'
    );
  });

  it('exports InlineTextInput with forwardRef, .ab-inline-input class, and outline-none sanitization', () => {
    const source = readSrc('components/InlineTextInput.tsx');

    assert.match(source, /export const InlineTextInput = forwardRef<HTMLInputElement,\s*InlineTextInputProps>/);
    assert.match(source, /'ab-inline-input'/);
    assert.match(source, /'ab-inline-input-compact'/);
    assert.match(source, /'ab-inline-input-default'/);
    assert.match(source, /'ab-inline-input-mono'/);
    assert.match(source, /'ab-inline-input-inset'/);
    // Ensure InlineTextInput never renders outline-none in its JSX markup
    assert.doesNotMatch(source, /className=["'`][^"'`]*outline-none/);
  });

  it('renders InlineTextInput in VaultInlineRenameForm without raw <input> or outline suppression', () => {
    const source = readSrc('components/VaultInlineRenameForm.tsx');

    assert.match(source, /import\s*\{\s*InlineTextInput\s*\}\s*from\s*'\.\/InlineTextInput'/);
    assert.match(source, /<InlineTextInput\b/);
    assert.doesNotMatch(source, /<input\b/, 'VaultInlineRenameForm must not render raw <input>');
    assert.doesNotMatch(source, /\b(?:focus:)?outline-none\b/, 'VaultInlineRenameForm must not suppress outlines');
  });

  it('renders InlineTextInput in IncomingTransferModal without raw <input> or inline input outline suppression', () => {
    const source = readSrc('components/IncomingTransferModal.tsx');

    assert.match(source, /import\s*\{\s*InlineTextInput\s*\}\s*from\s*'\.\/InlineTextInput'/);
    const inlineMatches = source.match(/<InlineTextInput\b[\s\S]*?\/>/g) ?? [];
    assert.equal(inlineMatches.length, 2, 'IncomingTransferModal must use InlineTextInput for both inline text fields');
    assert.doesNotMatch(source, /<input\b/, 'IncomingTransferModal must not render raw <input>');
    assert.doesNotMatch(
      source,
      /(?<![a-z0-9_-]:)outline-none|\bfocus:outline-none\b/,
      'IncomingTransferModal must not apply outline-none or focus:outline-none'
    );
    for (const block of inlineMatches) {
      assert.doesNotMatch(
        block,
        /\bborder-blue-500\b/,
        'IncomingTransferModal InlineTextInput must not apply static border-blue-500'
      );
      assert.doesNotMatch(
        block,
        /\bring-2\b/,
        'IncomingTransferModal InlineTextInput must not apply static ring-2'
      );
    }
  });
});
