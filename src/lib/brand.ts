export const APP_NAME = "Bisup Chat";
export const BISUP_WEBSITE = "https://www.bisup.com";
export const BISUP_CHAT_ORIGIN = "https://chat.bisup.com";
export const BISUP_MARK = "/brand/bisup-mark.png";
export const BISUP_WORDMARK_REVERSED = "/brand/bisup-wordmark-reversed.png";

const BISUP_WEBSITE_ORIGINS: readonly string[] = ["https://bisup.com", BISUP_WEBSITE];

export function matchesWidgetOrigin(configuredOrigin: string | null, requestOrigin: string) {
  return configuredOrigin === requestOrigin || (
    configuredOrigin !== null &&
    BISUP_WEBSITE_ORIGINS.includes(configuredOrigin) &&
    BISUP_WEBSITE_ORIGINS.includes(requestOrigin)
  );
}
