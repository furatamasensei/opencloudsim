// Operator diagnostics: proves where frame batching happens without reading the CI job log.
export default defineEventHandler(() => getSimulatorManager().stats());
