import { getSimulatorManager } from '../../utils/simulator-manager';

export default defineEventHandler(async () => {
  const manager = getSimulatorManager();
  await manager.stop();
  return { ok: true, state: manager.state };
});
