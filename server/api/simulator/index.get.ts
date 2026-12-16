import { getSimulatorManager } from '../../utils/simulator-manager';

export default defineEventHandler(() => getSimulatorManager().snapshot());
