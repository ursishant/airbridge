import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractFirstSafeUrl,
  normalizeSafeUrl,
  tokenizeTextWithLinks,
} from '../src/utils/urlLinks.ts';

describe('normalizeSafeUrl', () => {
  it('accepts valid http and https URLs including LAN IPs and ports', () => {
    assert.equal(normalizeSafeUrl('https://example.com/path?a=1#hash'), 'https://example.com/path?a=1#hash');
    assert.equal(normalizeSafeUrl('http://192.168.1.42:5050/api/health'), 'http://192.168.1.42:5050/api/health');
    assert.equal(normalizeSafeUrl('http://localhost:5173'), 'http://localhost:5173/');
  });

  it('normalizes www. and bare domains with https://', () => {
    assert.equal(normalizeSafeUrl('www.example.com/docs'), 'https://www.example.com/docs');
    assert.equal(normalizeSafeUrl('airbridge.dev'), 'https://airbridge.dev/');
  });

  it('rejects non-HTTP(S) schemes and malformed URLs', () => {
    assert.equal(normalizeSafeUrl('javascript:alert(1)'), null);
    assert.equal(normalizeSafeUrl('JAVASCRIPT:void(0)'), null);
    assert.equal(normalizeSafeUrl('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(normalizeSafeUrl('file:///etc/passwd'), null);
    assert.equal(normalizeSafeUrl('vbscript:msgbox(1)'), null);
    assert.equal(normalizeSafeUrl('ftp://example.com/file.zip'), null);
    assert.equal(normalizeSafeUrl('https://'), null);
    assert.equal(normalizeSafeUrl('http://.'), null);
    assert.equal(normalizeSafeUrl('   '), null);
  });
});

describe('tokenizeTextWithLinks', () => {
  it('returns plain text unchanged when no URLs are present', () => {
    assert.deepEqual(tokenizeTextWithLinks('Just a regular note without links.'), [
      { type: 'text', text: 'Just a regular note without links.' },
    ]);
    assert.deepEqual(tokenizeTextWithLinks(''), []);
  });

  it('tokenizes a single standalone URL', () => {
    assert.deepEqual(tokenizeTextWithLinks('https://example.com/guide'), [
      { type: 'link', text: 'https://example.com/guide', href: 'https://example.com/guide' },
    ]);
  });

  it('tokenizes multiple embedded URLs with www. and bare-domain normalization', () => {
    assert.deepEqual(
      tokenizeTextWithLinks('See https://example.com/a, www.github.com/ursishant and airbridge.dev/docs!'),
      [
        { type: 'text', text: 'See ' },
        { type: 'link', text: 'https://example.com/a', href: 'https://example.com/a' },
        { type: 'text', text: ', ' },
        { type: 'link', text: 'www.github.com/ursishant', href: 'https://www.github.com/ursishant' },
        { type: 'text', text: ' and ' },
        { type: 'link', text: 'airbridge.dev/docs', href: 'https://airbridge.dev/docs' },
        { type: 'text', text: '!' },
      ]
    );
  });

  it('strips trailing sentence punctuation and unbalanced closing brackets', () => {
    assert.deepEqual(tokenizeTextWithLinks('Check (https://example.com/docs).'), [
      { type: 'text', text: 'Check (' },
      { type: 'link', text: 'https://example.com/docs', href: 'https://example.com/docs' },
      { type: 'text', text: ').' },
    ]);

    assert.deepEqual(tokenizeTextWithLinks('[https://example.com/a], and [www.example.org/b];'), [
      { type: 'text', text: '[' },
      { type: 'link', text: 'https://example.com/a', href: 'https://example.com/a' },
      { type: 'text', text: '], and [' },
      { type: 'link', text: 'www.example.org/b', href: 'https://www.example.org/b' },
      { type: 'text', text: '];' },
    ]);
  });

  it('preserves balanced parentheses in paths such as Wikipedia URLs', () => {
    assert.deepEqual(
      tokenizeTextWithLinks('Read https://en.wikipedia.org/wiki/AirDrop_(software).'),
      [
        { type: 'text', text: 'Read ' },
        {
          type: 'link',
          text: 'https://en.wikipedia.org/wiki/AirDrop_(software)',
          href: 'https://en.wikipedia.org/wiki/AirDrop_(software)',
        },
        { type: 'text', text: '.' },
      ]
    );

    assert.deepEqual(
      tokenizeTextWithLinks('(https://en.wikipedia.org/wiki/AirDrop_(software))'),
      [
        { type: 'text', text: '(' },
        {
          type: 'link',
          text: 'https://en.wikipedia.org/wiki/AirDrop_(software)',
          href: 'https://en.wikipedia.org/wiki/AirDrop_(software)',
        },
        { type: 'text', text: ')' },
      ]
    );
  });

  it('keeps javascript:, data:, file:, and email addresses as plain text', () => {
    const unsafeInputs = [
      'javascript:alert(1)',
      'javascript:window.open("https://example.com")',
      'data:text/html,<script>alert(1)</script>',
      'data:text/html,%3Ca%20href=%22https://example.com%22%3Eclick%3C/a%3E',
      'file:///Users/demo/example.com/report.txt',
      'ftp://example.com/archive.tar.gz',
      'Contact alice@example.com for details.',
      'Incomplete link: https://',
    ];

    for (const input of unsafeInputs) {
      assert.deepEqual(tokenizeTextWithLinks(input), [{ type: 'text', text: input }]);
      assert.equal(extractFirstSafeUrl(input), null);
    }
  });
});

describe('extractFirstSafeUrl', () => {
  it('returns the first validated href and display text', () => {
    assert.deepEqual(
      extractFirstSafeUrl('Try www.example.com/start or https://second.example.org'),
      {
        href: 'https://www.example.com/start',
        text: 'www.example.com/start',
      }
    );
  });

  it('skips unsafe schemes and still finds a later safe URL', () => {
    assert.deepEqual(
      extractFirstSafeUrl('Ignore javascript:alert(1) and open https://example.com/safe.'),
      {
        href: 'https://example.com/safe',
        text: 'https://example.com/safe',
      }
    );
  });
});
