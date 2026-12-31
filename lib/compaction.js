import { runtimeHome } from './edition.js';
import { hostImport } from './hippocampus/compaction-preset.js';
import { scopedEngine } from './hippocampus/compaction-engine.js';

runtimeHome();
const { BasicCompactionEngine } = await hostImport('@deepseek-ai/dsh-compaction-basic');
export default scopedEngine(BasicCompactionEngine);
