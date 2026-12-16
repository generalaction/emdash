/** The `get` verb of the host-settings contract, typed structurally (no runtime import). */
type HostSettingsReader = {
  get(): Promise<
    | { success: true; data: { settings: { agentEnvPassthrough?: readonly string[] } } }
    | { success: false }
  >;
};

/**
 * Reads the host's `agentEnvPassthrough` names before an agent spawn. A failed read gives no extra
 * names, so the agent still starts with the built-in allowlist.
 */
export async function readAgentEnvPassthrough(
  hostSettings: HostSettingsReader
): Promise<readonly string[]> {
  try {
    const result = await hostSettings.get();
    return result.success ? (result.data.settings.agentEnvPassthrough ?? []) : [];
  } catch {
    return [];
  }
}
