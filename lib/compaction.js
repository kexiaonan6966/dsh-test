import { labHome } from './lab-home.js';
import { hostImport } from './hippocampus/compaction-preset.js';
import { scopedEngine } from './hippocampus/compaction-engine.js';

labHome();
const { BasicCompactionEngine } = await hostImport('@deepseek-ai/dsh-compaction-basic');
export default scopedEngine(BasicCompactionEngine);
