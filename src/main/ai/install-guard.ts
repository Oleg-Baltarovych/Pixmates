// Side effect only, and the first import of the worker entry (`entry.ts`), so the string-id guard
// (`no-default-provider.ts`) is the first worker code that runs. The bundled `ai-worker.js` still evaluates the
// external provider packages' modules before it (ESM hoists external imports); that is harmless: the SDK reads
// `AI_SDK_DEFAULT_PROVIDER` per call when it resolves a model, never at module load. The SDK's warning logger is
// turned off here too (`quiet-sdk.ts`; `AI_SDK_LOG_WARNINGS` is also read per call).
import { installNoDefaultProvider } from './no-default-provider.ts';
import { silenceSdkWarnings } from './quiet-sdk.ts';

installNoDefaultProvider(globalThis);
silenceSdkWarnings(globalThis);
