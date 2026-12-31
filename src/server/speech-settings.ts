import { transcriptionProvider } from "../shared/transcription.js";

/** A token belongs to a provider and its server, even when the other tab is active. */
export const speechConnections = {
  whisper: { server: "whisper_backend_url", secret: "whisper_backend_token", name: "Whisper backend token" },
  scribecrate: { server: "scribecrate_backend_url", secret: "scribecrate_backend_token", name: "ScribeCrate API key" },
  lemonade: { server: "lemonade_backend_url", secret: "lemonade_backend_token", name: "Lemonade API key" },
} as const;

export function speechConnection(provider: string | undefined) {
  return speechConnections[transcriptionProvider(provider)];
}

type Settings = Record<string, string>;

/** Resolve legacy writes BEFORE token validation. A form echoing the previous
 * active connection during a switch must not copy it to the new provider. */
export function namedSpeechSettings(input: Settings, provider: string | undefined, shown?: Settings): Settings {
  if (!("transcription_backend_url" in input || "transcription_backend_token" in input)) return input;
  const { transcription_backend_url: url, transcription_backend_token: token, ...settings } = input;
  const { server, secret } = speechConnection(provider);
  const switching = shown && provider !== shown.transcription_provider;
  // Named credentials are authoritative. In particular, a repeated save of
  // the whole form can still carry the old active aliases after a switch.
  if (server in settings || secret in settings) return settings;
  if (url !== undefined && (!switching || url !== shown?.transcription_backend_url)) settings[server] = url;
  if (token !== undefined && (!switching || token !== shown?.transcription_backend_token)) settings[secret] = token;
  return settings;
}

/** Preserve the saved provider's legacy pair for rollback. Store only the
 * other pair under its own name, so each secret is written exactly once. */
export function storedSpeechSettings(input: Settings): Settings {
  const settings = { ...input };
  const { server, secret } = speechConnection(input.transcription_provider);
  settings.transcription_backend_url = input[server] ?? "";
  settings.transcription_backend_token = input[secret] ?? "";
  delete settings[server];
  delete settings[secret];
  return settings;
}
