import type { NativeLibretroAchievementsConfig } from '../core/types';

const ACTIONS = new Set([
  'login2',
  'gameid',
  'patch',
  'achievementsets',
  'startsession',
  'awardachievement',
  'ping',
]);
const MAX_RESPONSE = 16 * 1024 * 1024;

export function createNativeLibretroAchievements(
  config: NativeLibretroAchievementsConfig,
  pageUrl: string,
  fetcher: typeof fetch = fetch,
) {
  const page = new URL(pageUrl);
  const endpoint = new URL(config.endpoint, page);
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.origin !== page.origin ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    endpoint.search ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(config.username) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(config.connectToken)
  ) {
    throw new Error(
      'Invalid native RetroAchievements proxy or Connect account',
    );
  }

  const lifetime = new AbortController();
  return {
    configLines: [
      'cheevos_enable = "true"',
      'cheevos_hardcore_mode_enable = "false"',
      'cheevos_badges_enable = "false"',
      'config_save_on_exit = "false"',
      'cheevos_custom_host = "https://retroachievements.org"',
      `cheevos_username = "${config.username}"`,
      `cheevos_token = "${config.connectToken}"`,
    ],
    close: () => lifetime.abort(),
    async request(url: string, body: string | null) {
      const source = new URL(url);
      if (
        source.origin !== 'https://retroachievements.org' ||
        source.pathname !== '/dorequest.php' ||
        source.username ||
        source.password ||
        source.hash
      ) {
        throw new Error('Unexpected RetroAchievements API destination');
      }
      const fields = new URLSearchParams(body ?? source.search);
      const [action] = fields.getAll('r');
      if (fields.getAll('r').length !== 1 || !action || !ACTIONS.has(action)) {
        throw new Error('Unsupported RetroAchievements operation');
      }
      // Do not forward a different account or a competitive request in casual mode.
      if (
        fields.getAll('u').some((user) => user !== config.username) ||
        fields.getAll('t').some((token) => token !== config.connectToken) ||
        fields.getAll('h').some((mode) => mode !== '0')
      ) {
        throw new Error('Unexpected RetroAchievements session');
      }
      const request = new AbortController();
      const abort = () => request.abort();
      if (lifetime.signal.aborted) abort();
      lifetime.signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, 15000);
      try {
        const response = await fetcher(endpoint, {
          method: 'POST',
          body: fields,
          credentials: 'same-origin',
          redirect: 'error',
          cache: 'no-store',
          signal: request.signal,
        });
        if (Number(response.headers.get('content-length')) > MAX_RESPONSE) {
          await response.body?.cancel();
          throw new Error('RetroAchievements response exceeds limit');
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        const reader = response.body?.getReader();
        try {
          while (reader) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_RESPONSE) {
              await reader.cancel();
              throw new Error('RetroAchievements response exceeds limit');
            }
            chunks.push(value);
          }
        } finally {
          reader?.releaseLock();
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return { status: response.status, body: bytes };
      } finally {
        clearTimeout(timer);
        lifetime.signal.removeEventListener('abort', abort);
      }
    },
  };
}
