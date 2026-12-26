import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GRID_LG_BREAKPOINT_PX,
  GRID_SM_BREAKPOINT_PX,
  getResponsiveGridColumns,
} from '../src/utils/virtualGrid.ts';

describe('getResponsiveGridColumns', () => {
  it('returns 1 column below the sm breakpoint (640px)', () => {
    assert.equal(getResponsiveGridColumns(0), 1);
    assert.equal(getResponsiveGridColumns(390), 1);
    assert.equal(getResponsiveGridColumns(GRID_SM_BREAKPOINT_PX - 1), 1);
  });

  it('returns 2 columns between sm (640px) and lg (1024px)', () => {
    assert.equal(getResponsiveGridColumns(GRID_SM_BREAKPOINT_PX), 2);
    assert.equal(getResponsiveGridColumns(768), 2);
    assert.equal(getResponsiveGridColumns(GRID_LG_BREAKPOINT_PX - 1), 2);
  });

  it('returns 3 columns at and above the lg breakpoint (1024px)', () => {
    assert.equal(getResponsiveGridColumns(GRID_LG_BREAKPOINT_PX), 3);
    assert.equal(getResponsiveGridColumns(1280), 3);
    assert.equal(getResponsiveGridColumns(1920), 3);
  });
});
