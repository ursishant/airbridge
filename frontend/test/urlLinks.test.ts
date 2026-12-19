import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractFirstSafeUrl,
  normalizeSafeUrl,
  tokenizeTextWithLinks,
} from '../src/utils/urlLinks.ts';

describe('urlLinks utilities', () => {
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
    it('returns empty array for empty input and single text segment when no links exist', () => {
      assert.deepEqual(tokenizeTextWithLinks(''), []);
      assert.deepEqual(tokenizeTextWithLinks('Hello AirBridge peer!'), [
        { type: 'text', text: 'Hello AirBridge peer!' },
      ]);
    });

    it('parses single http and https URLs including LAN IP and port', () => {
      assert.deepEqual(tokenizeTextWithLinks('https://example.com/docs?tab=1#top'), [
        {
          type: 'link',
          text: 'https://example.com/docs?tab=1#top',
          href: 'https://example.com/docs?tab=1#top',
        },
      ]);

      assert.deepEqual(tokenizeTextWithLinks('http://192.168.1.42:5050/?ticket=abc'), [
        {
          type: 'link',
          text: 'http://192.168.1.42:5050/?ticket=abc',
          href: 'http://192.168.1.42:5050/?ticket=abc',
        },
      ]);
    });

    it('parses multiple embedded URLs with surrounding plain text', () => {
      assert.deepEqual(
        tokenizeTextWithLinks('Compare https://example.com and http://localhost:5050/chat now'),
        [
          { type: 'text', text: 'Compare ' },
          { type: 'link', text: 'https://example.com', href: 'https://example.com/' },
          { type: 'text', text: ' and ' },
          { type: 'link', text: 'http://localhost:5050/chat', href: 'http://localhost:5050/chat' },
          { type: 'text', text: ' now' },
        ],
      );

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
        ],
      );
    });

    it('normalizes www. and common bare-domain URLs with https://', () => {
      assert.deepEqual(tokenizeTextWithLinks('Visit www.example.org/guide today'), [
        { type: 'text', text: 'Visit ' },
        {
          type: 'link',
          text: 'www.example.org/guide',
          href: 'https://www.example.org/guide',
        },
        { type: 'text', text: ' today' },
      ]);

      assert.deepEqual(tokenizeTextWithLinks('Docs at docs.airbridge.dev/setup:8080 or example.com:8080/api'), [
        { type: 'text', text: 'Docs at ' },
        {
          type: 'link',
          text: 'docs.airbridge.dev/setup:8080',
          href: 'https://docs.airbridge.dev/setup:8080',
        },
        { type: 'text', text: ' or ' },
        {
          type: 'link',
          text: 'example.com:8080/api',
          href: 'https://example.com:8080/api',
        },
      ]);
    });

    it('strips trailing sentence punctuation and unbalanced wrappers while preserving balanced parentheses', () => {
      assert.deepEqual(
        tokenizeTextWithLinks('See (https://en.wikipedia.org/wiki/Air_(band)), and [https://example.com/a].'),
        [
          { type: 'text', text: 'See (' },
          {
            type: 'link',
            text: 'https://en.wikipedia.org/wiki/Air_(band)',
            href: 'https://en.wikipedia.org/wiki/Air_(band)',
          },
          { type: 'text', text: '), and [' },
          {
            type: 'link',
            text: 'https://example.com/a',
            href: 'https://example.com/a',
          },
          { type: 'text', text: '].' },
        ],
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
        ],
      );

      assert.deepEqual(tokenizeTextWithLinks('Check www.example.com! Is it up?'), [
        { type: 'text', text: 'Check ' },
        { type: 'link', text: 'www.example.com', href: 'https://www.example.com/' },
        { type: 'text', text: '! Is it up?' },
      ]);
    });

    it('rejects javascript:, data:, file:, vbscript:, ftp:, mailto:, and email addresses as plain text', () => {
      const unsafeInputs = [
        'javascript:alert(1)',
        'JAVASCRIPT:alert(document.cookie)',
        'javascript://example.com/%0aalert(1)',
        'javascript:window.open("https://example.com")',
        'data:text/html,<script>alert(1)</script>',
        'data:text/html,%3Ca%20href=%22https://example.com%22%3Eclick%3C/a%3E',
        'file:///etc/passwd',
        'file:///Users/demo/example.com/report.txt',
        'vbscript:msgbox(1)',
        'ftp://files.example.com/pub',
        'mailto:user@example.com',
        'Contact user@example.com for help',
        'https://',
        'www.',
      ];

      for (const input of unsafeInputs) {
        assert.deepEqual(tokenizeTextWithLinks(input), [{ type: 'text', text: input }]);
        assert.equal(extractFirstSafeUrl(input), null);
      }
    });
  });

  describe('extractFirstSafeUrl', () => {
    it('returns the first safe URL match with normalized href and display text', () => {
      assert.deepEqual(extractFirstSafeUrl('Try javascript:alert(1) or www.example.com/path, then https://second.org'), {
        text: 'www.example.com/path',
        href: 'https://www.example.com/path',
      });
    });

    it('returns null when no safe URL is present', () => {
      assert.equal(extractFirstSafeUrl('javascript:alert(1) data:text/plain,hi file:///tmp/a'), null);
      assert.equal(extractFirstSafeUrl('just plain text'), null);
      assert.equal(extractFirstSafeUrl(''), null);
    });
  });
});
