import { readConfig, updateConfig, updateConfigInBackground } from "./configfile";

export function loadDiagnosticsPreference(): boolean {
  return readConfig().tui?.diagnostics === true;
}

/** Ctrl+O (every final response, not only the chat with the owner) is a sticky view preference. */
export function loadAllMessagesPreference(): boolean {
  return readConfig().tui?.showAllMessages === true;
}

export function saveAllMessagesPreference(enabled: boolean): void {
  updateConfigInBackground((config) => {
    config.tui = { ...(config.tui ?? {}), showAllMessages: enabled };
  });
}

/** Ctrl+I (show every turn's work) is a sticky view preference, like /diagnostics. */
export function loadTurnWorkPreference(): boolean {
  return readConfig().tui?.showTurnWork === true;
}

export function saveTurnWorkPreference(enabled: boolean): void {
  updateConfigInBackground((config) => {
    config.tui = { ...(config.tui ?? {}), showTurnWork: enabled };
  });
}

export function saveDiagnosticsPreference(enabled: boolean): void {
  updateConfig((config) => {
    config.tui = { ...(config.tui ?? {}), diagnostics: enabled };
  });
}
