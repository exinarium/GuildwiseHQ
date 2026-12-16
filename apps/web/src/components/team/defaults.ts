/** The computer a new agent goes to by default: connected before offline, then the fewest agents, then by name. */
export function leastBusyComputer<S extends { id: string; name: string; status: string; connected: boolean }>(
  stations: ReadonlyArray<S>,
  agents: ReadonlyArray<{ workstationId: string | null; status: string }>,
): S | undefined {
  const load = (id: string) => agents.filter((a) => a.workstationId === id && a.status === 'active').length;
  return stations
    .filter((s) => s.status === 'active')
    .sort(
      (a, b) =>
        Number(b.connected) - Number(a.connected) || load(a.id) - load(b.id) || a.name.localeCompare(b.name),
    )[0];
}
