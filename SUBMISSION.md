# #BuildHybridAI 2026 submission checklist

Deadline: **Nov 30, 2026, 2:00 PM Pacific** (Dec 1, 00:00 Bucharest). Commits pushed after the deadline are not judged. [Official rules](https://firebasehybridaihackathon.devpost.com/rules)

## Upload package

- `release/ghostlayer-extension-v0.1.0.zip` (not in Git). It is the built `extension/dist` folder, with `manifest.json` at the top level of the zip.
- Rebuild it: `cd extension`, `npm ci`, `npm test`, `npm run build`, then zip the contents of `extension/dist`.
- The build reads `extension/.env.local`, so the zip contains the Firebase Web config (API key, project ID, app ID). Firebase treats these as public identifiers, not secrets, but the rules forbid production API keys in the repo, form or test instructions. Do not paste them anywhere. In Google Cloud Console, restrict that API key to the Firebase AI Logic and App Check APIs.

## Owner to-do (only you can do these)

1. **Live check in Chrome** (about 5 min): `chrome://extensions` > Developer mode > Load unpacked > `extension/dist` (or unzip the release zip). Open the side panel, scan a synthetic prompt, confirm the `Nano ready` pill, click **Send to Gemini** and get a reply. Firebase must accept this browser's debug token.
2. **Push** `main` to GitHub before the deadline. Check that the repo is public and that the About box shows the MIT license.
3. **Video**: 3 minutes or less, English, public on YouTube. Show Nano on-device scan, wire preview, cloud reply, restore, and the fail-safe block. `DEMO_SCRIPT.md` matches the current button names. Avoid showing other companies' logos (the rules forbid third-party logos and trademarks in the submission).
4. **Devpost form** fields:
   - Platform: **Web (Chrome)**.
   - Repo URL: `https://github.com/TheLaydom/GhostLayer`.
   - Video URL: the YouTube link.
   - Description in English: how Firebase AI Logic is used (Nano via `ONLY_ON_DEVICE` for private detection, cloud Gemini via `ONLY_IN_CLOUD` with App Check for the sanitized prompt only), features, and value (stops secrets and personal data from reaching cloud AI).
   - Built during the submission period: the whole project was created from Nov 24, 2026 onward (first commit Nov 24). Built with AI coding assistants (Codex, Gemini/Antigravity, Claude Code), which the rules allow. No other pre-existing code.
   - Testing instructions (draft below).
5. **Eligibility**: confirm age and residence rules yourself.
6. **Optional, Chrome Web Store**: needs a developer account (one-time USD 5 fee, so skip it under the no-spending rule unless you already have one). Fields it asks for: short description (use the manifest one), detailed description, category (Productivity or Developer Tools), 128x128 icon (`extension/public/icons/icon128.png`), at least one 1280x800 or 640x400 screenshot, a privacy policy URL, and the privacy tab answers below.

## Draft testing instructions (paste into Devpost)

> Requires desktop Chrome 138+ with Gemini Nano available (`chrome://on-device-internals`). Download the release zip or build from source (`cd extension && npm ci && npm run build`), then load `extension/dist` unpacked at `chrome://extensions`. Click the GhostLayer toolbar icon to open the side panel, paste a synthetic prompt (for example: "Email Alex Morgan at alex@example.com, my api key is fw4b6j9356b93j45645"), and click Inspect & Sanitize. On-device detection and the wire preview work for everyone. Cloud replies need App Check: the build uses an App Check debug provider, so a judge's browser gets its own debug token that is not registered, and Send to Gemini shows a 403 message. The video shows the full cloud round trip.

## Privacy answers (Chrome Web Store tab, also useful for Devpost)

- Single purpose: find and replace sensitive data in AI prompts on the device before anything is sent to an AI service.
- `sidePanel`: the main UI. `storage`: saves policy and appearance settings locally; selected text is passed to the side panel through session storage and removed after reading. `contextMenus`: the "Inspect & Sanitize with GhostLayer" right-click item.
- Host access (content script on ChatGPT, Claude, Gemini, AI Studio, Perplexity, Poe, Grok): warns before a prompt with sensitive data is sent and can replace it with placeholders.
- Remote code: none. All code ships in the package.
- Data collected: none by the developer. Only the sanitized prompt the user approves is sent to Google's Gemini through Firebase AI Logic. Raw values and placeholder mappings stay in memory and are never stored or sent.
- Not sold, not used for ads or credit decisions.

## Known risks

- Judges cannot get cloud replies (see above) unless the App Check broker in `workers/appcheck-broker` is deployed. That needs a Cloudflare account and a Firebase service account key, so it is the owner's call.
- When Nano is unavailable, Chrome without Nano and Brave fall back to a local name/org/address heuristic and the fail-safe treats that as ready. This is weaker than Nano.
- The content script on real AI sites was not re-tested on Nov 29.
