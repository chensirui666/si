export function backendEnvironment(directory: string, modelBaseURL: string, modelClock: boolean): NodeJS.ProcessEnv {
  // Live tests read explicit Key files in the runner and save those keys through the app.
  return {
    PATH: process.env.PATH, HOME: directory, TMPDIR: directory,
    AGENT_LEARNING_E2E_MODEL_BASE_URL: modelBaseURL, AGENT_LEARNING_E2E_MODEL_CLOCK: modelClock ? '1' : '',
  }
}
