import { Suspense } from 'react'
import { bootstrapRoot } from './bootstrapRoot.tsx'
import { RouteLoadingShell } from './components/LoadingShells.tsx'
import { LazyExtensionHostGate, LazyRoomDashboardApp } from './utils/lazyRegistry.ts'

const ExtensionHostGate = LazyExtensionHostGate.Component
const RoomDashboardApp = LazyRoomDashboardApp.Component

void bootstrapRoot(
  <Suspense fallback={<RouteLoadingShell />}>
    <ExtensionHostGate>
      <Suspense fallback={<RouteLoadingShell />}>
        <RoomDashboardApp />
      </Suspense>
    </ExtensionHostGate>
  </Suspense>,
)
