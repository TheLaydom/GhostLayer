# GhostLayer App Check broker

Chrome extensions can't load reCAPTCHA, so they can't get Firebase App Check tokens the normal way. This small Cloudflare Worker (free plan) gives the extension short-lived App Check tokens. With it, no user or judge has to register a debug token. The worker signs a custom App Check token with the project's Admin service account, then exchanges it with Google.

The extension has a fixed ID (`haahmchilppklcbkmllgnmffkdiggpif`, from the `key` in `extension/public/manifest.json`), so every unpacked install gets the same origin.

## One-time setup (owner, about 10 minutes)

1. Firebase Console > Project settings > Service accounts > **Generate new private key**. This downloads a JSON file. Keep it out of Git and don't share it.
2. Create a free Cloudflare account, then run:
   ```bash
   cd workers/appcheck-broker
   npx wrangler login
   npx wrangler deploy
   ```
   The deploy prints the Worker URL (`https://ghostlayer-appcheck-broker.<your-subdomain>.workers.dev`).
3. Add the secrets. Each command asks for the value; paste it from the JSON file or Firebase Console:
   ```bash
   npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_EMAIL   # "client_email" from the JSON
   npx wrangler secret put FIREBASE_PRIVATE_KEY             # "private_key" from the JSON, as is
   npx wrangler secret put FIREBASE_PROJECT_NUMBER          # Project settings > General > Project number
   npx wrangler secret put FIREBASE_APP_ID                  # same as VITE_FIREBASE_APP_ID
   npx wrangler secret put ALLOWED_EXTENSION_ORIGINS        # chrome-extension://haahmchilppklcbkmllgnmffkdiggpif
   ```
4. In `extension/.env.local`, set `VITE_FIREBASE_APPCHECK_BROKER_URL=<Worker URL>`. The broker takes priority over debug mode. Rebuild with `npm run build` in `extension/` and reload the extension.
5. Optional: delete the downloaded JSON key file after step 3. The Worker keeps its own copy as a secret.

## Limits

- Anyone who copies the request from the extension can get tokens too. The `Origin` check stops other websites and extensions in a browser, not scripts. This is the usual trade-off for App Check in extensions.
- Cloudflare's free plan allows 100,000 requests a day. Each side-panel session asks for about one token an hour.
