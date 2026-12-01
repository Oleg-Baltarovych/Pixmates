// Side effect only, and the first import of the worker entry (`entry.ts`), so the string-id guard
// (`no-default-provider.ts`) is the first worker code that runs. The bundled `ai-worker.js` still evaluates the
// external provider packages' modules before it (ESM hoists external imports); that is harmless: the SDK reads
// `AI_SDK_DEFAULT_PROVIDER` per call when it resolves a model, never at module load.
import { installNoDefaultProvider } from './no-default-provider.ts';

installNoDefaultProvider(globalThis);
