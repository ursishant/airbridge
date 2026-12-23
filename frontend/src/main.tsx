import { Suspense } from 'react'
import App from './App.tsx'
import { bootstrapRoot } from './bootstrapRoot.tsx'
import { RouteLoadingShell } from './components/LoadingShells.tsx'
import { LazyExtensionHostGate } from './utils/lazyRegistry.ts'

const ExtensionHostGate = LazyExtensionHostGate.Component

const dashboard = window.location.protocol === 'chrome-extension:'
  ? (
    <Suspense fallback={<RouteLoadingShell />}>
      <ExtensionHostGate><App /></ExtensionHostGate>
    </Suspense>
  )
  : <App />

void bootstrapRoot(dashboard)
