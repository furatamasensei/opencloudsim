import { getSimulatorManager } from '../../utils/simulator-manager';

export default defineEventHandler((event) => {
  const manager = getSimulatorManager();
  void manager.start();
  setResponseStatus(event, 202);
  return { ok: true, state: manager.state };
});
