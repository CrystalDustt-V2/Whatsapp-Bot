import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { pathToFileURL } from 'url';
import type { AxiosRequestConfig } from 'axios';
import logger from './logger';

const WRAPPED_ADAPTER_SYMBOL = Symbol.for('whatsapp-hybrid-bot.baileys-proxy-adapter');
const DEFAULT_PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
] as const;

type AdapterFn = (config: any) => Promise<any>;

export interface AxiosLikeInstance {
  defaults: Record<string, any> & {
    proxy?: any;
    adapter?: any;
  };
  getAdapter?: (adapters: any) => AdapterFn;
  AxiosHeaders?: {
    from?: (headers: any) => any;
  };
}

let proxyDisableLatched = false;
let initPromise: Promise<void> | null = null;
const registeredInstances = new Set<AxiosLikeInstance>();
const patchedInstances = new WeakSet<AxiosLikeInstance>();
const instanceEnvResolvers = new WeakMap<AxiosLikeInstance, () => NodeJS.ProcessEnv>();

function parseBooleanEnvFlag(value: string | undefined): boolean | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

function extractProxyHostname(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  try {
    const withScheme = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
    return new URL(withScheme).hostname.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export function getConfiguredProxyUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const values: string[] = [];
  for (const key of DEFAULT_PROXY_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (raw) {
      values.push(raw);
    }
  }
  return values;
}

/**
 * Determines when axios's built-in env proxy rewriting (`setProxy`) should be disabled so
 * Node/sandbox transparent egress proxies (such as Node 24 NODE_USE_ENV_PROXY=1 or Hatch's
 * egress proxy guard) do not fail with Host/authority mismatch errors.
 */
export function shouldDisableAxiosProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = parseBooleanEnvFlag(env.BAILEYS_DISABLE_AXIOS_PROXY);
  if (explicit !== undefined) {
    return explicit;
  }

  const nodeUseEnvProxy = parseBooleanEnvFlag(env.NODE_USE_ENV_PROXY);
  if (nodeUseEnvProxy === true) {
    return true;
  }

  const proxyUrls = getConfiguredProxyUrls(env);
  for (const proxyUrl of proxyUrls) {
    const host = extractProxyHostname(proxyUrl);
    if (host === 'hatch-egress-proxy' || host.endsWith('.egress-proxy') || host.includes('egress-proxy')) {
      return true;
    }
  }

  return false;
}

/**
 * Matches Node/sandbox HTTP transport errors thrown when axios's `setProxy()` rewrites
 * `options.hostname` to an egress proxy while setting `options.headers.host` to the target host.
 */
export function isProxyHostAuthorityMismatchError(error: unknown): boolean {
  const candidates: string[] = [];
  let current: any = error;
  let depth = 0;

  while (current && depth < 4) {
    if (typeof current === 'string') {
      candidates.push(current);
      break;
    }
    if (typeof current?.message === 'string') {
      candidates.push(current.message);
    }
    current = current?.cause;
    depth += 1;
  }

  return candidates.some((msg) => {
    const lower = msg.toLowerCase();
    return (
      lower.includes('must match the request authority') ||
      (lower.includes('host in options.headers') && lower.includes('authority'))
    );
  });
}

function stripProxyHeaders(headers: any, axiosInstance?: AxiosLikeInstance): any {
  if (!headers) return headers;

  if (typeof headers.toJSON === 'function') {
    const plain = { ...headers.toJSON() };
    for (const key of Object.keys(plain)) {
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'proxy-authorization') {
        delete plain[key];
      }
    }
    const HeadersCtor =
      axiosInstance?.AxiosHeaders ||
      (typeof headers.constructor === 'function' && headers.constructor !== Object
        ? headers.constructor
        : undefined);
    if (HeadersCtor) {
      if (typeof HeadersCtor.from === 'function') {
        return HeadersCtor.from(plain);
      }
      return new HeadersCtor(plain);
    }
    return plain;
  }

  if (typeof headers === 'object') {
    const copy: Record<string, any> = { ...headers };
    for (const key of Object.keys(copy)) {
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'proxy-authorization') {
        delete copy[key];
      }
    }
    return copy;
  }

  return headers;
}

function prepareRetryConfigWithoutProxy(requestConfig: any, axiosInstance?: AxiosLikeInstance): any {
  const retryConfig: any = {
    ...requestConfig,
    proxy: false,
    __baileysProxyRetried: true,
    headers: stripProxyHeaders(requestConfig.headers, axiosInstance),
  };

  // Reopen file ReadStreams cleanly so media uploads retry from byte 0 without stream EOF issues.
  const body = requestConfig?.data;
  if (
    body &&
    typeof body === 'object' &&
    typeof body.pipe === 'function' &&
    (typeof body.path === 'string' || Buffer.isBuffer(body.path))
  ) {
    const filePath = body.path;
    if (typeof body.destroy === 'function' && !body.destroyed) {
      try {
        body.destroy();
      } catch {
        // Ignore cleanup errors on stream retry
      }
    }
    retryConfig.data = fs.createReadStream(filePath);
  }

  return retryConfig;
}

function disableProxyOnRegisteredInstances(): void {
  for (const instance of registeredInstances) {
    if (instance?.defaults) {
      instance.defaults.proxy = false;
    }
  }
}

function resolveAxiosGetAdapter(axiosInstance: AxiosLikeInstance): ((adapters: any) => AdapterFn) | undefined {
  if (typeof axiosInstance.getAdapter === 'function') {
    return axiosInstance.getAdapter.bind(axiosInstance);
  }
  try {
    // axios.create() child instances omit `.getAdapter`; reuse root singleton's resolver.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cjsAxios = require('axios');
    const rootResolver = cjsAxios?.default?.getAdapter ?? cjsAxios?.getAdapter;
    if (typeof rootResolver === 'function') {
      return rootResolver;
    }
  } catch {
    // Ignore when CommonJS axios is unavailable
  }
  return undefined;
}

export function configureAxiosInstanceForProxy(
  axiosInstance: AxiosLikeInstance | null | undefined,
  getEnv: () => NodeJS.ProcessEnv = () => process.env
): boolean {
  if (
    !axiosInstance ||
    (typeof axiosInstance !== 'object' && typeof axiosInstance !== 'function') ||
    !axiosInstance.defaults
  ) {
    return false;
  }

  registeredInstances.add(axiosInstance);
  instanceEnvResolvers.set(axiosInstance, getEnv);

  if (proxyDisableLatched || shouldDisableAxiosProxy(getEnv())) {
    axiosInstance.defaults.proxy = false;
  }

  if (patchedInstances.has(axiosInstance)) {
    return true;
  }

  const currentAdapter = axiosInstance.defaults.adapter;
  if (typeof currentAdapter === 'function' && (currentAdapter as any)[WRAPPED_ADAPTER_SYMBOL]) {
    patchedInstances.add(axiosInstance);
    return true;
  }

  const getAdapterFn = resolveAxiosGetAdapter(axiosInstance);
  if (!getAdapterFn) {
    patchedInstances.add(axiosInstance);
    return false;
  }

  let baseAdapter: AdapterFn;
  try {
    baseAdapter = getAdapterFn(currentAdapter);
  } catch {
    return false;
  }

  if (typeof baseAdapter !== 'function') {
    return false;
  }

  const wrappedAdapter: AdapterFn & { [WRAPPED_ADAPTER_SYMBOL]?: boolean } = async function baileysProxyAdapter(
    requestConfig: any
  ) {
    const configObj = requestConfig && typeof requestConfig === 'object' ? requestConfig : {};
    const activeEnv = (instanceEnvResolvers.get(axiosInstance) ?? getEnv)();
    if ((proxyDisableLatched || shouldDisableAxiosProxy(activeEnv)) && configObj.proxy !== false) {
      configObj.proxy = false;
    }

    try {
      return await baseAdapter(configObj);
    } catch (err) {
      if (
        configObj.proxy !== false &&
        !configObj.__baileysProxyRetried &&
        isProxyHostAuthorityMismatchError(err)
      ) {
        proxyDisableLatched = true;
        disableProxyOnRegisteredInstances();
        const retryConfig = prepareRetryConfigWithoutProxy(configObj, axiosInstance);
        return await baseAdapter(retryConfig);
      }
      throw err;
    }
  };

  wrappedAdapter[WRAPPED_ADAPTER_SYMBOL] = true;
  axiosInstance.defaults.adapter = wrappedAdapter;
  patchedInstances.add(axiosInstance);
  return true;
}

function resolveBaileysAxiosEsmSpecifier(): string {
  try {
    const baileysPkgPath = require.resolve('@whiskeysockets/baileys/package.json');
    const baileysRequire = createRequire(baileysPkgPath);
    const axiosPkgPath = baileysRequire.resolve('axios/package.json');
    const axiosEsmPath = path.join(path.dirname(axiosPkgPath), 'index.js');
    if (fs.existsSync(axiosEsmPath)) {
      return pathToFileURL(axiosEsmPath).href;
    }
  } catch {
    // Fall back to bare package specifier
  }
  return 'axios';
}

// Preserve native ESM import() past TypeScript's CommonJS transpilation so we patch the
// exact ESM axios singleton imported by @whiskeysockets/baileys.
const nativeDynamicImport = new Function('specifier', 'return import(specifier);') as (
  specifier: string
) => Promise<any>;

export async function ensureBaileysProxyEnvironment(
  env: NodeJS.ProcessEnv = process.env
): Promise<{ proxyDisabled: boolean; patchedCjs: boolean; patchedEsm: boolean }> {
  let patchedCjs = false;
  let patchedEsm = false;

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cjsAxios = require('axios');
    patchedCjs = configureAxiosInstanceForProxy(cjsAxios?.default ?? cjsAxios, () => env);
  } catch (err) {
    logger.debug({ err }, 'Could not inspect CommonJS axios instance');
  }

  try {
    const esmSpecifier = resolveBaileysAxiosEsmSpecifier();
    const esmMod = await nativeDynamicImport(esmSpecifier);
    patchedEsm = configureAxiosInstanceForProxy(esmMod?.default ?? esmMod, () => env);
  } catch (err) {
    logger.debug({ err }, 'Could not inspect ESM axios instance for Baileys');
  }

  return {
    proxyDisabled: proxyDisableLatched || shouldDisableAxiosProxy(env),
    patchedCjs,
    patchedEsm,
  };
}

export function ensureBaileysProxyEnvironmentOnce(): Promise<void> {
  if (!initPromise) {
    initPromise = ensureBaileysProxyEnvironment()
      .then((result) => {
        if (result.proxyDisabled) {
          logger.info(
            { patchedCjs: result.patchedCjs, patchedEsm: result.patchedEsm },
            'Configured Baileys HTTP transport to delegate proxying to the runtime environment'
          );
        }
      })
      .catch((err) => {
        initPromise = null;
        logger.debug({ err }, 'Failed to configure Baileys proxy environment');
      });
  }
  return initPromise;
}

export function getBaileysSocketAxiosOptions(
  env: NodeJS.ProcessEnv = process.env
): AxiosRequestConfig {
  if (proxyDisableLatched || shouldDisableAxiosProxy(env)) {
    return { proxy: false };
  }
  return {};
}

export function _resetBaileysProxyStateForTests(): void {
  proxyDisableLatched = false;
  initPromise = null;
}
