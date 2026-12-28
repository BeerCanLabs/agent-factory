/**
 * Point agents at the factory gatekeeper-egress, with the run token as their key: the factory model API
 * (`FACTORY_MODEL_BASE_URL`, OpenAI Chat Completions format, §6.9 M1) and stock Anthropic/OpenAI SDKs.
 */
export function gatekeeperEgressEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const gw = env.FACTORY_GATEKEEPER_EGRESS_URL?.replace(/\/$/, '');
  const token = env.FACTORY_RUN_TOKEN;
  if (!gw || !token) return {};
  // Credentials in the proxy URL make boto3/urllib send `Proxy-Authorization: Basic`, so the gatekeeper-egress can
  // attribute, gate, and ledger every tunnelled call (e.g. Bedrock, S3) to this run.
  const proxy = withCredentials(gw, token);
  const out: Record<string, string> = {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: 'localhost,127.0.0.1,.internal,169.254.169.254,169.254.170.2',
    no_proxy: 'localhost,127.0.0.1,.internal,169.254.169.254,169.254.170.2',
    FACTORY_MODEL_BASE_URL: `${gw}/models/v1`,
    ANTHROPIC_BASE_URL: `${gw}/anthropic`,
    OPENAI_BASE_URL: `${gw}/openai/v1`,
    ANTHROPIC_API_KEY: token,
    OPENAI_API_KEY: token,
    DISCORD_BASE_URL: `${gw}/discord`,
    DISCORD_API_BASE: `${gw}/discord`,
    BUZZ_BASE_URL: `${gw}/buzz`,
    GOOGLE_CALENDAR_BASE_URL: `${gw}/google-calendar`,
    GOOGLE_OAUTH_BASE_URL: `${gw}/google-oauth`,
    GMAIL_BASE_URL: `${gw}/google-gmail`,
    GOOGLE_DRIVE_BASE_URL: `${gw}/google-drive`,
    // Drive media uploads are served under www.googleapis.com/upload/drive/v3, outside the google-drive route.
    GOOGLE_DRIVE_UPLOAD_BASE_URL: `${gw}/google-drive-upload`,
    // Keymaster connections (§6.11): the gatekeeper-egress injects the Google access token; the agent holds none.
    // Google Health API (health.googleapis.com; paths start with /v4). Cloud Storage JSON API root: /storage/v1 and
    // /upload/storage/v1 both live under it.
    GOOGLE_HEALTH_BASE_URL: `${gw}/google-health`,
    GOOGLE_STORAGE_BASE_URL: `${gw}/google-storage`,
    // S1: the gatekeeper-egress's `notion` route injects the shared Notion integration key; agents call
    // `$NOTION_BASE_URL/v1/...` with their run token and never hold the key.
    NOTION_BASE_URL: `${gw}/notion`,
    // TSK-045 (S1): the gatekeeper-egress injects the calling agent's own GitHub token (no shared fallback), the Motion
    // key, and deployment-specific service tokens. `<ROUTE_ID>_BASE_URL` = `${gw}/<route-id>`.
    GITHUB_BASE_URL: `${gw}/github`,
    MOTION_BASE_URL: `${gw}/motion`,
    CLOSING_CLIMB_BASE_URL: `${gw}/closing-climb`,
    // Keymaster LinkedIn connection; every write is held for the person's approval (E9).
    LINKEDIN_BASE_URL: `${gw}/linkedin`,
    // Keymaster X connection; every write is held for the person's approval (E9).
    X_BASE_URL: `${gw}/x`,
    TWITTER_BASE_URL: `${gw}/x`,
    HOME_ASSISTANT_BASE_URL: `${gw}/home-assistant`,
  };
  // E10: every route the run's policy grants gets `<ROUTE_ID>_BASE_URL` (`github-git` -> `GITHUB_GIT_BASE_URL`), so a
  // new factory system needs no change here. The names above stay as aliases for agents that already use them.
  for (const id of (env.FACTORY_EGRESS_ROUTES ?? '').split(',').map((r) => r.trim())) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) continue;
    const name = `${id.toUpperCase().replace(/-/g, '_')}_BASE_URL`;
    if (!(name in out)) out[name] = `${gw}/${id}`;
  }
  // §6.20 AS6: the base address of each add-on the agent is granted (`fleet` -> `FACTORY_ADDON_FLEET_URL`).
  for (const name of (env.FACTORY_EGRESS_ADDONS ?? '').split(',').map((n) => n.trim())) {
    if (/^[a-z][a-z0-9-]*$/.test(name)) out[`FACTORY_ADDON_${name.toUpperCase().replace(/-/g, '_')}_URL`] = `${gw}/addons/${name}`;
  }
  // An image that set its own values keeps them; the gatekeeper-egress still rejects anything but a run token.
  for (const k of Object.keys(out)) if (env[k]) delete out[k];
  return out;
}

function withCredentials(url: string, token: string): string {
  const u = new URL(url);
  u.username = 'run';
  u.password = token;
  return u.toString().replace(/\/$/, '');
}
