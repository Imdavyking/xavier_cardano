/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CARDANO_NETWORK?: string;
  readonly VITE_INDEXER_URL?: string;
  readonly VITE_BLOCKFROST_PROJECT_ID?: string;
  readonly VITE_OPERATOR_VKH?: string;
  readonly VITE_MERCHANT_VKH?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
