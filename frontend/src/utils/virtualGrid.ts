export type ResponsiveGridColumns = 1 | 2 | 3;

export const GRID_SM_BREAKPOINT_PX = 640;
export const GRID_LG_BREAKPOINT_PX = 1024;

export function getResponsiveGridColumns(viewportWidth: number): ResponsiveGridColumns {
  if (viewportWidth >= GRID_LG_BREAKPOINT_PX) return 3;
  if (viewportWidth >= GRID_SM_BREAKPOINT_PX) return 2;
  return 1;
}
