// M2-02 security review m4 (ADR 003 addendum): the AI SDK resolves a string model id through
// `globalThis.AI_SDK_DEFAULT_PROVIDER`, and when that is unset, through the Vercel AI gateway — a network call that
// picks up `AI_GATEWAY_API_KEY` / OIDC credentials. Pixmates builds model instances only, so the worker installs a
// provider that refuses every string id (`install-guard.ts`, the first module `entry.ts` evaluates). No Electron.

// The id is not echoed into the error: it is not needed to debug this.
const refuse = (): never => {
  throw new Error('Pixmates: string model ids are refused; pass a provider model instance');
};

/** A `ProviderV4` whose every factory throws (the optional ones too, so no string id falls through to the gateway). */
export const NO_DEFAULT_PROVIDER = {
  specificationVersion: 'v4',
  languageModel: refuse,
  embeddingModel: refuse,
  imageModel: refuse,
  transcriptionModel: refuse,
  speechModel: refuse,
  rerankingModel: refuse,
} as const satisfies NonNullable<typeof globalThis.AI_SDK_DEFAULT_PROVIDER>;

/** Sets {@link NO_DEFAULT_PROVIDER} as the SDK's default provider on `scope` (`globalThis` in the worker). */
export function installNoDefaultProvider(scope: { AI_SDK_DEFAULT_PROVIDER?: unknown }): void {
  scope.AI_SDK_DEFAULT_PROVIDER = NO_DEFAULT_PROVIDER;
}
