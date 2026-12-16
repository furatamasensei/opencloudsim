import { getSimulatorManager } from '../utils/simulator-manager';

export default defineEventHandler(() => {
  const manager = getSimulatorManager();
  return { ok: true, name: 'opencloudsim', nativeIos: manager.supported, platform: manager.platform };
});
