import { afterEach, expect, it, vi } from 'vitest';
import { InferenceMode, InferenceSource } from 'firebase/ai';
import { APP_CHECK_TIMEOUT_MS, CLOUD_TIMEOUT_MS, createExtensionServices } from '../src/services/firebase';
import { WARM_UP_TIMEOUT_MS, WARM_UP_WAIT_MS } from '../src/services/localAi';

const { getGenerativeModel, initializeDeviceModel, generateContent, getToken } = vi.hoisted(() => ({
  getGenerativeModel: vi.fn(),
  initializeDeviceModel: vi.fn(),
  generateContent: vi.fn(),
  getToken: vi.fn(),
}));

vi.mock('firebase/ai', async (load) => ({
  ...await load<typeof import('firebase/ai')>(),
  getAI: vi.fn(() => ({})),
  getGenerativeModel,
}));

vi.mock('firebase/app-check', async (load) => ({
  ...await load<typeof import('firebase/app-check')>(),
  initializeAppCheck: vi.fn(() => ({})),
  getToken,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('accepts the SDK on-device marker and rejects cloud or missing provenance', async () => {
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'test-api-key');
  vi.stubEnv('VITE_FIREBASE_APP_ID', 'test-app');
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', 'test-project');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_BROKER_URL', '');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_DEBUG_MODE', 'false');
  vi.stubEnv('VITE_FIREBASE_RECAPTCHA_ENTERPRISE_SITE_KEY', '');
  vi.stubGlobal('LanguageModel', { availability: async () => 'available', create: vi.fn() });
  getGenerativeModel.mockReturnValue({ initializeDeviceModel, generateContent });

  const { localScanner } = createExtensionServices();
  const response = {
    text: () => '{"entities":[{"text":"Alex Morgan","type":"PERSON"}]}',
  };
  generateContent.mockResolvedValueOnce({
    response: { ...response, inferenceSource: InferenceSource.ON_DEVICE },
  }).mockResolvedValueOnce({
    response: { ...response, inferenceSource: InferenceSource.IN_CLOUD },
  }).mockResolvedValueOnce({ response });

  const prompt = 'Write to Alex Morgan.';
  expect(await localScanner.scan(prompt)).toMatchObject({
    status: 'ready',
    engine: 'firebase-only-on-device',
    spans: [expect.objectContaining({ original: 'Alex Morgan' })],
  });
  await expect(localScanner.scan(prompt)).resolves.toMatchObject({ status: 'unavailable', spans: [] });
  await expect(localScanner.scan(prompt)).resolves.toMatchObject({ status: 'unavailable', spans: [] });
  expect(getGenerativeModel).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
    mode: InferenceMode.ONLY_ON_DEVICE,
    onDeviceParams: expect.objectContaining({
      createOptions: expect.objectContaining({
        initialPrompts: [{ role: 'system', content: [{ type: 'text', value: expect.any(String) }] }],
      }),
    }),
  }));
  // One model for the session keeps Nano loaded; a model per scan reloaded it each time.
  expect(getGenerativeModel).toHaveBeenCalledTimes(1);
  expect(initializeDeviceModel).toHaveBeenCalledTimes(1);
  expect(generateContent).toHaveBeenCalledTimes(3);
});

function configuredCloud() {
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'test-api-key');
  vi.stubEnv('VITE_FIREBASE_APP_ID', 'test-app');
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', 'test-project');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_BROKER_URL', 'https://example.test/app-check');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_DEBUG_MODE', 'false');
  return createExtensionServices().cloudClient;
}

it('stops a stalled App Check exchange before any Gemini send', async () => {
  vi.useFakeTimers();
  const client = configuredCloud();
  getToken.mockImplementation(() => new Promise(() => {}));
  const outcome = expect(client.generate('Reviewed [EMAIL_1]'))
    .rejects.toThrow('App Check did not respond');

  await vi.advanceTimersByTimeAsync(APP_CHECK_TIMEOUT_MS);
  await outcome;
  expect(generateContent).not.toHaveBeenCalled();
});

it('aborts a stalled cloud generation after App Check succeeds', async () => {
  vi.useFakeTimers();
  const client = configuredCloud();
  getToken.mockResolvedValue({ token: 'synthetic-test-token' });
  getGenerativeModel.mockReturnValue({ generateContent });
  generateContent.mockImplementation(() => new Promise(() => {}));
  const outcome = expect(client.generate('Reviewed [EMAIL_1]'))
    .rejects.toThrow('Cloud Gemini did not respond');

  await vi.advanceTimersByTimeAsync(CLOUD_TIMEOUT_MS);
  await outcome;
  expect(generateContent).toHaveBeenCalledWith(
    'Reviewed [EMAIL_1]', expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(generateContent.mock.calls[0][1].signal.aborted).toBe(true);
});

it('reports a debug App Check 403 without sending the prompt to Gemini', async () => {
  configuredCloud();
  vi.stubEnv('VITE_FIREBASE_APPCHECK_BROKER_URL', '');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_DEBUG_MODE', 'true');
  vi.stubGlobal('self', {});
  getToken.mockRejectedValue(Object.assign(new Error('HTTP status: 403'), {
    code: 'appCheck/fetch-status-error',
  }));
  const { cloudClient } = createExtensionServices();
  await expect(cloudClient.generate('Reviewed [EMAIL_1]')).rejects.toThrow(
    'Firebase App Check rejected this browser (403)',
  );
  expect(generateContent).not.toHaveBeenCalled();
});

it('warms Nano up once when it is already downloaded, and never when it is only downloadable', async () => {
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'test-api-key');
  vi.stubEnv('VITE_FIREBASE_APP_ID', 'test-app');
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', 'test-project');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_BROKER_URL', '');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_DEBUG_MODE', 'false');
  getGenerativeModel.mockReturnValue({ initializeDeviceModel, generateContent });
  generateContent.mockResolvedValue({
    response: { text: () => '{"entities":[]}', inferenceSource: InferenceSource.ON_DEVICE },
  });

  vi.stubGlobal('LanguageModel', { availability: async () => 'downloadable', create: vi.fn() });
  await createExtensionServices().localScanner.warmUp();
  expect(generateContent).not.toHaveBeenCalled();

  vi.stubGlobal('LanguageModel', { availability: async () => 'available', create: vi.fn() });
  const { localScanner } = createExtensionServices();
  await localScanner.warmUp();
  await localScanner.scan('Write to Alex Morgan.');
  expect(getGenerativeModel).toHaveBeenCalledTimes(1);
  expect(initializeDeviceModel).toHaveBeenCalledTimes(1);
  expect(generateContent).toHaveBeenCalledTimes(2);
});

it('does not make a scan wait for a stuck warm-up', async () => {
  vi.useFakeTimers();
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'test-api-key');
  vi.stubEnv('VITE_FIREBASE_APP_ID', 'test-app');
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', 'test-project');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_BROKER_URL', '');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_DEBUG_MODE', 'false');
  vi.stubGlobal('LanguageModel', { availability: async () => 'available', create: vi.fn() });
  getGenerativeModel.mockReturnValue({ initializeDeviceModel, generateContent });
  generateContent
    .mockImplementationOnce(() => new Promise(() => {})) // warm-up hangs
    .mockResolvedValue({
      response: { text: () => '{"entities":[]}', inferenceSource: InferenceSource.ON_DEVICE },
    });

  const { localScanner } = createExtensionServices();
  const warm = localScanner.warmUp();
  const early = localScanner.scan('Write to Alex Morgan.');
  await vi.advanceTimersByTimeAsync(WARM_UP_WAIT_MS);
  await expect(early).resolves.toMatchObject({ engine: 'local-heuristic', nanoFallback: true });

  await vi.advanceTimersByTimeAsync(WARM_UP_TIMEOUT_MS);
  await expect(warm).resolves.toMatchObject({ status: 'failed' });
});

it('skips Nano for the rest of the panel session once the warm-up gives up', async () => {
  vi.useFakeTimers();
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'test-api-key');
  vi.stubEnv('VITE_FIREBASE_APP_ID', 'test-app');
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', 'test-project');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_BROKER_URL', '');
  vi.stubEnv('VITE_FIREBASE_APPCHECK_DEBUG_MODE', 'false');
  vi.stubGlobal('LanguageModel', { availability: async () => 'available', create: vi.fn() });
  getGenerativeModel.mockReturnValue({ initializeDeviceModel, generateContent });
  generateContent.mockReset();
  generateContent.mockImplementation(() => new Promise(() => {}));

  const { localScanner } = createExtensionServices();
  const warm = localScanner.warmUp();
  await vi.advanceTimersByTimeAsync(WARM_UP_TIMEOUT_MS);
  await expect(warm).resolves.toMatchObject({ status: 'failed' });
  const calls = generateContent.mock.calls.length;
  await expect(localScanner.scan('Write to Alex Morgan.')).resolves.toMatchObject({
    engine: 'local-heuristic',
    nanoFallback: true,
    reason: expect.stringContaining('did not load'),
  });
  expect(generateContent.mock.calls.length).toBe(calls);
});
