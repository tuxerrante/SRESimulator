/** What a model got wrong on the recorded Terminal commands, in percent. */
export interface TerminalAccuracy {
  wrongPercent: number;
  /** Of all outputs too: a mistake that would send the player the wrong way. */
  misleadingPercent: number;
}

/** Answer of `GET /api/ai/terminal-accuracy`. */
export interface TerminalAccuracyResponse {
  /** Null when nobody measured the model that writes the Terminal. */
  accuracy: TerminalAccuracy | null;
}
