import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getSaveFolderErrorRegionProps,
  getSaveFolderInputA11yProps,
  resolveSaveFolderBrowseError,
  resolveSaveFolderSaveError,
} from '../src/hooks/useSaveFolderControls.ts';

describe('useSaveFolderControls helpers', () => {
  it('marks non-empty server save errors as fallback English and uses localized message otherwise', () => {
    assert.deepEqual(
      resolveSaveFolderSaveError(
        { error: 'Directory does not exist or is not writable' },
        'Could not update folder',
      ),
      {
        message: 'Directory does not exist or is not writable',
        isFallback: true,
      },
    );

    assert.deepEqual(
      resolveSaveFolderSaveError({ error: '   ' }, 'Could not update folder'),
      {
        message: 'Could not update folder',
        isFallback: false,
      },
    );

    assert.deepEqual(
      resolveSaveFolderSaveError({}, 'Could not update folder'),
      {
        message: 'Could not update folder',
        isFallback: false,
      },
    );
  });

  it('resolves browse errors with fallback language unless error is locally marked unavailable', () => {
    assert.equal(resolveSaveFolderBrowseError({ ok: true }), null);
    assert.equal(resolveSaveFolderBrowseError({ ok: false, error: '   ' }), null);

    assert.deepEqual(
      resolveSaveFolderBrowseError({ ok: false, error: 'Native folder picker timed out' }),
      {
        message: 'Native folder picker timed out',
        isFallback: true,
      },
    );

    assert.deepEqual(
      resolveSaveFolderBrowseError({
        ok: false,
        error: 'El selector de carpetas no está disponible',
        unavailable: true,
      }),
      {
        message: 'El selector de carpetas no está disponible',
        isFallback: false,
      },
    );
  });

  it('builds consistent input aria-invalid and aria-describedby attributes', () => {
    assert.deepEqual(getSaveFolderInputA11yProps('', 'folder-err-1'), {
      'aria-invalid': false,
      'aria-describedby': undefined,
    });

    assert.deepEqual(getSaveFolderInputA11yProps('Path is required', 'folder-err-1'), {
      'aria-invalid': true,
      'aria-describedby': 'folder-err-1',
    });
  });

  it('emits lang="en" only for fallback errors in non-English locales', () => {
    assert.deepEqual(getSaveFolderErrorRegionProps('Server error', 'err-1', 'en', true), {
      id: 'err-1',
      politeness: 'assertive',
      active: true,
      lang: undefined,
    });

    assert.deepEqual(getSaveFolderErrorRegionProps('Server error', 'err-1', 'es', true), {
      id: 'err-1',
      politeness: 'assertive',
      active: true,
      lang: 'en',
    });

    assert.deepEqual(getSaveFolderErrorRegionProps('La ruta es obligatoria', 'err-1', 'es', false), {
      id: 'err-1',
      politeness: 'assertive',
      active: true,
      lang: undefined,
    });

    assert.deepEqual(getSaveFolderErrorRegionProps('', 'err-1', 'es', false), {
      id: 'err-1',
      politeness: 'assertive',
      active: false,
      lang: undefined,
    });
  });
});
