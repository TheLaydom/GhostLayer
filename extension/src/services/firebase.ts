import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  CustomProvider,
  getToken,
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
  type AppCheck,
} from 'firebase/app-check';
import {
  getAI,
  getGenerativeModel,
  GoogleAIBackend,
  InferenceMode,
  InferenceSource,
  type AI,
  type GenerativeModel,
} from 'firebase/ai';
import {
  ChromeLanguageModelRunner,
  ENTITY_JSON_SCHEMA,
  LocalContextualScanner,
  type LocalAiAvailability,
  type OnDeviceRunner,
} from './localAi';

export interface CloudResult {
  rawText: string;
  model: string;
  latencyMs: number;
  appCheckLatencyMs: number;
  generationLatencyMs: number;
}

export interface CloudClient {
  readonly isFirebaseConfigured: boolean;
  readonly modelName: string;
  generate(sanitizedPrompt: string): Promise<CloudResult>;
}

export interface GatewayTelemetry {
  firebaseConfigured: boolean;
  cloudModel: string;
  appCheckMode:
    | 'custom-broker'
    | 'debug-runtime'
    | 'recaptcha-enterprise'
    | 'unconfigured';
  note?: string;
}

const CLOUD_SYSTEM_INSTRUCTION = `You are a helpful AI assistant behind GhostLayer, a local privacy firewall.
Sensitive items in the user's prompt have been replaced with placeholders like [PERSON_1], [EMAIL_1], [API_KEY_1].
Rules:
1. Keep placeholders verbatim in your response wherever those entities belong.
2. Never ask the user to send raw secrets, passwords, or API keys.`;

interface EnvFirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  cloudModel: string;
  appCheckBrokerUrl?: string;
  appCheckDebugMode: boolean;
  recaptchaEnterpriseSiteKey?: string;
}

function loadFirebaseEnv(): EnvFirebaseConfig | null {
  const apiKey = import.meta.env.VITE_FIREBASE_API_KEY?.trim() ?? '';
  const projectId = import.meta.env.VITE_FIREBASE_PROJECT_ID?.trim() ?? '';
  const appId = import.meta.env.VITE_FIREBASE_APP_ID?.trim() ?? '';
  if (!apiKey || !projectId || !appId) return null;

  return {
    apiKey,
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN?.trim() ?? '',
    projectId,
    storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET?.trim() ?? '',
    messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim() ?? '',
    appId,
    cloudModel: import.meta.env.VITE_FIREBASE_CLOUD_MODEL?.trim() || 'gemini-3.5-flash-lite',
    appCheckBrokerUrl:
      import.meta.env.VITE_FIREBASE_APPCHECK_BROKER_URL?.trim() || undefined,
    appCheckDebugMode: import.meta.env.VITE_FIREBASE_APPCHECK_DEBUG_MODE === 'true',
    recaptchaEnterpriseSiteKey:
      import.meta.env.VITE_FIREBASE_RECAPTCHA_ENTERPRISE_SITE_KEY?.trim() || undefined,
  };
}

/**
 * Firebase AI Logic on-device runner using InferenceMode.ONLY_ON_DEVICE.
 * NEVER uses PREFER_ON_DEVICE, so raw prompts cannot fall back to cloud.
 *
 * One GenerativeModel is kept for the whole side-panel session. The SDK's Chrome
 * adapter holds the previous Nano session until the next one exists, which keeps
 * the model loaded in memory. A new model per scan reloaded Nano every time and
 * left the old sessions undestroyed, which made scans take 40+ seconds.
 */
class FirebaseOnlyOnDeviceRunner implements OnDeviceRunner {
  readonly engine = 'firebase-only-on-device' as const;
  private readonly probe = new ChromeLanguageModelRunner();
  private model: GenerativeModel | null = null;
  private modelSystemPrompt = '';
  private deviceReady = false;
  // The SDK keeps this object by reference and reads it on every prompt,
  // so each scan can attach its own abort signal.
  private promptOptions: { responseConstraint: object; signal?: AbortSignal } = {
    responseConstraint: ENTITY_JSON_SCHEMA,
  };
  private warm = false;
  // Prompts run one at a time: a new SDK session destroys the previous one.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly ai: AI) {}

  checkAvailability(): Promise<{ status: LocalAiAvailability; reason?: string }> {
    return this.probe.checkAvailability();
  }

  private getModel(systemPrompt: string): GenerativeModel {
    if (!this.model || this.modelSystemPrompt !== systemPrompt) {
      this.modelSystemPrompt = systemPrompt;
      this.deviceReady = false;
      this.warm = false;
      this.promptOptions = { responseConstraint: ENTITY_JSON_SCHEMA };
      this.model = getGenerativeModel(this.ai, {
        mode: InferenceMode.ONLY_ON_DEVICE,
        onDeviceParams: {
          createOptions: {
            initialPrompts: [{ role: 'system', content: [{ type: 'text', value: systemPrompt }] }],
            expectedInputs: [{ type: 'text', languages: ['en'] }],
            expectedOutputs: [{ type: 'text', languages: ['en'] }],
          },
          promptOptions: this.promptOptions,
        },
      });
    }
    return this.model;
  }

  isWarm(): boolean {
    return this.warm;
  }

  reset(): void {
    // A stuck prompt keeps its own (old) model; new prompts get a fresh one
    // and no longer wait behind it.
    this.model = null;
    this.deviceReady = false;
    this.warm = false;
    this.queue = Promise.resolve();
  }

  async warmUp(systemPrompt: string): Promise<void> {
    await this.prompt(systemPrompt, 'Text:\n"""\nHello.\n"""');
  }

  prompt(
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
    onPhase?: (phase: string) => void,
  ): Promise<string> {
    const run = this.queue.catch(() => undefined).then(() =>
      this.promptNow(systemPrompt, userPrompt, signal, onPhase));
    this.queue = run;
    return run;
  }

  private async promptNow(
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
    onPhase?: (phase: string) => void,
  ): Promise<string> {
    signal?.throwIfAborted();
    const model = this.getModel(systemPrompt);
    const options = this.promptOptions; // this model's options, even after a reset
    if (!this.deviceReady) {
      onPhase?.('preparing Gemini Nano');
      await model.initializeDeviceModel();
      if (this.model === model) this.deviceReady = true;
    }
    signal?.throwIfAborted();
    onPhase?.('waiting for a Gemini Nano response');
    options.signal = signal;
    try {
      const res = await model.generateContent(userPrompt);
      const source = res.response.inferenceSource;
      if (source !== InferenceSource.ON_DEVICE) {
        throw new Error(`Unexpected inference source for local scan: ${source}`);
      }
      if (this.model === model) this.warm = true;
      return res.response.text();
    } finally {
      options.signal = undefined;
    }
  }
}

export const APP_CHECK_TIMEOUT_MS = 15_000;
export const CLOUD_TIMEOUT_MS = 30_000;

async function withDeadline<T>(
  milliseconds: number,
  message: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message));
      controller.abort();
    }, milliseconds);
  });
  try {
    return await Promise.race([deadline, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}

class FirebaseCloudClient implements CloudClient {
  readonly isFirebaseConfigured: boolean;
  readonly modelName: string;

  constructor(
    private readonly ai: AI | null,
    private readonly appCheck: AppCheck | null,
    modelName: string,
    private readonly appCheckMode: GatewayTelemetry['appCheckMode'] = 'unconfigured',
  ) {
    // Enforce App Check: never enable live cloud calls unless BOTH ai and appCheck are active.
    this.isFirebaseConfigured = ai !== null && appCheck !== null;
    this.modelName = modelName;
  }

  async generate(sanitizedPrompt: string): Promise<CloudResult> {
    if (!this.ai || !this.appCheck) {
      throw new Error(
        'Cloud Gemini requires Firebase AI Logic + App Check to be configured in extension/.env.local.',
      );
    }

    const started = performance.now();

    // Explicitly acquire and verify an App Check token before live cloud inference.
    const appCheck = this.appCheck;
    const appCheckToken = await withDeadline(
      APP_CHECK_TIMEOUT_MS,
      'Firebase App Check did not respond within 15 seconds. Check the browser connection and try again.',
      async () => {
        try {
          return await getToken(appCheck, false);
        } catch (error) {
          if (this.appCheckMode === 'debug-runtime' && error instanceof Error &&
              'code' in error && error.code === 'appCheck/fetch-status-error' &&
              /\b403\b/.test(error.message)) {
            throw new Error('Firebase App Check rejected this browser (403). Verify this browser profile’s debug token is registered under the same Firebase Web app. If it matches, check the API key restrictions and the exchange response.');
          }
          throw error;
        }
      },
    );
    if (!appCheckToken?.token) {
      throw new Error('App Check failed to issue a valid attestation token.');
    }

    // Firebase JS SDK 13 hybrid mode requires cloud config inside `inCloudParams`
    // (top-level `model` and `systemInstruction` are ignored when `mode` is set).
    const model = getGenerativeModel(this.ai, {
      mode: InferenceMode.ONLY_IN_CLOUD,
      inCloudParams: {
        model: this.modelName,
        systemInstruction: CLOUD_SYSTEM_INSTRUCTION,
      },
    });
    const inferenceStarted = performance.now();
    const result = await withDeadline(
      CLOUD_TIMEOUT_MS,
      'Cloud Gemini did not respond within 30 seconds. The model may be busy; try sending the reviewed prompt again.',
      (signal) => model.generateContent(sanitizedPrompt, { signal }),
    );
    return {
      rawText: result.response.text(),
      model: this.modelName,
      latencyMs: Math.round(performance.now() - started),
      appCheckLatencyMs: Math.round(inferenceStarted - started),
      generationLatencyMs: Math.round(performance.now() - inferenceStarted),
    };
  }
}

export interface ExtensionServices {
  localScanner: LocalContextualScanner;
  cloudClient: CloudClient;
  telemetry: GatewayTelemetry;
}

export function createExtensionServices(): ExtensionServices {
  const env = loadFirebaseEnv();
  const isExtension =
    typeof location !== 'undefined' && location.protocol === 'chrome-extension:';

  if (!env) {
    return {
      localScanner: new LocalContextualScanner(new ChromeLanguageModelRunner(), {
        enableBrowserHeuristicFallback: true,
      }),
      cloudClient: new FirebaseCloudClient(null, null, 'unconfigured'),
      telemetry: {
        firebaseConfigured: false,
        cloudModel: 'unconfigured',
        appCheckMode: 'unconfigured',
        note: 'Add your Firebase Web App config and App Check mode to extension/.env.local to enable built-in Cloud Gemini chat.',
      },
    };
  }

  const app: FirebaseApp = initializeApp({
    apiKey: env.apiKey,
    authDomain: env.authDomain,
    projectId: env.projectId,
    storageBucket: env.storageBucket,
    messagingSenderId: env.messagingSenderId,
    appId: env.appId,
  });

  let appCheck: AppCheck | null = null;
  let appCheckMode: GatewayTelemetry['appCheckMode'] = 'unconfigured';

  if (env.appCheckBrokerUrl) {
    // Production MV3 CustomProvider: mints short-lived App Check tokens automatically for every user
    const brokerUrl = env.appCheckBrokerUrl;
    appCheck = initializeAppCheck(app, {
      provider: new CustomProvider({
        getToken: async () => {
          const resp = await fetch(brokerUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ appId: env.appId }),
          });
          if (!resp.ok) {
            throw new Error(`App Check broker returned HTTP ${resp.status}.`);
          }
          const data = (await resp.json()) as {
            token?: string;
            expireTimeMillis?: number;
          };
          if (!data.token || typeof data.expireTimeMillis !== 'number') {
            throw new Error('App Check broker returned an invalid token payload.');
          }
          return {
            token: data.token,
            expireTimeMillis: data.expireTimeMillis,
          };
        },
      }),
      isTokenAutoRefreshEnabled: true,
    });
    appCheckMode = 'custom-broker';
  } else if (env.appCheckDebugMode) {
    (self as unknown as Record<string, unknown>).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    appCheck = initializeAppCheck(app, {
      provider: new CustomProvider({
        getToken: async () => {
          throw new Error(
            'App Check runtime debug token should handle token exchange in local development.',
          );
        },
      }),
      isTokenAutoRefreshEnabled: true,
    });
    appCheckMode = 'debug-runtime';
  } else if (!isExtension && env.recaptchaEnterpriseSiteKey) {
    appCheck = initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(env.recaptchaEnterpriseSiteKey),
      isTokenAutoRefreshEnabled: true,
    });
    appCheckMode = 'recaptcha-enterprise';
  }

  const ai = getAI(app, { backend: new GoogleAIBackend() });
  const liveAi = appCheck ? ai : null;

  return {
    // Always route Chrome Gemini Nano through Firebase AI Logic (InferenceMode.ONLY_ON_DEVICE)
    // to satisfy #BuildHybridAI 2026 Chrome track requirements.
    localScanner: new LocalContextualScanner(new FirebaseOnlyOnDeviceRunner(ai), {
      enableBrowserHeuristicFallback: true,
    }),
    cloudClient: new FirebaseCloudClient(liveAi, appCheck, env.cloudModel, appCheckMode),
    telemetry: {
      firebaseConfigured: liveAi !== null,
      cloudModel: liveAi ? env.cloudModel : 'unconfigured',
      appCheckMode,
      note:
        liveAi === null
          ? 'Live cloud calls are disabled until App Check is configured (set VITE_FIREBASE_APPCHECK_BROKER_URL for production MV3 or VITE_FIREBASE_APPCHECK_DEBUG_MODE=true for local dev).'
          : undefined,
    },
  };
}
